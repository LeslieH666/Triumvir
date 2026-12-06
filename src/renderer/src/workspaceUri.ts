/**
 * 工作区 URI（§9）：
 * - 本机：绝对路径（兼容旧记录），如 /Users/me/proj、C:\Users\me\proj
 * - 远程：ssh://<hostId><远程绝对路径>，如 ssh://devbox/home/me/proj、ssh://win/D:/proj
 *
 * 远程路径一律用 / 分隔，绝不使用本机的路径规则。
 */

export const LOCAL_HOST = 'local';

export interface ParsedWorkspace {
  /** 'local' 或远程设备 id */
  host: string;
  /** 本机：原样路径；远程：/ 分隔的绝对路径（Windows 形如 D:/proj，不带前导 /） */
  path: string;
}

const PREFIX = 'ssh://';
const DRIVE = /^\/?([A-Za-z]:)(\/|$)/;

export const isRemote = (uri: string | null | undefined): boolean => !!uri && uri.startsWith(PREFIX);

/** 远程路径规范化：\ → /，去掉多余的 /，Windows 盘符去掉前导 /，去掉末尾 /（根目录除外） */
export function normalizeRemotePath(p: string): string {
  let s = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const drive = DRIVE.exec(s);
  if (drive) {
    s = `${drive[1].toUpperCase()}/${s.slice(drive[0].length)}`;
    return s.length > 3 ? s.replace(/\/+$/, '') : s;
  }
  if (!s.startsWith('/')) s = `/${s}`;
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

export function parseWorkspace(uri: string): ParsedWorkspace {
  if (!isRemote(uri)) return { host: LOCAL_HOST, path: uri };
  const rest = uri.slice(PREFIX.length);
  const i = rest.indexOf('/');
  if (i < 0) return { host: rest, path: '/' };
  return { host: rest.slice(0, i), path: normalizeRemotePath(rest.slice(i)) };
}

/** 生成工作区 URI；本机直接返回路径 */
export function formatWorkspace(host: string, path: string): string {
  if (!host || host === LOCAL_HOST) return path;
  const p = normalizeRemotePath(path);
  return `${PREFIX}${host}${p.startsWith('/') ? p : `/${p}`}`;
}

export const hostOf = (uri: string | null | undefined): string => (uri ? parseWorkspace(uri).host : LOCAL_HOST);

/** 显示名：路径最后一段；根目录显示为 / 或盘符 */
export function displayName(uri: string): string {
  const { host, path } = parseWorkspace(uri);
  const segs = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const last = segs[segs.length - 1];
  if (!last) return host === LOCAL_HOST ? path : '/';
  return last;
}

/** 远程路径的上一级；已经是根目录时返回 null */
export function remoteParent(path: string): string | null {
  const p = normalizeRemotePath(path);
  if (p === '/' || /^[A-Z]:\/$/.test(p)) return null;
  const i = p.lastIndexOf('/');
  if (i <= 0) return '/';
  const parent = p.slice(0, i);
  return /^[A-Z]:$/.test(parent) ? `${parent}/` : parent;
}

/** 远程路径的面包屑：[{ label, path }]，从根到当前 */
export function remoteCrumbs(path: string): { label: string; path: string }[] {
  const p = normalizeRemotePath(path);
  const drive = /^([A-Z]:)\//.exec(p);
  const out: { label: string; path: string }[] = [];
  let cur: string;
  let rest: string;
  if (drive) {
    cur = `${drive[1]}/`;
    out.push({ label: drive[1], path: cur });
    rest = p.slice(3);
  } else {
    cur = '/';
    out.push({ label: '/', path: '/' });
    rest = p.slice(1);
  }
  for (const seg of rest.split('/').filter(Boolean)) {
    cur = cur.endsWith('/') ? `${cur}${seg}` : `${cur}/${seg}`;
    out.push({ label: seg, path: cur });
  }
  return out;
}
