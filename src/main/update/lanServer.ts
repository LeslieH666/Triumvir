import { createReadStream, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { extname, isAbsolute, relative, resolve } from 'node:path';

export const DEFAULT_LAN_PORT = 47900;

const MIME_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.exe': 'application/octet-stream',
  '.dmg': 'application/octet-stream',
  '.blockmap': 'application/octet-stream',
};

function isPrivateLanIPv4(ip: string): boolean {
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

/** 获取本机局域网 IPv4 地址（优先私网地址如 192.168.x.x / 10.x.x.x） */
export function getLanIPv4(): string {
  const ifaces = networkInterfaces();
  const candidates: Array<{ ip: string; score: number }> = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue; // 跳过 link-local
      let score = 0;
      if (isPrivateLanIPv4(info.address)) score += 10;
      if (/^(en0|eth0|wlan0|wi-fi|ethernet)/i.test(name)) score += 5;
      candidates.push({ ip: info.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.ip ?? '127.0.0.1';
}

function parseSingleRange(header: string, total: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(total - 1, Number(rawEnd)) : total - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
    return null;
  }
  return { start, end };
}

/**
 * 局域网只读静态 HTTP 服务：
 * - 只允许 GET / HEAD
 * - 严格拒绝目录穿越（..、编码 %2e%2e、反斜杠、空字节、符号链接逃逸）
 * - 不列目录（请求目录返回 403）
 * - 支持 Range 字节范围请求（供 Windows blockmap 差分下载）
 */
export class LanReleaseServer {
  private server: Server | null = null;
  private boundPort: number | null = null;
  private rootReal = '';

  constructor(
    private rootDir: string,
    private readonly host: string = '0.0.0.0',
    private readonly port: number = DEFAULT_LAN_PORT,
  ) {}

  get listeningPort(): number | null {
    return this.boundPort;
  }

  get lanUrl(): string | undefined {
    if (this.boundPort === null) return undefined;
    const host = this.host === '127.0.0.1' ? '127.0.0.1' : getLanIPv4();
    return `http://${host}:${this.boundPort}`;
  }

  setRootDir(nextDir: string): void {
    this.rootDir = nextDir;
    mkdirSync(nextDir, { recursive: true });
    this.rootReal = realpathSync(nextDir);
  }

  async start(): Promise<string> {
    mkdirSync(this.rootDir, { recursive: true });
    this.rootReal = realpathSync(this.rootDir);

    if (this.server) {
      return this.lanUrl!;
    }

    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });

    await new Promise<void>((resolveStart, rejectStart) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        rejectStart(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
        this.server = server;
        resolveStart();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });

    return this.lanUrl!;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolveStop) => {
      srv.close(() => resolveStop());
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    const rawUrl = req.url ?? '/';
    const rawPathname = rawUrl.split('?')[0] ?? '/';
    // 在 WHATWG URL 归一化之前检查原始路径与解码后路径，避免 %2e%2e 等被预先折叠成 404
    if (
      rawUrl.includes('\\') ||
      rawUrl.includes('\0') ||
      rawPathname.split('/').some((s) => s === '.' || s === '..')
    ) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPathname);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const segments = decodedPath.split('/').filter((s) => s.length > 0);
    if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
      // 根目录不列目录，包含 . / .. 一律拒绝
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const candidate = resolve(this.rootReal, ...segments);
    const rel = relative(this.rootReal, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (!existsSync(candidate)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    let realFile: string;
    try {
      // 检查真实路径，阻断指向发布目录外的符号链接
      realFile = realpathSync(candidate);
      const realRel = relative(this.rootReal, realFile);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const lst = lstatSync(candidate);
      if (lst.isDirectory()) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Directory listing is disabled');
        return;
      }
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const st = statSync(realFile);
    if (st.isDirectory()) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Directory listing is disabled');
      return;
    }
    if (!st.isFile()) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const ext = extname(realFile).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const isBlob = segments.includes('mac-blobs');
    const cacheControl = isBlob ? 'public, max-age=31536000, immutable' : 'no-store';

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const range = parseSingleRange(rangeHeader, st.size);
      if (!range) {
        res.writeHead(416, {
          'content-range': `bytes */${st.size}`,
          'accept-ranges': 'bytes',
        });
        res.end();
        return;
      }
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        'content-type': contentType,
        'content-length': length,
        'content-range': `bytes ${range.start}-${range.end}/${st.size}`,
        'accept-ranges': 'bytes',
        'cache-control': cacheControl,
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(realFile, { start: range.start, end: range.end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      'content-type': contentType,
      'content-length': st.size,
      'accept-ranges': 'bytes',
      'cache-control': cacheControl,
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(realFile).pipe(res);
  }
}
