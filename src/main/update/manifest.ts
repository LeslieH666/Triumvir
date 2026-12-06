import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { join, posix } from 'node:path';

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

export const MAC_INVALID_MANIFEST_ERROR =
  '此更新包含无效的文件或目录，当前版本已保留。请从官方发布页下载最新版。';

export function assertValidSha256Hex(value: unknown, context: string): string {
  if (!isValidSha256Hex(value)) {
    console.error(`[update][manifest] 非法 SHA-256 摘要 (${context}): ${String(value)}`);
    throw new Error(MAC_INVALID_MANIFEST_ERROR, { cause: `invalid sha256 at ${context}` });
  }
  return value;
}

export interface MacFileEntry {
  /** 省略或 'file' 为普通文件；'symlink' 为符号链接 */
  type?: 'file' | 'symlink';
  sha256: string;
  size: number;
  mode: number;
  /** type === 'symlink' 时的链接目标 */
  target?: string;
}

export interface MacBlobLocation {
  tag: string;
  asset: string;
  offset: number;
  size: number;
}

export interface MacLatestManifest {
  version: string;
  releasedAt: number;
  notes: string;
  fullBytes: number;
  dmg?: {
    file: string;
    sha256: string;
    size: number;
  };
  files: Record<string, MacFileEntry>;
  /** GitHub Releases 源使用的 pack 索引：sha256 -> { tag, asset, offset, size } */
  blobLocations?: Record<string, MacBlobLocation>;
}

export interface WinLatestManifest {
  version: string;
  releasedAt: number;
  notes: string;
  fullBytes: number;
  ymlFile: string;
  files: Array<{
    url: string;
    sha512?: string;
    sha256?: string;
    size: number;
  }>;
}

export interface MacManifestDiff {
  added: Array<{ path: string; entry: MacFileEntry }>;
  modified: Array<{ path: string; entry: MacFileEntry }>;
  chmodOnly: Array<{ path: string; mode: number }>;
  removed: string[];
  /** 需要下载的去重 blob（仅普通文件；按 sha256 去重） */
  blobsToDownload: Array<{ sha256: string; size: number; samplePath: string }>;
  /** 本次实际需要下载的字节数（去重后） */
  downloadBytes: number;
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * 扫描 macOS `.app` 目录树，生成 `{ 相对POSIX路径: { sha256, size, mode, type?, target? } }` 清单。
 * 不跟随符号链接（lstatSync），保留符号链接自身目标与权限位。
 */
export async function scanAppManifest(appDir: string): Promise<{
  files: Record<string, MacFileEntry>;
  fullBytes: number;
}> {
  const entries: Array<[string, MacFileEntry]> = [];
  let fullBytes = 0;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const fullPath = join(dir, d.name);
      const relPath = relPrefix ? posix.join(relPrefix, d.name) : d.name;
      const st = lstatSync(fullPath);
      const mode = st.mode & 0o777;

      if (st.isSymbolicLink()) {
        const target = readlinkSync(fullPath);
        entries.push([
          relPath,
          {
            type: 'symlink',
            target,
            sha256: sha256Buffer(target),
            size: 0,
            mode,
          },
        ]);
      } else if (st.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (st.isFile()) {
        const sha256 = await sha256File(fullPath);
        fullBytes += st.size;
        entries.push([
          relPath,
          {
            sha256,
            size: st.size,
            mode,
          },
        ]);
      }
    }
  };

  await walk(appDir, '');
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const files: Record<string, MacFileEntry> = Object.fromEntries(entries);
  return { files, fullBytes };
}

function isSymlinkEntry(entry: MacFileEntry): boolean {
  return entry.type === 'symlink';
}

function sameContent(a: MacFileEntry, b: MacFileEntry): boolean {
  const aSym = isSymlinkEntry(a);
  const bSym = isSymlinkEntry(b);
  if (aSym !== bSym) return false;
  if (aSym) return a.target === b.target;
  return a.sha256 === b.sha256 && a.size === b.size;
}

/**
 * 对比当前本地 `.app` 清单与目标版本清单，计算出新增/修改/仅改权限/删除与需下载的去重 blobs。
 */
export function diffMacManifests(
  currentFiles: Record<string, MacFileEntry>,
  targetFiles: Record<string, MacFileEntry>,
): MacManifestDiff {
  const added: Array<{ path: string; entry: MacFileEntry }> = [];
  const modified: Array<{ path: string; entry: MacFileEntry }> = [];
  const chmodOnly: Array<{ path: string; mode: number }> = [];
  const removed: string[] = [];

  const blobMap = new Map<string, { sha256: string; size: number; samplePath: string }>();

  const recordBlob = (path: string, entry: MacFileEntry): void => {
    if (isSymlinkEntry(entry)) return;
    const sha256 = assertValidSha256Hex(entry.sha256, `file:${path}`);
    if (!blobMap.has(sha256)) {
      blobMap.set(sha256, {
        sha256,
        size: entry.size,
        samplePath: path,
      });
    }
  };

  for (const [path, tgt] of Object.entries(targetFiles)) {
    assertValidSha256Hex(tgt.sha256, `manifest:${path}`);
    const cur = currentFiles[path];
    if (!cur) {
      added.push({ path, entry: tgt });
      recordBlob(path, tgt);
      continue;
    }
    if (!sameContent(cur, tgt)) {
      modified.push({ path, entry: tgt });
      recordBlob(path, tgt);
      continue;
    }
    if (!isSymlinkEntry(tgt) && (cur.mode & 0o777) !== (tgt.mode & 0o777)) {
      chmodOnly.push({ path, mode: tgt.mode & 0o777 });
    }
  }

  for (const path of Object.keys(currentFiles)) {
    if (!(path in targetFiles)) {
      removed.push(path);
    }
  }

  const blobsToDownload = Array.from(blobMap.values());
  const downloadBytes = blobsToDownload.reduce((sum, b) => sum + b.size, 0);

  return {
    added,
    modified,
    chmodOnly,
    removed,
    blobsToDownload,
    downloadBytes,
  };
}
