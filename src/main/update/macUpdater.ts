import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { UpdateChannel } from '@shared/types';
import {
  diffMacManifests,
  isValidSha256Hex,
  MAC_INVALID_MANIFEST_ERROR,
  scanAppManifest,
  sha256File,
  type MacBlobLocation,
  type MacFileEntry,
  type MacLatestManifest,
  type MacManifestDiff,
} from './manifest';
import { UpdateCancelledError, type PackBlobRequest, type UpdateSourceClient } from './source';

export { MAC_INVALID_MANIFEST_ERROR };

const execFileAsync = promisify(execFile);

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export const READONLY_APP_ERROR =
  '当前应用位于只读位置，无法直接更新。请先将 Triumvir 拖到“应用程序”文件夹后再试。';

export const MAC_SIGNATURE_ERROR =
  '无法验证此更新的签名，当前版本已保留。请重新下载更新，或从官方发布页下载安装包。';

export const MAC_STAGED_UNAVAILABLE_ERROR =
  '已下载的更新无法使用，请重新下载后再试。';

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

/**
 * 从 `.app/Contents/Info.plist` 读取 `CFBundleIdentifier`（优先解析 XML，二进制 plist 回退 `plutil` / `PlistBuddy`）。
 * 拒绝读取经由符号链接的 Contents 或 Info.plist。
 */
export function readBundleIdentifierFromInfoPlist(appPath: string): string | null {
  try {
    const contentsDir = join(appPath, 'Contents');
    const contentsStat = lstatSync(contentsDir);
    if (contentsStat.isSymbolicLink() || !contentsStat.isDirectory()) return null;

    const plistPath = join(contentsDir, 'Info.plist');
    const plistStat = lstatSync(plistPath);
    if (plistStat.isSymbolicLink() || !plistStat.isFile()) return null;

    const raw = readFileSync(plistPath, 'utf8');
    const m = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/m.exec(raw);
    if (m) {
      return m[1].trim() || null;
    }

    // 兼容二进制 plist（bplist00）
    if (process.platform === 'darwin') {
      try {
        const out = execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (out) return out;
      } catch {
        // 回退 PlistBuddy
      }
      try {
        const out = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plistPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (out) return out;
      } catch {
        return null;
      }
    }
    return null;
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

/** 读取 `.app` 的签名三态信息（以 Info.plist 的 CFBundleIdentifier 为准，codesign Identifier 作辅助；失败返回 `{ kind: 'unknown' }`） */
export async function defaultGetMacAppSignatureInfo(appPath: string): Promise<MacAppSignatureInfo> {
  try {
    const { stdout, stderr } = await execFileAsync('codesign', ['-dv', appPath]);
    const info = parseCodesignSignatureInfo(`${stderr ?? ''}\n${stdout ?? ''}`);
    if (info.kind === 'unknown') {
      return info;
    }
    const plistId = readBundleIdentifierFromInfoPlist(appPath);
    if (plistId && info.identifier && plistId !== info.identifier) {
      console.error(
        `[update][mac-sign] Info.plist CFBundleIdentifier (${plistId}) 与 codesign Identifier (${info.identifier}) 不一致 (${appPath})`,
      );
      return { kind: 'unknown' };
    }
    return { ...info, identifier: plistId ?? info.identifier };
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

const MAX_SYMLINK_HOPS = 40;

function failMacDeltaSecurity(diagnostic: string): never {
  console.error(`[update][mac-delta] ${diagnostic}`);
  throw new Error(MAC_INVALID_MANIFEST_ERROR, { cause: diagnostic });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new UpdateCancelledError();
  }
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ENOENT');
}

function isEexist(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'EEXIST');
}

/** 大小写与 Unicode 规范化 key（匹配 macOS 默认大小写不敏感 + NFC/NFD 别名规则） */
function normalizeFsKey(relPosixPath: string): string {
  return relPosixPath.normalize('NFC').toLowerCase();
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'EPERM');
  }
}

export interface MacUpdateLockHandle {
  lockPath: string;
  release: () => void;
}

/** 进程内重入引用计数：同一进程内的并发任务与清理共享同一把跨进程文件锁 */
const localUpdateLockCounts = new Map<string, number>();

export function macUpdateLockPathForApp(currentAppPath: string): string {
  const resolvedApp = resolve(currentAppPath);
  return join(dirname(resolvedApp), `.${basename(resolvedApp)}.update.lock`);
}

/**
 * 基于安装路径的跨进程锁（O_EXCL 创建并写入 pid；若锁内 pid 已不存在则视为失效锁并回收）。
 * 被其他存活进程占用时返回 null。
 */
export function acquireMacUpdateLock(currentAppPath: string): MacUpdateLockHandle | null {
  const lockPath = resolve(macUpdateLockPathForApp(currentAppPath));
  const currentCount = localUpdateLockCounts.get(lockPath) ?? 0;

  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (localUpdateLockCounts.get(lockPath) ?? 1) - 1;
      if (next > 0) {
        localUpdateLockCounts.set(lockPath, next);
        return;
      }
      localUpdateLockCounts.delete(lockPath);
      try {
        const st = lstatSync(lockPath);
        if (st.isFile()) {
          const owner = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
          if (owner === process.pid) {
            unlinkSync(lockPath);
          }
        }
      } catch {
        // 忽略释放锁时的清理异常
      }
    };
  };

  if (currentCount > 0) {
    localUpdateLockCounts.set(lockPath, currentCount + 1);
    return { lockPath, release: makeRelease() };
  }

  const tryCreate = (): boolean => {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);
    try {
      writeSync(fd, `${process.pid}\n`, null, 'utf8');
    } finally {
      closeSync(fd);
    }
    localUpdateLockCounts.set(lockPath, 1);
    return true;
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      tryCreate();
      return { lockPath, release: makeRelease() };
    } catch (err) {
      if (!isEexist(err)) {
        // 父目录不可写或不存在时无法建锁，交由调用方按常规逻辑处理
        return null;
      }
      // 已存在锁文件：检查持有者 pid 是否仍存活
      let stale = false;
      try {
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          console.warn(`[update][mac-lock] 锁文件异常（非普通文件）: ${lockPath}`);
          return null;
        }
        const raw = readFileSync(lockPath, 'utf8').trim();
        const ownerPid = Number.parseInt(raw, 10);
        if (ownerPid === process.pid || !isPidAlive(ownerPid)) {
          stale = true;
        } else {
          return null;
        }
      } catch (readErr) {
        if (isEnoent(readErr)) {
          continue;
        }
        return null;
      }

      if (stale) {
        try {
          const st = lstatSync(lockPath);
          if (st.isFile()) {
            unlinkSync(lockPath);
          }
        } catch (unlinkErr) {
          if (!isEnoent(unlinkErr)) {
            return null;
          }
        }
      }
    }
  }

  return null;
}

/**
 * 校验 SHA-256 摘要格式并确认拼接出的缓存路径严格位于 blobsDir 内。
 */
export function resolveBlobPathInsideDir(blobsDir: string, sha256: string): string {
  if (!isValidSha256Hex(sha256)) {
    failMacDeltaSecurity(`非法的 blob SHA-256 摘要: ${String(sha256)}`);
  }
  const root = resolve(blobsDir);
  const full = resolve(root, sha256);
  const rel = relative(root, full);
  if (rel !== sha256 || rel.startsWith('..') || isAbsolute(rel) || dirname(full) !== root) {
    failMacDeltaSecurity(`blob 缓存路径越出缓存目录: ${sha256}`);
  }
  return full;
}

/**
 * 仅删除单个普通缓存文件（非递归），先 lstat 确认为普通文件，绝不跟随符号链接或删除目录。
 */
function removeCachedBlobFile(blobPath: string): void {
  let st;
  try {
    st = lstatSync(blobPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  if (!st.isFile()) {
    failMacDeltaSecurity(`拒绝删除非普通文件的 blob 缓存项: ${blobPath}`);
  }
  rmSync(blobPath, { force: true });
}

/**
 * 递归安全删除文件、符号链接或目录：全程基于 lstat，遇到符号链接仅 unlink 链接本身，绝不跟随进入链接目标。
 */
export function safeRemoveStagingPath(targetPath: string): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(targetPath);
    return;
  }

  for (const name of readdirSync(targetPath)) {
    safeRemoveStagingPath(join(targetPath, name));
  }
  rmdirSync(targetPath);
}

/**
 * 为单次 macOS 下载任务生成同目录（同卷）的独立暂存路径：`.<AppName>.new-<taskId>`。
 */
export function createMacStagingAppPath(currentAppPath: string, taskId?: string): string {
  const resolvedApp = resolve(currentAppPath);
  const rawId = taskId?.trim() || `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) {
    throw new Error(`非法暂存任务 ID: ${taskId}`);
  }
  return join(dirname(resolvedApp), `.${basename(resolvedApp)}.new-${safeId}`);
}

/**
 * 清理上次残留的 `.<AppName>.new` 与 `.<AppName>.new-*` 暂存目录，
 * 但跳过 `preservePaths` 中列出的路径（如当前 ready 或仍在下载中的暂存目录）。
 * 使用基于安装路径的跨进程锁保护，避免多实例同时运行时误删对方暂存目录。
 */
export function cleanupStaleMacStagingDirs(
  currentAppPath: string,
  preservePaths: Iterable<string> = [],
): string[] {
  const resolvedApp = resolve(currentAppPath);
  const parentDir = dirname(resolvedApp);
  const appBase = basename(resolvedApp);
  const legacyName = `.${appBase}.new`;
  const prefix = `.${appBase}.new-`;
  const preserved = new Set(Array.from(preservePaths, (p) => resolve(p)));

  const lock = acquireMacUpdateLock(resolvedApp);
  if (!lock) {
    return [];
  }

  try {
    let entries: string[];
    try {
      entries = readdirSync(parentDir);
    } catch {
      return [];
    }

    const removed: string[] = [];
    for (const name of entries) {
      if (name !== legacyName && !name.startsWith(prefix)) continue;
      const full = resolve(parentDir, name);
      if (preserved.has(full)) continue;
      try {
        safeRemoveStagingPath(full);
        removed.push(full);
      } catch (err) {
        console.warn(`[update][mac-staging] 清理残留暂存目录失败 (${full}):`, err);
      }
    }
    return removed;
  } finally {
    lock.release();
  }
}

/** 使用 APFS 克隆（`cp -cRp`）把当前 `.app` 复制到暂存目录；不支持 clonefile 的文件系统自动回退 `cp -Rp`。 */
export async function cloneMacAppToStaging(currentAppPath: string, stagedAppPath: string): Promise<void> {
  safeRemoveStagingPath(stagedAppPath);
  mkdirSync(dirname(stagedAppPath), { recursive: true });
  try {
    await execFileAsync('cp', ['-cRp', currentAppPath, stagedAppPath]);
  } catch {
    safeRemoveStagingPath(stagedAppPath);
    await execFileAsync('cp', ['-Rp', currentAppPath, stagedAppPath]);
  }
}

function parseManifestRelPath(relPosixPath: string): string[] {
  if (
    !relPosixPath ||
    relPosixPath.includes('\0') ||
    relPosixPath.includes('\\') ||
    relPosixPath.startsWith('/') ||
    relPosixPath.endsWith('/')
  ) {
    failMacDeltaSecurity(`非法清单路径: ${relPosixPath}`);
  }
  const parts = relPosixPath.split('/');
  if (parts.length === 0 || parts.some((p) => !p || p === '.' || p === '..')) {
    failMacDeltaSecurity(`非法清单路径: ${relPosixPath}`);
  }
  return parts;
}

function resolveInsideApp(appRoot: string, relPosixPath: string): { full: string; parts: string[] } {
  const parts = parseManifestRelPath(relPosixPath);
  const resolvedRoot = resolve(appRoot);
  const full = resolve(resolvedRoot, ...parts);
  const rel = relative(resolvedRoot, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    failMacDeltaSecurity(`清单路径越界: ${relPosixPath}`);
  }
  return { full, parts };
}

/**
 * 校验清单中符号链接目标必须是相对路径，且解析后（含经由清单内其它符号链接的跳转）始终落在 `.app` 包内。
 * 合法示例：`Versions/Current -> A`、`Electron Framework -> Versions/Current/Electron Framework`。
 */
export function validateSymlinkTargetInsideApp(
  relPosixPath: string,
  target: string,
  symlinkTargets?: ReadonlyMap<string, string>,
): string {
  const parts = parseManifestRelPath(relPosixPath);
  if (typeof target !== 'string' || target.length === 0) {
    failMacDeltaSecurity(`符号链接条目缺少有效目标: ${relPosixPath}`);
  }
  if (target.includes('\0') || target.includes('\\')) {
    failMacDeltaSecurity(`符号链接目标包含非法字符 (${relPosixPath} -> ${target})`);
  }
  if (target.startsWith('/') || posix.isAbsolute(target) || isAbsolute(target) || /^[a-zA-Z]:/.test(target)) {
    failMacDeltaSecurity(`拒绝绝对路径符号链接 (${relPosixPath} -> ${target})`);
  }

  // 1) 词法逐段检查：任何中间步骤都不得越出 .app 根目录
  const lexicalStack = parts.slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (lexicalStack.length === 0) {
        failMacDeltaSecurity(`符号链接目标越出应用包范围 (${relPosixPath} -> ${target})`);
      }
      lexicalStack.pop();
    } else {
      lexicalStack.push(seg);
    }
  }
  if (lexicalStack.length === 0) {
    failMacDeltaSecurity(`符号链接目标指向应用包根目录本身 (${relPosixPath} -> ${target})`);
  }

  // 2) 若提供了清单中的符号链接表，进一步沿链接链展开（按大小写/NFC 规范化键查找，限制最大跳数防循环或链式越界）
  if (symlinkTargets && symlinkTargets.size > 0) {
    const normalizedSymlinkTargets = new Map<string, string>();
    for (const [k, v] of symlinkTargets.entries()) {
      normalizedSymlinkTargets.set(normalizeFsKey(k), v);
    }

    const stack = parts.slice(0, -1);
    const pending = target.split('/');
    let hops = 0;

    while (pending.length > 0) {
      const seg = pending.shift()!;
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (stack.length === 0) {
          failMacDeltaSecurity(`符号链接链解析越出应用包范围 (${relPosixPath} -> ${target})`);
        }
        stack.pop();
        continue;
      }

      stack.push(seg);
      const curPosix = stack.join('/');
      const chainedTarget = normalizedSymlinkTargets.get(normalizeFsKey(curPosix));
      if (chainedTarget !== undefined) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          failMacDeltaSecurity(`符号链接解析超过最大层级限制（可能存在循环） (${relPosixPath} -> ${target})`);
        }
        if (
          !chainedTarget ||
          chainedTarget.includes('\0') ||
          chainedTarget.includes('\\') ||
          chainedTarget.startsWith('/') ||
          posix.isAbsolute(chainedTarget) ||
          isAbsolute(chainedTarget) ||
          /^[a-zA-Z]:/.test(chainedTarget)
        ) {
          failMacDeltaSecurity(`链式符号链接目标非法 (${curPosix} -> ${chainedTarget})`);
        }
        stack.pop();
        pending.unshift(...chainedTarget.split('/'));
      }
    }

    if (stack.length === 0) {
      failMacDeltaSecurity(`符号链接链解析指向应用包根目录本身 (${relPosixPath} -> ${target})`);
    }
    return stack.join('/');
  }

  return lexicalStack.join('/');
}

/**
 * 写入前对清单做结构、SHA-256 摘要与符号链接安全校验：
 * - 所有文件/符号链接与 blobLocations 的 sha256 均满足 `/^[0-9a-f]{64}$/`；
 * - 所有路径必须是合法相对路径，拒绝大小写/Unicode NFC 规范化后重名冲突；
 * - 同一路径不能既是文件又是其他条目的父目录（按规范化键匹配）；
 * - 任何条目的父路径不能是清单里的符号链接条目（按规范化键匹配）；
 * - 所有符号链接目标必须为相对路径且解析后仍在 `.app` 包内。
 */
export function validateMacManifestStructure(
  files: Record<string, MacFileEntry>,
  diff?: MacManifestDiff,
  blobLocations?: Record<string, MacBlobLocation>,
): Map<string, string> {
  const normalizedEntries = new Map<string, { rawPath: string; entry: MacFileEntry }>();
  const symlinkTargets = new Map<string, string>();
  const rawSymlinks: Array<{ path: string; target: string }> = [];

  if (blobLocations) {
    for (const sha of Object.keys(blobLocations)) {
      if (!isValidSha256Hex(sha)) {
        failMacDeltaSecurity(`blobLocations 包含非法 SHA-256 键: ${sha}`);
      }
    }
  }

  const registerEntry = (rawPath: string, entry: MacFileEntry, fromDiff: boolean): void => {
    const parts = parseManifestRelPath(rawPath);
    const canonical = parts.join('/');
    if (!entry || typeof entry !== 'object') {
      failMacDeltaSecurity(`清单条目格式无效: ${canonical}`);
    }
    if (!isValidSha256Hex(entry.sha256)) {
      failMacDeltaSecurity(`清单条目 SHA-256 格式非法 (${canonical}): ${String(entry.sha256)}`);
    }

    const normKey = normalizeFsKey(canonical);
    const existing = normalizedEntries.get(normKey);
    if (existing) {
      if (existing.rawPath !== canonical) {
        failMacDeltaSecurity(`清单存在大小写或 Unicode 规范化冲突路径: ${existing.rawPath} 与 ${canonical}`);
      }
      if (!fromDiff) {
        failMacDeltaSecurity(`清单存在重复路径条目: ${canonical}`);
      }
      const existingSym = existing.entry.type === 'symlink';
      const entrySym = entry.type === 'symlink';
      if (existingSym !== entrySym || (entrySym && existing.entry.target !== entry.target)) {
        failMacDeltaSecurity(`清单存在冲突的重复路径条目: ${canonical}`);
      }
    }

    normalizedEntries.set(normKey, { rawPath: canonical, entry });
    if (entry.type === 'symlink') {
      if (entry.target === undefined) {
        failMacDeltaSecurity(`符号链接条目缺少 target: ${canonical}`);
      }
      symlinkTargets.set(normKey, entry.target);
      rawSymlinks.push({ path: canonical, target: entry.target });
    }
  };

  for (const [relPath, entry] of Object.entries(files)) {
    registerEntry(relPath, entry, false);
  }

  if (diff) {
    for (const blob of diff.blobsToDownload) {
      if (!isValidSha256Hex(blob.sha256)) {
        failMacDeltaSecurity(`diff.blobsToDownload 包含非法 SHA-256 摘要: ${String(blob.sha256)}`);
      }
    }
    for (const item of [...diff.added, ...diff.modified]) {
      registerEntry(item.path, item.entry, true);
    }
    for (const relPath of diff.removed) {
      parseManifestRelPath(relPath);
    }
    for (const ch of diff.chmodOnly) {
      const parts = parseManifestRelPath(ch.path);
      const canonical = parts.join('/');
      const found = normalizedEntries.get(normalizeFsKey(canonical));
      if (found && found.rawPath !== canonical) {
        failMacDeltaSecurity(`chmodOnly 路径存在大小写或 Unicode 规范化冲突: ${found.rawPath} 与 ${canonical}`);
      }
      if (found?.entry.type === 'symlink') {
        failMacDeltaSecurity(`拒绝在符号链接条目上执行 chmod: ${canonical}`);
      }
    }
  }

  const checkAncestors = (canonicalPath: string): void => {
    const parts = canonicalPath.split('/');
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/');
      const ancestorRecord = normalizedEntries.get(normalizeFsKey(ancestor));
      if (!ancestorRecord) continue;
      if (ancestorRecord.entry.type === 'symlink') {
        failMacDeltaSecurity(`清单结构非法：路径 ${canonicalPath} 的父路径 ${ancestorRecord.rawPath} 是符号链接条目`);
      }
      failMacDeltaSecurity(`清单结构非法：${ancestorRecord.rawPath} 既是文件又是 ${canonicalPath} 的父目录`);
    }
  };

  for (const { rawPath } of normalizedEntries.values()) {
    checkAncestors(rawPath);
  }
  if (diff) {
    for (const ch of diff.chmodOnly) {
      checkAncestors(parseManifestRelPath(ch.path).join('/'));
    }
  }

  for (const { path: canonical, target } of rawSymlinks) {
    validateSymlinkTargetInsideApp(canonical, target, symlinkTargets);
  }

  return symlinkTargets;
}

/**
 * 使用 lstat 逐级校验从 `appRoot` 到目标父目录的每一层都不是符号链接且均为真实目录。
 * 当 `createMissingDirs` 为 true 时，逐级创建缺失目录并再次用 lstat 确认。
 */
function assertSafeAncestors(
  appRoot: string,
  parts: string[],
  createMissingDirs: boolean,
): { full: string; missingAncestor: boolean } {
  const resolvedRoot = resolve(appRoot);
  let rootStat;
  try {
    rootStat = lstatSync(resolvedRoot);
  } catch (err) {
    failMacDeltaSecurity(`暂存应用根目录不可访问 (${resolvedRoot}): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    failMacDeltaSecurity(`暂存应用根目录不是真实目录（或为符号链接）: ${resolvedRoot}`);
  }

  let cur = resolvedRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (!isEnoent(err)) {
        failMacDeltaSecurity(`无法检查暂存目录父路径 (${cur}): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!createMissingDirs) {
        return { full: resolve(resolvedRoot, ...parts), missingAncestor: true };
      }
      mkdirSync(cur);
      st = lstatSync(cur);
    }

    if (st.isSymbolicLink()) {
      failMacDeltaSecurity(`检测到符号链接祖先目录，拒绝穿越暂存包: ${parts.slice(0, i + 1).join('/')}`);
    }
    if (!st.isDirectory()) {
      failMacDeltaSecurity(`父路径不是目录，拒绝继续操作: ${parts.slice(0, i + 1).join('/')}`);
    }
  }

  return { full: resolve(resolvedRoot, ...parts), missingAncestor: false };
}

function pruneEmptyParents(startDir: string, stopAtDir: string): void {
  let cur = resolve(startDir);
  const stop = resolve(stopAtDir);
  const stopPrefix = stop.endsWith(sep) ? stop : `${stop}${sep}`;
  while (cur !== stop && cur.startsWith(stopPrefix)) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) break;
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
  /** 可选任务 ID；未显式传入 stagedAppPath 时用于构造同卷独立暂存目录 `.Triumvir.app.new-<taskId>` */
  taskId?: string;
  /** 可选取消信号：新下载覆盖旧任务时中止并清理当前任务的暂存目录 */
  signal?: AbortSignal;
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
  /** 验签通过后回传当前应用签名信息（供服务记录期望的 TeamIdentifier 写入 swap helper） */
  onVerifiedSignature?: (info: MacAppSignatureInfo) => void;
}

/**
 * macOS 增量更新暂存构建流程：
 * 0. 写入前校验清单结构与符号链接合法性（拒绝路径冲突、符号链接祖先、绝对路径或越界符号链接）；
 * 1. 下载缺失或变化文件的去重 blob，逐一校验 sha256；
 * 2. APFS 克隆当前 `.app` 到同目录独立隐藏暂存 `.Triumvir.app.new-<taskId>`；
 * 3. 应用删除、新增/修改文件（写入后再次校验 sha256）、符号链接与权限位（每次操作前逐级 lstat 校验祖先非符号链接，绝不跟随符号链接）；
 * 4. 签名校验：
 *    - 当前应用为 `unknown`：直接中止并保留旧版；
 *    - 当前应用为 `team`：暂存应用必须 `codesign --verify --deep --strict` 通过，且 TeamIdentifier 与 bundle identifier 均与当前应用一致，绝不重签；
 *    - 当前应用为 `adhoc`：先 strict verify（通过则保留原签名，支持平滑升到 Developer ID）；失败时仅当暂存应用非团队签名才允许 ad-hoc 重签后再 verify；
 * 5. 任何一步失败或取消立刻清理本任务暂存目录并保留旧版 `.app` 完好无损。
 */
export async function applyMacDeltaUpdate(opts: ApplyMacUpdateOptions): Promise<string> {
  const currentAppPath = resolve(opts.currentAppPath);
  const stagedAppPath = opts.stagedAppPath
    ? resolve(opts.stagedAppPath)
    : createMacStagingAppPath(currentAppPath, opts.taskId);
  const signApp = opts.signApp ?? defaultSignMacApp;
  const verifyApp = opts.verifyApp ?? defaultVerifyMacApp;
  const getAppSignatureInfo = opts.getAppSignatureInfo ?? defaultGetMacAppSignatureInfo;
  const cloneApp = opts.cloneApp ?? cloneMacAppToStaging;

  throwIfAborted(opts.signal);

  // 0. 写入前先做清单结构、SHA-256 格式与符号链接目标校验，违规直接记日志并中止，绝不触碰磁盘
  const symlinkTargets = validateMacManifestStructure(
    opts.manifest.files,
    opts.diff,
    opts.manifest.blobLocations,
  );

  mkdirSync(opts.blobsDir, { recursive: true });

  const totalBytes = opts.diff.downloadBytes;
  let downloadedBytes = 0;
  opts.onProgress?.(0, totalBytes);

  // 1. 下载并校验 sha256 blobs（复用本地已验证缓存；缓存路径严格限制在 blobsDir 内且校验失败只删单个普通文件）
  const missingBlobs: Array<{ sha256: string; size: number; localBlobPath: string }> = [];
  for (const blob of opts.diff.blobsToDownload) {
    throwIfAborted(opts.signal);
    const localBlobPath = resolveBlobPathInsideDir(opts.blobsDir, blob.sha256);
    let cacheHit = false;
    let cachedStat = null;
    try {
      cachedStat = lstatSync(localBlobPath);
    } catch (err) {
      if (!isEnoent(err)) {
        failMacDeltaSecurity(`无法检查本地 blob 缓存 (${localBlobPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (cachedStat) {
      if (!cachedStat.isFile()) {
        failMacDeltaSecurity(`本地 blob 缓存路径不是普通文件（拒绝跟随或删除）: ${localBlobPath}`);
      }
      try {
        const actual = await sha256File(localBlobPath);
        if (actual === blob.sha256) {
          cacheHit = true;
          downloadedBytes += blob.size;
          opts.onProgress?.(Math.min(totalBytes, downloadedBytes), totalBytes);
        } else {
          removeCachedBlobFile(localBlobPath);
        }
      } catch {
        removeCachedBlobFile(localBlobPath);
      }
    }

    if (!cacheHit) {
      missingBlobs.push({ sha256: blob.sha256, size: blob.size, localBlobPath });
    }
  }

  if (missingBlobs.length > 0) {
    throwIfAborted(opts.signal);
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
      await opts.source.fetchVerifiedBlobsFromPacks(
        packRequests,
        (delta) => {
          downloadedBytes += delta;
          opts.onProgress?.(Math.min(totalBytes, downloadedBytes), totalBytes);
        },
        opts.signal,
      );
    } else {
      for (const blob of missingBlobs) {
        throwIfAborted(opts.signal);
        let blobProgress = 0;
        await opts.source.fetchVerifiedFile(
          `${opts.channel}/mac-blobs/${blob.sha256}`,
          blob.localBlobPath,
          blob.sha256,
          (delta) => {
            blobProgress += delta;
            opts.onProgress?.(Math.min(totalBytes, downloadedBytes + blobProgress), totalBytes);
          },
          opts.signal,
        );
        downloadedBytes += blob.size;
        opts.onProgress?.(Math.min(totalBytes, downloadedBytes), totalBytes);
      }
    }
  }

  throwIfAborted(opts.signal);

  // 2. APFS 克隆到本任务独立暂存目录并应用变更；失败或取消时彻底清理本任务的 stagedAppPath，保留旧版
  try {
    await cloneApp(currentAppPath, stagedAppPath);
    throwIfAborted(opts.signal);

    // 3a. 删除多余文件（逐级 lstat 校验祖先非符号链接；目标本身是符号链接时仅 unlink 链接本身）
    for (const relPath of opts.diff.removed) {
      throwIfAborted(opts.signal);
      const { parts } = resolveInsideApp(stagedAppPath, relPath);
      const { full, missingAncestor } = assertSafeAncestors(stagedAppPath, parts, false);
      if (missingAncestor) continue;
      let targetStat;
      try {
        targetStat = lstatSync(full);
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        unlinkSync(full);
      } else {
        safeRemoveStagingPath(full);
      }
      pruneEmptyParents(dirname(full), stagedAppPath);
    }

    // 3b. 写入新增/修改文件与符号链接
    for (const item of [...opts.diff.added, ...opts.diff.modified]) {
      throwIfAborted(opts.signal);
      const { parts } = resolveInsideApp(stagedAppPath, item.path);
      const { full: dest } = assertSafeAncestors(stagedAppPath, parts, true);

      let existingStat = null;
      try {
        existingStat = lstatSync(dest);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
      if (existingStat) {
        if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
          unlinkSync(dest);
        } else {
          safeRemoveStagingPath(dest);
        }
      }

      if (item.entry.type === 'symlink') {
        if (item.entry.target === undefined) {
          failMacDeltaSecurity(`符号链接条目缺少 target: ${item.path}`);
        }
        validateSymlinkTargetInsideApp(item.path, item.entry.target, symlinkTargets);
        // 再次确认祖先非符号链接后创建符号链接
        assertSafeAncestors(stagedAppPath, parts, false);
        symlinkSync(item.entry.target, dest);
      } else {
        const blobPath = resolveBlobPathInsideDir(opts.blobsDir, item.entry.sha256);
        let blobStat;
        try {
          blobStat = lstatSync(blobPath);
        } catch {
          throw new Error(`缺少已校验的 blob 文件: ${item.entry.sha256}`);
        }
        if (!blobStat.isFile()) {
          failMacDeltaSecurity(`blob 缓存条目不是普通文件: ${blobPath}`);
        }
        // 写入前再次确认祖先目录安全
        assertSafeAncestors(stagedAppPath, parts, false);
        copyWithClone(blobPath, dest);
        const writtenStat = lstatSync(dest);
        if (writtenStat.isSymbolicLink() || !writtenStat.isFile()) {
          failMacDeltaSecurity(`写入目标不是普通文件（疑似符号链接替换）: ${item.path}`);
        }
        const writtenHash = await sha256File(dest);
        if (writtenHash !== item.entry.sha256) {
          throw new Error(`写入暂存文件后 SHA-256 不一致: ${item.path}`);
        }
        // chmod 前确认祖先与目标均非符号链接，防止 chmod 跟随链接
        assertSafeAncestors(stagedAppPath, parts, false);
        const chmodStat = lstatSync(dest);
        if (chmodStat.isSymbolicLink() || !chmodStat.isFile()) {
          failMacDeltaSecurity(`拒绝在符号链接或非普通文件上执行 chmod: ${item.path}`);
        }
        chmodSync(dest, item.entry.mode & 0o777);
      }
    }

    // 3c. 仅变更权限位的文件
    for (const ch of opts.diff.chmodOnly) {
      throwIfAborted(opts.signal);
      const { parts } = resolveInsideApp(stagedAppPath, ch.path);
      const { full: dest, missingAncestor } = assertSafeAncestors(stagedAppPath, parts, false);
      if (missingAncestor) {
        failMacDeltaSecurity(`chmod 目标父目录不存在: ${ch.path}`);
      }
      let targetStat;
      try {
        targetStat = lstatSync(dest);
      } catch (err) {
        failMacDeltaSecurity(`chmod 目标不存在或不可访问 (${ch.path}): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        failMacDeltaSecurity(`拒绝在符号链接或非普通文件上执行 chmod: ${ch.path}`);
      }
      chmodSync(dest, ch.mode & 0o777);
    }

    throwIfAborted(opts.signal);

    // 4. 校验签名完整性与签名身份连续性：
    //    - 当前应用签名状态为 unknown 时一律中止；
    //    - 当前应用为 team 时，暂存应用必须 strict verify 通过，且 TeamIdentifier 和 bundle id 均一致；
    //    - 只有确认当前应用为 adhoc 时，verify 失败才允许 ad-hoc 重签兜底（且拒绝覆盖团队签名的暂存包）。
    const currentSig = await getAppSignatureInfo(currentAppPath);
    throwIfAborted(opts.signal);
    if (currentSig.kind === 'unknown') {
      failMacSignature(`当前应用签名状态未知，拒绝更新 (currentApp=${currentAppPath})`);
    }

    let initialVerifyError: unknown = null;
    try {
      await verifyApp(stagedAppPath);
    } catch (err) {
      initialVerifyError = err;
    }
    throwIfAborted(opts.signal);

    if (currentSig.kind === 'team') {
      if (initialVerifyError !== null) {
        failMacSignature(
          `团队签名应用暂存包 strict verify 失败 (currentTeamId=${currentSig.teamId}, currentIdentifier=${currentSig.identifier ?? 'null'})`,
          initialVerifyError,
        );
      }

      const stagedSig = await getAppSignatureInfo(stagedAppPath);
      throwIfAborted(opts.signal);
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

      // bundle identifier 比较：以 Contents/Info.plist 的 CFBundleIdentifier 为准，codesign Identifier 作辅助
      const currentPlistId = readBundleIdentifierFromInfoPlist(currentAppPath);
      const stagedPlistId = readBundleIdentifierFromInfoPlist(stagedAppPath);
      const hasAnyPlistId = Boolean(currentPlistId || stagedPlistId);
      if (hasAnyPlistId || !opts.getAppSignatureInfo) {
        if (!currentPlistId || !stagedPlistId || stagedPlistId !== currentPlistId) {
          failMacSignature(
            `暂存包 Info.plist CFBundleIdentifier 与当前应用不一致 (expected=${currentPlistId ?? 'null'}, actual=${stagedPlistId ?? 'null'})`,
          );
        }
        if (
          (currentSig.identifier && currentSig.identifier !== currentPlistId) ||
          (stagedSig.identifier && stagedSig.identifier !== stagedPlistId)
        ) {
          failMacSignature(
            `暂存包或当前应用 codesign Identifier 与 Info.plist 不一致 (currentPlist=${currentPlistId}, currentSig=${currentSig.identifier ?? 'null'}, stagedPlist=${stagedPlistId}, stagedSig=${stagedSig.identifier ?? 'null'})`,
          );
        }
      } else if (!currentSig.identifier || !stagedSig.identifier || stagedSig.identifier !== currentSig.identifier) {
        failMacSignature(
          `暂存包 bundle identifier 与当前应用不一致 (expected=${currentSig.identifier ?? 'null'}, actual=${stagedSig.identifier ?? 'null'})`,
        );
      }
    } else if (initialVerifyError !== null) {
      const stagedSig = await getAppSignatureInfo(stagedAppPath);
      throwIfAborted(opts.signal);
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

    throwIfAborted(opts.signal);
    opts.onVerifiedSignature?.(currentSig);
    opts.onProgress?.(totalBytes, totalBytes);
    return stagedAppPath;
  } catch (err) {
    try {
      safeRemoveStagingPath(stagedAppPath);
    } catch (cleanupErr) {
      console.warn(`[update][mac-staging] 清理失败暂存目录异常 (${stagedAppPath}):`, cleanupErr);
    }
    throw err;
  }
}

export interface SwapHelperOptions {
  currentAppPath: string;
  stagedAppPath: string;
  helperDir: string;
  /** 任务 ID：附加到 helper 脚本名与 .old 备份目录名以按任务隔离 */
  taskId?: string;
  /** 当前应用为团队签名时写入期望的 TeamIdentifier，helper 在切换前复核一致 */
  expectedTeamId?: string | null;
  /** 可选覆盖 codesign 命令（默认 'codesign'，测试可注入 mock 脚本） */
  codesignBin?: string;
  pid?: number;
  reopen?: boolean;
}

function resolveSwapTaskId(opts: SwapHelperOptions): string {
  const fromOpt = opts.taskId?.trim();
  if (fromOpt) {
    const safe = fromOpt.replace(/[^A-Za-z0-9_-]/g, '');
    if (safe) return safe;
  }
  const stagedBase = basename(opts.stagedAppPath);
  const appPrefix = `.${basename(opts.currentAppPath)}.new-`;
  if (stagedBase.startsWith(appPrefix)) {
    const suffix = stagedBase.slice(appPrefix.length).replace(/[^A-Za-z0-9_-]/g, '');
    if (suffix) return suffix;
  }
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

/** 生成退出后先复核签名再原子替换并重新打开 `.app` 的独立 helper bash 脚本 */
export function writeMacSwapHelperScript(opts: SwapHelperOptions): string {
  mkdirSync(opts.helperDir, { recursive: true });
  const taskId = resolveSwapTaskId(opts);
  const scriptPath = join(opts.helperDir, `apply-mac-update-${taskId}.sh`);
  const logPath = join(opts.helperDir, 'apply-mac-update.log');
  const oldBackup = join(dirname(opts.currentAppPath), `.${basename(opts.currentAppPath)}.old-${taskId}`);
  const pid = opts.pid ?? process.pid;
  const reopen = opts.reopen !== false ? '1' : '0';
  const expectedTeamId = opts.expectedTeamId?.trim() || '';
  const codesignBin = opts.codesignBin?.trim() || 'codesign';

  const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

  const script = `#!/usr/bin/env bash
set -u
PID=${pid}
TASK_ID=${sq(taskId)}
TARGET=${sq(opts.currentAppPath)}
NEW=${sq(opts.stagedAppPath)}
OLD=${sq(oldBackup)}
LOG=${sq(logPath)}
REOPEN=${reopen}
LSREGISTER=${sq(LSREGISTER)}
CODESIGN=${sq(codesignBin)}
EXPECTED_TEAM_ID=${sq(expectedTeamId)}

exec >>"$LOG" 2>&1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Start macOS update swap: task=$TASK_ID pid=$PID target=$TARGET staged=$NEW"

validate_staged() {
  if [ -L "$NEW" ] || [ ! -d "$NEW" ] || [ -L "$NEW/Contents" ] || [ ! -d "$NEW/Contents" ]; then
    echo "Staged app missing, invalid, or symlink: $NEW"
    exit 1
  fi
}

validate_staged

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

validate_staged

# 移动旧应用前再次严格验签（若为团队签名则核对 TeamIdentifier）
if ! "$CODESIGN" --verify --deep --strict "$NEW"; then
  echo "Staged app codesign strict verify failed: $NEW; keeping old app untouched"
  exit 1
fi

if [ -n "$EXPECTED_TEAM_ID" ]; then
  SIGN_INFO=$("$CODESIGN" -dv "$NEW" 2>&1 || true)
  ACTUAL_TEAM_ID=$(printf '%s\\n' "$SIGN_INFO" | awk -F= '/^TeamIdentifier=/{print $2; exit}' | tr -d '\\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
  if [ -z "$ACTUAL_TEAM_ID" ] || [ "$ACTUAL_TEAM_ID" != "$EXPECTED_TEAM_ID" ]; then
    echo "Staged app TeamIdentifier mismatch: expected=$EXPECTED_TEAM_ID actual=\${ACTUAL_TEAM_ID:-<empty>}; keeping old app untouched"
    exit 1
  fi
fi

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

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Swap succeeded (task=$TASK_ID)"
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
