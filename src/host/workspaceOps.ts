import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { FsHomeResult, WsListResult } from './rpc';
import type { RemoteDirEntry, RemotePlatform } from '@shared/types';

const SKIP = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.turbo',
  '.cache',
  '.DS_Store',
  '.triumvir',
]);
const MAX_FILES = 20_000;
const MAX_READ_WRITE_BYTES = 25 * 1024 * 1024; // 25 MB
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_INVALID_CHAR_RE = /[<>:"|?*]/;
const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export function currentRemotePlatform(): RemotePlatform {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  return 'linux';
}

/** 将本机路径格式化为 / 分隔的远程 URI 路径（Windows 转为 /D:/proj） */
export function formatRemoteUriPath(nativePath: string): string {
  let p = nativePath.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(p)) {
    p = `/${p[0].toUpperCase()}${p.slice(1)}`;
  } else if (!p.startsWith('/')) {
    p = `/${p}`;
  }
  if (p.length > 1 && !/^\/[A-Za-z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, '');
    if (/^\/[A-Za-z]:$/.test(p)) p += '/';
  }
  return p;
}

/** 将客户端传入的路径（可能为 /D:/proj 或 D:\proj 或 /home/x）规范为本机原生路径 */
export function normalizeRemoteInputPath(raw: string): string {
  if (process.platform === 'win32') {
    const winMatch = /^\/([A-Za-z]:)(\/.*)?$/.exec(raw);
    const stripped = winMatch ? `${winMatch[1]}${winMatch[2] || '/'}` : raw;
    const replaced = stripped.replace(/\//g, '\\');
    return /^[A-Za-z]:$/.test(replaced) ? `${replaced}\\` : replaced;
  }
  return raw;
}

/**
 * 严格校验工作区内相对路径段（review-w3 #10）：
 * 拒绝控制字符、反斜杠/盘符/流名、..、以及 Windows 保留设备名/非法字符/尾随点或空格。
 */
export function normalizeRelSegments(
  rel: string,
  allowEmpty = false,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (typeof rel !== 'string') throw new Error('路径不能为空');
  if (!rel && allowEmpty) return [];
  if (!rel) throw new Error('路径不能为空');
  if (CONTROL_CHAR_RE.test(rel)) throw new Error('路径包含非法控制字符');
  const unified = rel.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified) || unified.includes(':')) {
    throw new Error('只允许相对工作区的路径');
  }
  const parts = unified.split('/').filter((s) => s.length > 0 && s !== '.');
  if (!parts.length) {
    if (allowEmpty) return [];
    throw new Error('路径不能为空');
  }
  for (const seg of parts) {
    if (seg === '..') throw new Error('路径不能超出工作区范围');
    if (platform === 'win32') {
      if (WIN_INVALID_CHAR_RE.test(seg) || WIN_RESERVED_NAME_RE.test(seg) || /[\s.]$/.test(seg)) {
        throw new Error(`路径段包含 Windows 非法名称或字符：${seg}`);
      }
    }
  }
  return parts;
}

function assertInsideRoot(wsReal: string, full: string): void {
  const rel = relative(wsReal, full);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('路径超出工作区范围，操作已拒绝');
  }
}

/** 逐层校验祖先目录链不包含符号链接/reparse point 且真实路径严格位于 wsReal 内 */
function walkVerifiedDir(wsReal: string, dirSegments: string[], createMissing: boolean): string {
  let cur = wsReal;
  for (const seg of dirSegments) {
    cur = join(cur, seg);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`工作区内部路径不允许为符号链接或非目录：${relative(wsReal, cur)}`);
      }
    } else if (createMissing) {
      mkdirSync(cur);
    } else {
      throw new Error(`找不到工作区目录：${relative(wsReal, cur)}`);
    }
    const real = realpathSync(cur);
    assertInsideRoot(wsReal, real);
    cur = real;
  }
  return cur;
}

export function handleFsHome(): FsHomeResult {
  const nativeHome = homedir();
  return {
    path: formatRemoteUriPath(nativeHome),
    nativePath: nativeHome,
    platform: currentRemotePlatform(),
  };
}

export function handleWsExists(root: string): { exists: boolean } {
  const nativeRoot = normalizeRemoteInputPath(root);
  try {
    return { exists: existsSync(nativeRoot) && statSync(nativeRoot).isDirectory() };
  } catch {
    return { exists: false };
  }
}

export function handleWsRealpath(root: string): { path: string; uriPath: string } {
  const nativeRoot = normalizeRemoteInputPath(root);
  let real: string;
  try {
    real = realpathSync.native ? realpathSync.native(nativeRoot) : realpathSync(nativeRoot);
  } catch {
    real = resolve(nativeRoot);
  }
  return { path: real, uriPath: formatRemoteUriPath(real) };
}

/** 远程目录浏览器专用（RemoteBrowser 选择任意项目文件夹） */
export function handleWsList(dir?: string): WsListResult {
  const target = dir ? normalizeRemoteInputPath(dir) : homedir();
  const resolved = resolve(target);
  const dirents = readdirSync(resolved, { withFileTypes: true });
  const entries: RemoteDirEntry[] = [];
  for (const e of dirents) {
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try {
        isDir = statSync(join(resolved, e.name)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    entries.push({
      name: e.name,
      path: formatRemoteUriPath(join(resolved, e.name)),
      isDir,
    });
  }
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return {
    path: formatRemoteUriPath(resolved),
    entries,
  };
}

/** 工作区限定范围内的目录列举（RemoteWorkspace.list 专用，严格受 root 边界与防符号链接约束，review-w3 #10） */
export function handleWsListRel(root: string, rel?: string): WsListResult {
  const nativeRoot = normalizeRemoteInputPath(root);
  const wsReal = realpathSync(nativeRoot);
  const segs = normalizeRelSegments(rel ?? '', true);
  const targetDir = walkVerifiedDir(wsReal, segs, false);
  const dirents = readdirSync(targetDir, { withFileTypes: true });
  const entries: RemoteDirEntry[] = [];
  for (const e of dirents) {
    if (e.isSymbolicLink()) continue;
    entries.push({
      name: e.name,
      path: formatRemoteUriPath(join(targetDir, e.name)),
      isDir: e.isDirectory(),
    });
  }
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return {
    path: formatRemoteUriPath(targetDir),
    entries,
  };
}

export function handleWsSnapshot(root: string): { entries: Array<[string, { size: number; mtime: number }]> } {
  const nativeRoot = normalizeRemoteInputPath(root);
  const entries: Array<[string, { size: number; mtime: number }]> = [];
  if (!existsSync(nativeRoot)) return { entries };

  const walk = (dir: string): void => {
    if (entries.length >= MAX_FILES) return;
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of dirents) {
      if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile()) {
        try {
          const st = lstatSync(p);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const relPosix = relative(nativeRoot, p).replace(/\\/g, '/');
          entries.push([relPosix, { size: st.size, mtime: st.mtimeMs }]);
        } catch {
          // 文件在遍历期间被删除
        }
        if (entries.length >= MAX_FILES) return;
      }
    }
  };
  walk(nativeRoot);
  return { entries };
}

/** 逐层校验无符号链接 + O_NOFOLLOW 句柄读取，阻断 TOCTOU 符号链接竞态（review-w3 #10） */
export function handleWsRead(root: string, rel: string): { dataBase64: string; size: number } {
  const nativeRoot = normalizeRemoteInputPath(root);
  const segs = normalizeRelSegments(rel);
  const wsReal = realpathSync(nativeRoot);
  const parentDir = walkVerifiedDir(wsReal, segs.slice(0, -1), false);
  const target = join(parentDir, segs[segs.length - 1]);
  assertInsideRoot(wsReal, target);

  if (!existsSync(target)) {
    throw new Error(`找不到文件「${rel}」`);
  }
  const lst = lstatSync(target);
  if (lst.isSymbolicLink()) throw new Error(`不允许读取符号链接：${rel}`);
  if (!lst.isFile()) throw new Error(`「${rel}」不是普通文件`);

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(target, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`「${rel}」不是普通文件`);
    if (st.size > MAX_READ_WRITE_BYTES) {
      throw new Error(`文件「${rel}」超过单次传输上限（25 MB）`);
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_READ_WRITE_BYTES) {
        throw new Error(`文件「${rel}」超过单次传输上限（25 MB）`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const result = Buffer.concat(chunks, total);
    return { dataBase64: result.toString('base64'), size: result.length };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 逐层校验无符号链接 + 排他临时文件写入后原子替换，杜绝覆盖符号链接与部分写入（review-w3 #10） */
export function handleWsWrite(root: string, rel: string, dataBase64: string): { size: number } {
  const nativeRoot = normalizeRemoteInputPath(root);
  const segs = normalizeRelSegments(rel);
  const buf = Buffer.from(dataBase64, 'base64');
  if (buf.length > MAX_READ_WRITE_BYTES) {
    throw new Error(`文件「${rel}」超过单次写入上限（25 MB）`);
  }
  const wsReal = realpathSync(nativeRoot);
  const parentDir = walkVerifiedDir(wsReal, segs.slice(0, -1), true);
  const target = join(parentDir, segs[segs.length - 1]);
  assertInsideRoot(wsReal, target);

  if (existsSync(target)) {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) throw new Error(`不允许写入符号链接：${rel}`);
    if (st.isDirectory()) throw new Error(`目标路径是目录，无法写入：${rel}`);
  }

  const tmpName = `.triumvir-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpFile = join(parentDir, tmpName);
  const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmpFile, writeFlags, 0o644);
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    closeSync(fd);
    fd = undefined;

    // 替换前再次复核目标不是符号链接
    if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
      throw new Error(`不允许写入符号链接：${rel}`);
    }
    renameSync(tmpFile, target);
    return { size: buf.length };
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略
      }
    }
    rmSync(tmpFile, { force: true });
    throw err;
  }
}

/** 逐层校验祖先目录链均非符号链接后删除目标（review-w3 #10） */
export function handleWsRemove(root: string, rel: string): { ok: boolean } {
  const nativeRoot = normalizeRemoteInputPath(root);
  const segs = normalizeRelSegments(rel);
  const wsReal = realpathSync(nativeRoot);
  let parentDir: string;
  try {
    parentDir = walkVerifiedDir(wsReal, segs.slice(0, -1), false);
  } catch {
    return { ok: true };
  }
  const target = join(parentDir, segs[segs.length - 1]);
  assertInsideRoot(wsReal, target);
  if (!existsSync(target)) return { ok: true };
  if (lstatSync(target).isSymbolicLink()) {
    throw new Error(`不允许删除符号链接：${rel}`);
  }
  const real = realpathSync(target);
  assertInsideRoot(wsReal, real);
  rmSync(real, { recursive: true, force: true });
  return { ok: true };
}
