import * as path from 'node:path';
import type { RemotePlatform, WorkspaceUri } from '@shared/types';

export type PathApi = typeof path.posix | typeof path.win32;

export interface ParsedWorkspaceUri {
  isRemote: boolean;
  host: 'local' | string;
  /** 规范化后的 URI：本机保留原始绝对路径；远程为 ssh://<hostId><uriPath> */
  uri: WorkspaceUri;
  /** URI 中的路径部分（远程以 / 开头，Windows 远程如 /D:/proj） */
  uriPath: string;
  /** 目标设备上的原生绝对路径（本机即原路径；远程 POSIX 为 /home/x/proj；远程 Windows 为 D:\proj） */
  nativePath: string;
  /** URI 路径是否包含 Windows 盘符（例如 /D:/proj 或 D:\proj） */
  looksWin32: boolean;
}

const SSH_URI_RE = /^ssh:\/\/([^/]+)(\/.*)?$/;
const FILE_URI_RE = /^file:\/\/(.*)$/;
const WIN_URI_DRIVE_RE = /^\/([A-Za-z]:)(\/.*)?$/;
const WIN_NATIVE_DRIVE_RE = /^([A-Za-z]:)(?:[\\/]|$)/;

/** 按目标平台返回对应的 Node path 实现（绝不在远程路径上误用本机 path.join） */
export function pathApiFor(platform: RemotePlatform): PathApi {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** 将本机或远程原生路径规范化为 URI 路径段（以 / 开头，分隔符统一为 /；Windows 路径转为 /D:/proj） */
export function toUriPath(nativePath: string): string {
  let p = nativePath.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (WIN_NATIVE_DRIVE_RE.test(p)) {
    p = `/${p[0].toUpperCase()}${p.slice(1)}`;
  } else if (WIN_URI_DRIVE_RE.test(p)) {
    p = `/${p[1].toUpperCase()}${p.slice(2)}`;
  } else if (!p.startsWith('/')) {
    p = `/${p}`;
  }
  // 去掉末尾多余的 /，但保留根目录 / 与盘符根目录 /D:/
  if (p.length > 1 && !/^\/[A-Za-z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, '');
    if (/^\/[A-Za-z]:$/.test(p)) p += '/';
  }
  return p;
}

/** 将 URI 路径段转换为目标设备原生路径（例如 /D:/proj + win32 -> D:\proj） */
export function toNativePath(uriPath: string, platform: RemotePlatform): string {
  const winMatch = WIN_URI_DRIVE_RE.exec(uriPath);
  if (platform === 'win32' || winMatch) {
    const stripped = winMatch ? `${winMatch[1]}${winMatch[2] || '/'}` : uriPath;
    const replaced = stripped.replace(/\//g, '\\');
    // 盘符根目录保持 D:\
    if (/^[A-Za-z]:$/.test(replaced)) return `${replaced}\\`;
    // 非根目录去掉尾随反斜杠
    if (replaced.length > 3 && replaced.endsWith('\\')) return replaced.replace(/\\+$/, '');
    return replaced;
  }
  let posix = uriPath.replace(/\\/g, '/');
  if (!posix.startsWith('/')) posix = `/${posix}`;
  if (posix.length > 1) posix = posix.replace(/\/+$/, '');
  return posix;
}

/** 构造标准远程工作区 URI：ssh://<hostId><uriPath>（Windows 远程路径写成 /D:/proj） */
export function formatRemoteUri(hostId: string, remotePath: string): WorkspaceUri {
  if (!hostId || /[/@\s]/.test(hostId)) {
    throw new Error(`无效的远程设备标识：${hostId}`);
  }
  return `ssh://${hostId}${toUriPath(remotePath)}`;
}

/** 判断 URI 是否指向远程设备工作区 */
export function isRemoteWorkspaceUri(uri: WorkspaceUri | undefined): boolean {
  return typeof uri === 'string' && SSH_URI_RE.test(uri);
}

/** 从工作区 URI 提取所属设备：本机返回 'local'，远程返回 hostId */
export function hostOfWorkspace(uri: WorkspaceUri | undefined): 'local' | string {
  if (!uri) return 'local';
  const m = SSH_URI_RE.exec(uri);
  return m ? m[1] : 'local';
}

/**
 * 解析工作区 URI：
 * - 远程：ssh://<hostId>/home/me/proj 或 ssh://win/D:/proj
 * - 本机：绝对路径（兼容旧记录）或 file:///Users/me/proj
 */
export function parseWorkspaceUri(uri: WorkspaceUri, platformHint?: RemotePlatform): ParsedWorkspaceUri {
  const ssh = SSH_URI_RE.exec(uri);
  if (ssh) {
    const host = ssh[1];
    const rawPath = ssh[2] || '/';
    const uriPath = toUriPath(rawPath);
    const looksWin32 = WIN_URI_DRIVE_RE.test(uriPath);
    const effectivePlatform: RemotePlatform = platformHint ?? (looksWin32 ? 'win32' : 'linux');
    return {
      isRemote: true,
      host,
      uri: `ssh://${host}${uriPath}`,
      uriPath,
      nativePath: toNativePath(uriPath, effectivePlatform),
      looksWin32,
    };
  }

  const fileMatch = FILE_URI_RE.exec(uri);
  if (fileMatch) {
    let raw = decodeURIComponent(fileMatch[1]);
    const looksWin32 = WIN_URI_DRIVE_RE.test(raw);
    const effectivePlatform: RemotePlatform = platformHint ?? (looksWin32 ? 'win32' : (process.platform as RemotePlatform));
    const nativePath = toNativePath(raw, effectivePlatform);
    return {
      isRemote: false,
      host: 'local',
      uri: nativePath,
      uriPath: toUriPath(nativePath),
      nativePath,
      looksWin32,
    };
  }

  const looksWin32 = WIN_NATIVE_DRIVE_RE.test(uri);
  return {
    isRemote: false,
    host: 'local',
    uri,
    uriPath: toUriPath(uri),
    nativePath: uri,
    looksWin32,
  };
}

/** 规范化相对路径为工作区内的安全相对路径段（拒绝空段、..、前导斜杠、盘符） */
export function normalizeRelativeSegments(rel: string): string[] {
  if (!rel || typeof rel !== 'string') {
    throw new Error('路径不能为空');
  }
  if (rel.includes('\0')) {
    throw new Error('路径包含非法字符');
  }
  const unified = rel.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw new Error('只允许相对工作区的路径');
  }
  const parts = unified.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (!parts.length || parts.some((seg) => seg === '..')) {
    throw new Error('路径不能超出工作区范围');
  }
  return parts;
}

/**
 * 判断候选路径是否严格位于工作区根路径内（按目标平台 pathApi 与大小写规则判定，不依赖本机 OS）。
 */
export function isPathInsideRoot(root: string, candidate: string, platform: RemotePlatform): boolean {
  const api = pathApiFor(platform);
  const normRoot = api.resolve(root);
  const normCand = api.resolve(normRoot, candidate);
  if (platform === 'win32') {
    const rLow = normRoot.toLowerCase();
    const cLow = normCand.toLowerCase();
    const rel = path.win32.relative(rLow, cLow);
    return !rel.startsWith('..') && !path.win32.isAbsolute(rel);
  }
  if (platform === 'darwin') {
    const rel = path.posix.relative(normRoot.toLowerCase(), normCand.toLowerCase());
    return !rel.startsWith('..') && !path.posix.isAbsolute(rel);
  }
  const rel = api.relative(normRoot, normCand);
  return !rel.startsWith('..') && !api.isAbsolute(rel);
}
