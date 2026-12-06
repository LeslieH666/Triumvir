import { execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { UpdateChannel } from '@shared/types';
import {
  diffMacManifests,
  scanAppManifest,
  sha256File,
  type MacFileEntry,
  type MacLatestManifest,
  type MacManifestDiff,
} from './manifest';
import type { PackBlobRequest, UpdateSourceClient } from './source';

const execFileAsync = promisify(execFile);

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export const READONLY_APP_ERROR =
  '当前应用位于只读位置，无法直接更新。请先将 Triumvir 拖到“应用程序”文件夹后再试。';

export const MAC_SIGNATURE_ERROR =
  '无法验证此更新的签名，当前版本已保留。请重新下载更新，或从官方发布页下载安装包。';

export type MacAppSignatureInfo =
  | { kind: 'team'; teamId: string; identifier: string | null }
  | { kind: 'adhoc'; identifier: string | null }
  | { kind: 'unknown' };

/** 从 process.execPath 向上查找当前正在运行的 `.app` 包根目录 */
export function resolveCurrentMacAppPath(execPath: string = process.execPath): string | null {
  let cur = resolve(execPath);
  for (let i = 0; i < 8; i++) {
    if (cur.endsWith('.app') && existsSync(join(cur, 'Contents'))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * 检查 `.app` 所在目录是否可写（排除只读 DMG `/Volumes/...` 与 Gatekeeper AppTranslocation）。
 */
export function isMacAppWritable(appPath: string): boolean {
  if (appPath.includes('/AppTranslocation/')) return false;
  const parentDir = dirname(appPath);
  const probe = join(parentDir, `.triumvir-write-probe-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function failMacSignature(diagnostic: string, cause?: unknown): never {
  if (cause !== undefined) {
    console.error(`[update][mac-sign] ${diagnostic}`, cause);
    throw new Error(MAC_SIGNATURE_ERROR, { cause });
  }
  console.error(`[update][mac-sign] ${diagnostic}`);
  throw new Error(MAC_SIGNATURE_ERROR, { cause: diagnostic });
}

function readBundleIdentifierFromInfoPlist(appPath: string): string | null {
  try {
    const plistPath = join(appPath, 'Contents', 'Info.plist');
    if (!existsSync(plistPath)) return null;
    const raw = readFileSync(plistPath, 'utf8');
    const m = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/m.exec(raw);
    return m ? m[1].trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * 从 `codesign -dv` 的输出（stderr）解析签名三态：
 * - `{ kind: 'team', teamId, identifier }`：存在有效的 TeamIdentifier（非 `not set`）
 * - `{ kind: 'adhoc', identifier }`：包含 `Signature=adhoc` 或 `TeamIdentifier=not set`
 * - `{ kind: 'unknown' }`：输出无法解析
 */
export function parseCodesignSignatureInfo(output: string): MacAppSignatureInfo {
  const text = String(output || '');
  const idMatch = /^Identifier=(.+)$/m.exec(text);
  const identifier = idMatch ? idMatch[1].trim() || null : null;

  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(text);
  const rawTeamId = teamMatch ? teamMatch[1].trim() : '';

  const sigMatch = /^Signature=(.+)$/m.exec(text);
  const rawSig = sigMatch ? sigMatch[1].trim().toLowerCase() : '';

  if (rawTeamId && rawTeamId.toLowerCase() !== 'not set') {
    return { kind: 'team', teamId: rawTeamId, identifier };
  }
  if (rawSig === 'adhoc' || rawTeamId.toLowerCase() === 'not set') {
    return { kind: 'adhoc', identifier };
  }
  return { kind: 'unknown' };
}

/** 从 `codesign -dv` 的输出（stderr）解析 TeamIdentifier；无团队签名或 `not set` 时返回 null */
export function parseCodesignTeamIdentifier(output: string): string | null {
  const info = parseCodesignSignatureInfo(output);
  return info.kind === 'team' ? info.teamId : null;
}

/** 读取 `.app` 的签名三态信息（命令失败或无法解析一律返回 `{ kind: 'unknown' }`） */
export async function defaultGetMacAppSignatureInfo(appPath: string): Promise<MacAppSignatureInfo> {
  try {
    const { stdout, stderr } = await execFileAsync('codesign', ['-dv', appPath]);
    const info = parseCodesignSignatureInfo(`${stderr ?? ''}\n${stdout ?? ''}`);
    if (info.kind !== 'unknown' && !info.identifier) {
      const fallbackId = readBundleIdentifierFromInfoPlist(appPath);
      if (fallbackId) {
        return { ...info, identifier: fallbackId };
      }
    }
    return info;
  } catch (err) {
    console.error(`[update][mac-sign] codesign -dv 读取失败 (${appPath})`, err);
    return { kind: 'unknown' };
  }
}

export async function defaultSignMacApp(appPath: string): Promise<void> {
  const sigInfo = await defaultGetMacAppSignatureInfo(appPath);
  if (sigInfo.kind === 'team') {
    failMacSignature(`拒绝使用 ad-hoc 签名覆盖团队签名应用 (teamId=${sigInfo.teamId}, app=${appPath})`);
  }
  try {
    await execFileAsync('xattr', ['-cr', appPath]);
  } catch {
    // 非致命
  }
  await execFileAsync('codesign', ['--force', '--deep', '-s', '-', appPath]);
}

export async function defaultVerifyMacApp(appPath: string): Promise<void> {
  await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath]);
}

/** 使用 APFS 克隆（`cp -cRp`）把当前 `.app` 复制到暂存目录；不支持 clonefile 的文件系统自动回退 `cp -Rp`。 */
export async function cloneMacAppToStaging(currentAppPath: string, stagedAppPath: string): Promise<void> {
  rmSync(stagedAppPath, { recursive: true, force: true });
  mkdirSync(dirname(stagedAppPath), { recursive: true });
  try {
    await execFileAsync('cp', ['-cRp', currentAppPath, stagedAppPath]);
  } catch {
    rmSync(stagedAppPath, { recursive: true, force: true });
    await execFileAsync('cp', ['-Rp', currentAppPath, stagedAppPath]);
  }
}

function resolveInsideApp(appRoot: string, relPosixPath: string): string {
  const parts = relPosixPath.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`非法清单路径: ${relPosixPath}`);
  }
  const full = resolve(appRoot, ...parts);
  const rel = relative(appRoot, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`清单路径越界: ${relPosixPath}`);
  }
  return full;
}

function pruneEmptyParents(startDir: string, stopAtDir: string): void {
  let cur = startDir;
  const stop = resolve(stopAtDir);
  while (cur !== stop && cur.startsWith(stop + '/')) {
    try {
      const items = readdirSync(cur);
      if (items.length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

function copyWithClone(src: string, dest: string): void {
  try {
    copyFileSync(src, dest, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dest);
  }
}

export interface PrepareMacDiffResult {
  currentFiles: Record<string, MacFileEntry>;
  diff: MacManifestDiff;
}

export async function computeMacUpdatePlan(
  currentAppPath: string,
  targetManifest: MacLatestManifest,
): Promise<PrepareMacDiffResult> {
  const { files: currentFiles } = await scanAppManifest(currentAppPath);
  const diff = diffMacManifests(currentFiles, targetManifest.files);
  return { currentFiles, diff };
}

export interface ApplyMacUpdateOptions {
  currentAppPath: string;
  stagedAppPath?: string;
  blobsDir: string;
  channel: UpdateChannel;
  manifest: MacLatestManifest;
  diff: MacManifestDiff;
  source: UpdateSourceClient;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  /** 可注入签名实现（测试时可跳过 codesign） */
  signApp?: (appPath: string) => Promise<void>;
  /** 可注入验签实现 */
  verifyApp?: (appPath: string) => Promise<void>;
  /** 可注入读取签名三态实现（默认调用 codesign -dv） */
  getAppSignatureInfo?: (appPath: string) => Promise<MacAppSignatureInfo>;
  /** 可注入克隆实现 */
  cloneApp?: (src: string, dst: string) => Promise<void>;
}

/**
 * macOS 增量更新暂存构建流程：
 * 1. 下载缺失或变化文件的去重 blob，逐一校验 sha256；
 * 2. APFS 克隆当前 `.app` 到同目录隐藏暂存 `.Triumvir.app.new`；
 * 3. 应用删除、新增/修改文件（写入后再次校验 sha256）、符号链接与权限位；
 * 4. 签名校验：
 *    - 当前应用为 `unknown`：直接中止并保留旧版；
 *    - 当前应用为 `team`：暂存应用必须 `codesign --verify --deep --strict` 通过，且 TeamIdentifier 与 bundle identifier 均与当前应用一致，绝不重签；
 *    - 当前应用为 `adhoc`：先 strict verify（通过则保留原签名，支持平滑升到 Developer ID）；失败时仅当暂存应用非团队签名才允许 ad-hoc 重签后再 verify；
 * 5. 任何一步失败立刻清理暂存目录并保留旧版 `.app` 完好无损。
 */
export async function applyMacDeltaUpdate(opts: ApplyMacUpdateOptions): Promise<string> {
  const currentAppPath = resolve(opts.currentAppPath);
  const stagedAppPath =
    opts.stagedAppPath ?? join(dirname(currentAppPath), `.${basename(currentAppPath)}.new`);
  const signApp = opts.signApp ?? defaultSignMacApp;
  const verifyApp = opts.verifyApp ?? defaultVerifyMacApp;
  const getAppSignatureInfo = opts.getAppSignatureInfo ?? defaultGetMacAppSignatureInfo;
  const cloneApp = opts.cloneApp ?? cloneMacAppToStaging;

  mkdirSync(opts.blobsDir, { recursive: true });

  const totalBytes = opts.diff.downloadBytes;
  let downloadedBytes = 0;
  opts.onProgress?.(0, totalBytes);

  // 1. 下载并校验 sha256 blobs（复用本地已验证缓存）
  const missingBlobs: Array<{ sha256: string; size: number; localBlobPath: string }> = [];
  for (const blob of opts.diff.blobsToDownload) {
    const localBlobPath = join(opts.blobsDir, blob.sha256);
    let cacheHit = false;
    if (existsSync(localBlobPath)) {
      try {
        const actual = await sha256File(localBlobPath);
        if (actual === blob.sha256) {
          cacheHit = true;
          downloadedBytes += blob.size;
          opts.onProgress?.(Math.min(totalBytes, downloadedBytes), totalBytes);
        } else {
          rmSync(localBlobPath, { force: true });
        }
      } catch {
        rmSync(localBlobPath, { force: true });
      }
    }

    if (!cacheHit) {
      missingBlobs.push({ sha256: blob.sha256, size: blob.size, localBlobPath });
    }
  }

  if (missingBlobs.length > 0) {
    const sourceInfo = opts.source.describe();
    if (sourceInfo.kind === 'github') {
      const locations = opts.manifest.blobLocations;
      const packRequests: PackBlobRequest[] = missingBlobs.map((blob) => {
        const loc = locations?.[blob.sha256];
        if (!loc) {
          throw new Error(`更新清单缺少 blob 位置: ${blob.sha256}`);
        }
        return {
          sha256: blob.sha256,
          size: blob.size,
          destPath: blob.localBlobPath,
          location: loc,
        };
      });
      await opts.source.fetchVerifiedBlobsFromPacks(packRequests, (delta) => {
        downloadedBytes += delta;
        opts.onProgress?.(Math.min(totalBytes, downloadedBytes), totalBytes);
      });
    } else {
      for (const blob of missingBlobs) {
        let blobProgress = 0;
        await opts.source.fetchVerifiedFile(
          `${opts.channel}/mac-blobs/${blob.sha256}`,
          blob.localBlobPath,
          blob.sha256,
          (delta) => {
            blobProgress += delta;
            opts.onProgress?.(Math.min(totalBytes, downloadedBytes + blobProgress), totalBytes);
          },
        );
        downloadedBytes += blob.size;
        opts.onProgress?.(Math.min(totalBytes, downloadedBytes), totalBytes);
      }
    }
  }

  // 2. APFS 克隆到暂存目录并应用变更；失败时彻底清理 stagedAppPath，保留旧版
  try {
    await cloneApp(currentAppPath, stagedAppPath);

    // 3a. 删除多余文件
    for (const relPath of opts.diff.removed) {
      const target = resolveInsideApp(stagedAppPath, relPath);
      rmSync(target, { recursive: true, force: true });
      pruneEmptyParents(dirname(target), stagedAppPath);
    }

    // 3b. 写入新增/修改文件与符号链接
    for (const item of [...opts.diff.added, ...opts.diff.modified]) {
      const dest = resolveInsideApp(stagedAppPath, item.path);
      mkdirSync(dirname(dest), { recursive: true });
      try {
        lstatSync(dest);
        rmSync(dest, { recursive: true, force: true });
      } catch {
        // 不存在
      }

      if (item.entry.type === 'symlink') {
        if (item.entry.target === undefined) {
          throw new Error(`符号链接条目缺少 target: ${item.path}`);
        }
        symlinkSync(item.entry.target, dest);
      } else {
        const blobPath = join(opts.blobsDir, item.entry.sha256);
        if (!existsSync(blobPath)) {
          throw new Error(`缺少已校验的 blob 文件: ${item.entry.sha256}`);
        }
        copyWithClone(blobPath, dest);
        const writtenHash = await sha256File(dest);
        if (writtenHash !== item.entry.sha256) {
          throw new Error(`写入暂存文件后 SHA-256 不一致: ${item.path}`);
        }
        chmodSync(dest, item.entry.mode & 0o777);
      }
    }

    // 3c. 仅变更权限位的文件
    for (const ch of opts.diff.chmodOnly) {
      const dest = resolveInsideApp(stagedAppPath, ch.path);
      chmodSync(dest, ch.mode & 0o777);
    }

    // 4. 校验签名完整性与签名身份连续性：
    //    - 当前应用签名状态为 unknown 时一律中止；
    //    - 当前应用为 team 时，暂存应用必须 strict verify 通过，且 TeamIdentifier 和 bundle id 均一致；
    //    - 只有确认当前应用为 adhoc 时，verify 失败才允许 ad-hoc 重签兜底（且拒绝覆盖团队签名的暂存包）。
    const currentSig = await getAppSignatureInfo(currentAppPath);
    if (currentSig.kind === 'unknown') {
      failMacSignature(`当前应用签名状态未知，拒绝更新 (currentApp=${currentAppPath})`);
    }

    let initialVerifyError: unknown = null;
    try {
      await verifyApp(stagedAppPath);
    } catch (err) {
      initialVerifyError = err;
    }

    if (currentSig.kind === 'team') {
      if (initialVerifyError !== null) {
        failMacSignature(
          `团队签名应用暂存包 strict verify 失败 (currentTeamId=${currentSig.teamId}, currentIdentifier=${currentSig.identifier ?? 'null'})`,
          initialVerifyError,
        );
      }

      const stagedSig = await getAppSignatureInfo(stagedAppPath);
      if (stagedSig.kind !== 'team') {
        failMacSignature(
          `暂存包不是团队签名 (expectedTeamId=${currentSig.teamId}, actualKind=${stagedSig.kind})`,
        );
      }
      if (stagedSig.teamId !== currentSig.teamId) {
        failMacSignature(
          `暂存包 TeamIdentifier 与当前应用不一致 (expected=${currentSig.teamId}, actual=${stagedSig.teamId})`,
        );
      }
      if (!currentSig.identifier || !stagedSig.identifier || stagedSig.identifier !== currentSig.identifier) {
        failMacSignature(
          `暂存包 bundle identifier 与当前应用不一致 (expected=${currentSig.identifier ?? 'null'}, actual=${stagedSig.identifier ?? 'null'})`,
        );
      }
    } else if (initialVerifyError !== null) {
      const stagedSig = await getAppSignatureInfo(stagedAppPath);
      if (stagedSig.kind === 'team') {
        failMacSignature(
          `暂存包带团队签名但 strict verify 失败，拒绝降级为 ad-hoc (stagedTeamId=${stagedSig.teamId})`,
          initialVerifyError,
        );
      }
      try {
        await signApp(stagedAppPath);
        await verifyApp(stagedAppPath);
      } catch (err) {
        failMacSignature('ad-hoc 重签或重签后校验失败', err);
      }
    }

    opts.onProgress?.(totalBytes, totalBytes);
    return stagedAppPath;
  } catch (err) {
    rmSync(stagedAppPath, { recursive: true, force: true });
    throw err;
  }
}

export interface SwapHelperOptions {
  currentAppPath: string;
  stagedAppPath: string;
  helperDir: string;
  pid?: number;
  reopen?: boolean;
}

/** 生成退出后原子替换并重新打开 `.app` 的独立 helper bash 脚本 */
export function writeMacSwapHelperScript(opts: SwapHelperOptions): string {
  mkdirSync(opts.helperDir, { recursive: true });
  const scriptPath = join(opts.helperDir, 'apply-mac-update.sh');
  const logPath = join(opts.helperDir, 'apply-mac-update.log');
  const oldBackup = join(dirname(opts.currentAppPath), `.${basename(opts.currentAppPath)}.old`);
  const pid = opts.pid ?? process.pid;
  const reopen = opts.reopen !== false ? '1' : '0';

  const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

  const script = `#!/usr/bin/env bash
set -u
PID=${pid}
TARGET=${sq(opts.currentAppPath)}
NEW=${sq(opts.stagedAppPath)}
OLD=${sq(oldBackup)}
LOG=${sq(logPath)}
REOPEN=${reopen}
LSREGISTER=${sq(LSREGISTER)}

exec >>"$LOG" 2>&1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Start macOS update swap: pid=$PID target=$TARGET"

if [ ! -d "$NEW" ]; then
  echo "Staged app missing: $NEW"
  exit 1
fi

# 等待主进程退出（最多 30 秒）
i=0
while kill -0 "$PID" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 300 ]; then
    echo "Timed out waiting for pid $PID to exit"
    exit 1
  fi
  sleep 0.1
done

rm -rf "$OLD"
if [ -d "$TARGET" ]; then
  if ! mv "$TARGET" "$OLD"; then
    echo "Failed to move old app to $OLD; keeping old app untouched"
    exit 1
  fi
fi

if ! mv "$NEW" "$TARGET"; then
  echo "Failed to move staged app into $TARGET; rolling back"
  if [ -d "$OLD" ]; then
    mv "$OLD" "$TARGET" || true
  fi
  exit 1
fi

rm -rf "$OLD"
xattr -cr "$TARGET" >/dev/null 2>&1 || true
"$LSREGISTER" -f "$TARGET" >/dev/null 2>&1 || true

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Swap succeeded"
if [ "$REOPEN" = "1" ]; then
  open "$TARGET"
fi
rm -f "$0"
`;

  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

export function spawnMacSwapHelper(opts: SwapHelperOptions): string {
  const scriptPath = writeMacSwapHelperScript(opts);
  const child = spawn('/bin/bash', [scriptPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return scriptPath;
}
