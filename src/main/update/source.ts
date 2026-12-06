import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_RELEASE_DIR = (): string =>
  process.env.TRIUMVIR_RELEASE_DIR?.trim() || join(homedir(), 'TriumvirReleases');

export function resolveSourceBase(source: string): { kind: 'local'; dir: string } | { kind: 'http'; baseUrl: string } {
  const trimmed = source.trim();
  if (!trimmed) {
    return { kind: 'local', dir: resolve(DEFAULT_RELEASE_DIR()) };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: 'http', baseUrl: trimmed.replace(/\/+$/, '') };
  }
  if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return { kind: 'local', dir: resolve(trimmed) };
  }
  throw new Error('更新来源必须是 http(s):// 地址或本机绝对路径');
}

function assertSafeRelPath(relPath: string): string {
  const cleaned = relPath.replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\')) {
    throw new Error(`非法相对路径: ${relPath}`);
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`非法相对路径: ${relPath}`);
  }
  return cleaned;
}

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface FetchOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

/**
 * 统一从本机目录或 HTTP(S) 拉取 JSON 清单与 sha256 校验过的 blob 文件。
 */
export class UpdateSourceClient {
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;

  constructor(
    private readonly source: string,
    opts: FetchOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.retries = opts.retries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
  }

  describe(): { kind: 'local'; dir: string } | { kind: 'http'; baseUrl: string } {
    return resolveSourceBase(this.source);
  }

  async readJson<T>(relPath: string): Promise<T> {
    const safeRel = assertSafeRelPath(relPath);
    const target = this.describe();
    if (target.kind === 'local') {
      const full = resolve(target.dir, safeRel);
      const rel = relative(target.dir, full);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`路径越界: ${relPath}`);
      }
      if (!existsSync(full)) {
        throw new Error(`未找到更新清单（${safeRel}），该通道可能尚未发布版本`);
      }
      return JSON.parse(readFileSync(full, 'utf8')) as T;
    }

    const url = `${target.baseUrl}/${safeRel}`;
    return this.withRetry(async () => {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      });
      if (res.status === 404) {
        throw new HttpStatusError(404, `未找到更新清单（404）：${url}`);
      }
      if (!res.ok) {
        throw new HttpStatusError(res.status, `请求更新清单失败（HTTP ${res.status}）：${url}`);
      }
      return (await res.json()) as T;
    });
  }

  /**
   * 下载或复制文件到 destPath，流式计算 sha256 校验；不匹配时立刻删除临时文件并抛错。
   */
  async fetchVerifiedFile(
    relPath: string,
    destPath: string,
    expectedSha256: string,
    onBytes?: (bytes: number) => void,
  ): Promise<void> {
    const safeRel = assertSafeRelPath(relPath);
    const normalizedExpected = expectedSha256.toLowerCase();
    mkdirSync(dirname(destPath), { recursive: true });
    const partPath = `${destPath}.part.${process.pid}`;

    const target = this.describe();
    if (target.kind === 'local') {
      const full = resolve(target.dir, safeRel);
      const rel = relative(target.dir, full);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`路径越界: ${relPath}`);
      }
      if (!existsSync(full)) {
        throw new Error(`缺少更新文件: ${full}`);
      }
      await this.streamAndVerify(createReadStream(full), partPath, destPath, normalizedExpected, onBytes);
      return;
    }

    const url = `${target.baseUrl}/${safeRel}`;
    await this.withRetry(async () => {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(Math.max(this.timeoutMs, 30_000)),
      });
      if (res.status === 404) {
        throw new HttpStatusError(404, `更新文件不存在（404）：${url}`);
      }
      if (!res.ok || !res.body) {
        throw new HttpStatusError(res.status, `下载失败（HTTP ${res.status}）：${url}`);
      }
      const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
      await this.streamAndVerify(nodeStream, partPath, destPath, normalizedExpected, onBytes);
    });
  }

  private async streamAndVerify(
    input: NodeJS.ReadableStream,
    partPath: string,
    destPath: string,
    expectedSha256: string,
    onBytes?: (bytes: number) => void,
  ): Promise<void> {
    const hash = createHash('sha256');
    rmSync(partPath, { force: true });
    const out = createWriteStream(partPath);
    let reported = 0;

    input.on('data', (chunk: Buffer) => {
      hash.update(chunk);
      if (onBytes) {
        onBytes(chunk.length);
        reported += chunk.length;
      }
    });

    try {
      await pipeline(input, out);
      const actual = hash.digest('hex').toLowerCase();
      if (actual !== expectedSha256) {
        // 如果之前上报了字节进度，调用方在错误时会处理；这里确保不保留损坏文件
        throw new Error(`文件 SHA-256 校验失败（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…，已报告 ${reported}B）`);
      }
      renameSync(partPath, destPath);
    } catch (err) {
      rmSync(partPath, { force: true });
      throw err;
    }
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        // 4xx（如 404）和 sha256 校验失败不重试网络？Wait: 404 不重试；5xx、网络/超时、甚至损坏传输可重试
        if (err instanceof HttpStatusError && err.status >= 400 && err.status < 500) {
          throw err;
        }
        if (attempt < this.retries) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)));
          continue;
        }
      }
    }
    throw lastErr;
  }
}
