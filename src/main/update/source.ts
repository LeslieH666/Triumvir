import { createHash, randomUUID, type Hash } from 'node:crypto';
import { once } from 'node:events';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UpdateChannel } from '@shared/types';
import type { MacBlobLocation } from './manifest';
import { compareSemver, parseSemver } from './semver';

export const DEFAULT_GITHUB_REPO = 'LeslieH666/Triumvir';
export const DEFAULT_GITHUB_SOURCE = `github:${DEFAULT_GITHUB_REPO}`;
export const SOURCE_ERROR = '更新来源必须是 github:owner/repo、http(s):// 地址或本机绝对路径';
export const GITHUB_RATE_LIMIT_ERROR = 'GitHub 接口访问受限，请稍后再试';

const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_GITHUB_WEB_BASE = 'https://github.com';
const GITHUB_USER_AGENT = 'Triumvir-Updater';
const GITHUB_REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_URL_RE = /^https:\/\/github\.com\//i;
const PACK_MERGE_GAP_BYTES = 1024 * 1024; // 相邻区间间隔 < 1MB 时合并为单次 Range 请求
const DEFAULT_IDLE_TIMEOUT_MS = 60_000; // 大文件流式下载空闲超时（60 秒无数据才超时）
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_NETWORK_CHANGED',
]);

export const DEFAULT_RELEASE_DIR = (): string =>
  process.env.TRIUMVIR_RELEASE_DIR?.trim() || join(homedir(), 'TriumvirReleases');

export type ResolvedSource =
  | { kind: 'github'; owner: string; repo: string; normalized: string }
  | { kind: 'local'; dir: string }
  | { kind: 'http'; baseUrl: string };

export function resolveSourceBase(source: string): ResolvedSource {
  const trimmed = source.trim();
  if (!trimmed) {
    const [owner, repo] = DEFAULT_GITHUB_REPO.split('/');
    return { kind: 'github', owner, repo, normalized: DEFAULT_GITHUB_SOURCE };
  }
  if (/^github:/i.test(trimmed)) {
    const rest = trimmed.slice('github:'.length).trim();
    if (!GITHUB_REPO_RE.test(rest)) {
      throw new Error(SOURCE_ERROR);
    }
    const [owner, repo] = rest.split('/');
    return { kind: 'github', owner, repo, normalized: `github:${owner}/${repo}` };
  }
  if (GITHUB_URL_RE.test(trimmed)) {
    const rest = trimmed.replace(GITHUB_URL_RE, '').replace(/\/+$/, '').replace(/\.git$/i, '');
    if (!GITHUB_REPO_RE.test(rest)) {
      throw new Error(SOURCE_ERROR);
    }
    const [owner, repo] = rest.split('/');
    return { kind: 'github', owner, repo, normalized: `github:${owner}/${repo}` };
  }
  if (/^https?:\/\/[^\s/]+/i.test(trimmed)) {
    return { kind: 'http', baseUrl: trimmed.replace(/\/+$/, '') };
  }
  if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return { kind: 'local', dir: resolve(trimmed) };
  }
  throw new Error(SOURCE_ERROR);
}

/** 格式化当前生效更新源的用户可读标签 */
export function formatSourceLabel(source: string): string {
  try {
    const resolved = resolveSourceBase(source);
    if (resolved.kind === 'github') return `GitHub · ${resolved.owner}/${resolved.repo}`;
    if (resolved.kind === 'http') return `局域网 ${resolved.baseUrl}`;
    return `本机 ${resolved.dir}`;
  } catch {
    return source.trim() || `GitHub · ${DEFAULT_GITHUB_REPO}`;
  }
}

function extractErrorCodes(err: unknown): string[] {
  const codes: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    const rec = cur as { code?: unknown; cause?: unknown };
    if (typeof rec.code === 'string' && rec.code) codes.push(rec.code);
    cur = rec.cause;
  }
  return codes;
}

class IdleTimeoutError extends Error {
  constructor() {
    super('stream idle timeout');
    this.name = 'IdleTimeoutError';
  }
}

export class UpdateCancelledError extends Error {
  constructor(message = '更新任务已取消') {
    super(message);
    this.name = 'UpdateCancelledError';
  }
}

export function isUpdateCancelledError(err: unknown): boolean {
  return err instanceof UpdateCancelledError || (err instanceof Error && err.name === 'UpdateCancelledError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new UpdateCancelledError();
  }
}

/**
 * 将底层 fetch / Node 网络异常或 electron-updater 英文错误映射为中文提示，
 * 并在日志中保留原始错误信息用于排障。
 */
export function mapNetworkErrorMessage(err: unknown, isGithub: boolean, context?: string): string {
  if (err instanceof HttpStatusError || isUpdateCancelledError(err)) {
    return err instanceof Error ? err.message : String(err);
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  const codes = extractErrorCodes(err);

  const isTimeout =
    err instanceof IdleTimeoutError ||
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    codes.includes('ETIMEDOUT') ||
    codes.includes('ERR_TIMED_OUT') ||
    codes.includes('UND_ERR_CONNECT_TIMEOUT') ||
    codes.includes('UND_ERR_HEADERS_TIMEOUT') ||
    codes.includes('UND_ERR_BODY_TIMEOUT') ||
    /\b(ETIMEDOUT|ERR_TIMED_OUT|timed out|timeout)\b/i.test(rawMsg);

  if (isTimeout) {
    console.warn(`[update] ${context ?? 'network timeout'}:`, err);
    return isGithub ? '连接 GitHub 超时，请检查网络后重试' : '连接更新服务器超时，请检查网络后重试';
  }

  const isNetFailure =
    codes.some((c) => NETWORK_ERROR_CODES.has(c)) ||
    /\b(fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_NETWORK_CHANGED|socket hang up)\b/i.test(
      rawMsg,
    );

  if (isNetFailure) {
    console.warn(`[update] ${context ?? 'network error'}:`, err);
    return isGithub ? '无法连接 GitHub，请检查网络后重试' : '无法连接更新服务器，请检查网络后重试';
  }

  // 兼容 electron-updater 返回的 HttpError: 403 / 429 / 404 等英文错误
  if (isGithub && /\bHttpError:\s*(403|429)\b/i.test(rawMsg)) {
    console.warn(`[update] ${context ?? 'github rate limit'}:`, err);
    return GITHUB_RATE_LIMIT_ERROR;
  }
  const httpMatch = /\bHttpError:\s*(\d{3})\b/i.exec(rawMsg);
  if (httpMatch) {
    console.warn(`[update] ${context ?? 'http error'}:`, err);
    const code = Number(httpMatch[1]);
    if (code === 404) {
      return isGithub ? '在 GitHub 上找不到更新文件（HTTP 404）' : '在更新服务器上找不到更新文件（HTTP 404）';
    }
    return isGithub ? `无法从 GitHub 获取更新（HTTP ${code}）` : `无法从更新服务器获取更新（HTTP ${code}）`;
  }

  return rawMsg;
}

function wrapNetworkError(err: unknown, isGithub: boolean, context: string): Error {
  if (err instanceof HttpStatusError || isUpdateCancelledError(err)) {
    return err instanceof Error ? err : new UpdateCancelledError();
  }
  const mapped = mapNetworkErrorMessage(err, isGithub, context);
  if (err instanceof Error && mapped === err.message) {
    return err;
  }
  return new Error(mapped, { cause: err });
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

function splitChannelRelPath(safeRel: string): { channel: UpdateChannel; assetName: string } {
  const slashIdx = safeRel.indexOf('/');
  if (slashIdx <= 0) {
    throw new Error(`GitHub 更新源相对路径缺少通道前缀: ${safeRel}`);
  }
  const channel = safeRel.slice(0, slashIdx);
  const assetName = safeRel.slice(slashIdx + 1);
  if (channel !== 'stable' && channel !== 'beta') {
    throw new Error(`未知更新通道前缀: ${channel}`);
  }
  if (!assetName || assetName.includes('/')) {
    throw new Error(`GitHub Release 附件名不能包含子目录: ${assetName}`);
  }
  return { channel, assetName };
}

function assertSafeTag(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0') || trimmed === '.' || trimmed === '..') {
    throw new Error(`非法 GitHub tag: ${tag}`);
  }
  return trimmed;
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
  /** 连接与小请求超时（毫秒，默认 15000） */
  timeoutMs?: number;
  /** 大文件/pack 流式下载空闲超时（毫秒，默认 60000；只要有数据流动就重置） */
  idleTimeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  /** 可选覆盖 GitHub API 基地址（默认 https://api.github.com，供测试用） */
  githubApiBaseUrl?: string;
  /** 可选覆盖 GitHub 下载基地址（默认 https://github.com，供测试用） */
  githubWebBaseUrl?: string;
  /** 可选 GitHub Token（默认读取 process.env.GITHUB_TOKEN） */
  githubToken?: string;
}

export interface GithubReleaseAsset {
  name?: string;
  size?: number;
}

export interface GithubReleaseItem {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GithubReleaseAsset[];
}

export interface PackBlobRequest {
  sha256: string;
  size: number;
  destPath: string;
  location: MacBlobLocation;
}

export interface MergedPackRange {
  start: number;
  end: number;
  items: PackBlobRequest[];
}

/**
 * 将同一 (tag, asset) 内的 blob 请求按偏移排序，并把相邻间隔 < maxGapBytes 的区间合并为单次 Range。
 */
export function mergePackRanges(
  items: PackBlobRequest[],
  maxGapBytes: number = PACK_MERGE_GAP_BYTES,
): MergedPackRange[] {
  const sorted = [...items].sort((a, b) => {
    if (a.location.offset !== b.location.offset) return a.location.offset - b.location.offset;
    return a.location.size - b.location.size;
  });
  const ranges: MergedPackRange[] = [];
  for (const item of sorted) {
    const start = item.location.offset;
    const end = item.location.offset + item.location.size - 1;
    const prev = ranges[ranges.length - 1];
    if (prev && start - (prev.end + 1) < maxGapBytes) {
      prev.end = Math.max(prev.end, end);
      prev.items.push(item);
    } else {
      ranges.push({ start, end, items: [item] });
    }
  }
  return ranges;
}

function releaseHasRequiredAsset(release: GithubReleaseItem, requiredAsset?: string): boolean {
  if (!requiredAsset) return true;
  // 真实 GitHub API 始终返回 assets 数组（即使为空 []）；若测试桩省略了 assets 字段则按兼容放行
  if (!Array.isArray(release.assets)) return true;
  return release.assets.some((a) => a?.name === requiredAsset);
}

/**
 * 从 GitHub Releases 列表中为指定通道选择 semver 最大的非 draft Release，
 * 当提供 requiredAsset 时仅考虑包含该平台附件的 Release（缺附件时自动回退到下一个满足条件的版本）。
 */
export function selectReleaseTag(
  releases: GithubReleaseItem[],
  channel: UpdateChannel,
  requiredAsset?: string,
): string | null {
  const valid = releases.filter((r): r is GithubReleaseItem & { tag_name: string } => {
    if (!r || r.draft) return false;
    if (channel === 'stable' && r.prerelease) return false;
    if (typeof r.tag_name !== 'string' || !r.tag_name.trim()) return false;
    return releaseHasRequiredAsset(r, requiredAsset);
  });
  if (valid.length === 0) return null;

  const semverReleases = valid.filter((r) => parseSemver(r.tag_name) !== null);
  const candidates = semverReleases.length > 0 ? semverReleases : valid;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (compareSemver(candidates[i].tag_name, best.tag_name) > 0) {
      best = candidates[i];
    }
  }
  return best.tag_name.trim();
}

/**
 * 从 GitHub Releases 列表中为 beta 通道选择 semver 最大的非 draft Release（含 prerelease 和正式版）。
 */
export function selectBetaReleaseTag(releases: GithubReleaseItem[], requiredAsset?: string): string | null {
  return selectReleaseTag(releases, 'beta', requiredAsset);
}

function parseContentRange(header: string | null): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(?:\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
  return { start, end };
}

interface ActiveBlobWriter {
  req: PackBlobRequest;
  start: number;
  end: number;
  partPath: string;
  stream: WriteStream;
  hash: Hash;
  written: number;
  closed: boolean;
  error: Error | null;
}

async function closeWriteStream(w: ActiveBlobWriter): Promise<void> {
  if (w.closed) return;
  w.closed = true;
  if (w.error) {
    throw w.error;
  }
  await new Promise<void>((resolveEnd, rejectEnd) => {
    const onErr = (err: Error): void => {
      w.stream.off('finish', onFinish);
      rejectEnd(err);
    };
    const onFinish = (): void => {
      w.stream.off('error', onErr);
      resolveEnd();
    };
    w.stream.once('error', onErr);
    w.stream.once('finish', onFinish);
    w.stream.end();
  });
}

async function destroyStreamAndWaitClose(stream: WriteStream): Promise<void> {
  if (stream.closed || stream.destroyed) {
    if (stream.closed) return;
  }
  await new Promise<void>((resolveClose) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('close', done);
      stream.off('error', done);
      resolveClose();
    };
    const timer = setTimeout(done, 1_000);
    timer.unref?.();
    stream.once('close', done);
    stream.once('error', done);
    try {
      stream.destroy();
    } catch {
      done();
    }
  });
}

async function abortWriters(writers: ActiveBlobWriter[]): Promise<void> {
  await Promise.all(
    writers.map(async (w) => {
      if (!w.closed) {
        w.closed = true;
        await destroyStreamAndWaitClose(w.stream);
      }
      try {
        rmSync(w.partPath, { force: true });
      } catch {
        // 清理异常不能覆盖原始错误
      }
    }),
  );
}

/**
 * 统一从 GitHub Releases、本机目录或 HTTP(S) 拉取 JSON 清单与 sha256 校验过的 blob 文件。
 */
export class UpdateSourceClient {
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly githubApiBaseUrl: string;
  private readonly githubWebBaseUrl: string;
  private readonly githubToken?: string;
  private readonly githubTagCache = new Map<string, string>();

  constructor(
    private readonly source: string,
    opts: FetchOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.retries = opts.retries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.githubApiBaseUrl = (opts.githubApiBaseUrl ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '');
    this.githubWebBaseUrl = (opts.githubWebBaseUrl ?? DEFAULT_GITHUB_WEB_BASE).replace(/\/+$/, '');
    this.githubToken = opts.githubToken;
  }

  describe(): ResolvedSource {
    return resolveSourceBase(this.source);
  }

  private githubApiHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': GITHUB_USER_AGENT,
    };
    const token = (this.githubToken ?? process.env.GITHUB_TOKEN)?.trim();
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    return headers;
  }

  private githubDownloadHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'user-agent': GITHUB_USER_AGENT,
      ...extra,
    };
  }

  private checkGithubRateLimit(status: number): void {
    if (status === 403 || status === 429) {
      throw new HttpStatusError(status, GITHUB_RATE_LIMIT_ERROR);
    }
  }

  private async fetchGithubReleaseList(owner: string, repo: string): Promise<GithubReleaseItem[]> {
    const url = `${this.githubApiBaseUrl}/repos/${owner}/${repo}/releases?per_page=30`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: this.githubApiHeaders(),
    });
    this.checkGithubRateLimit(res.status);
    if (res.status === 404) {
      throw new HttpStatusError(404, '找不到 GitHub 仓库的发布记录，请检查更新来源');
    }
    if (!res.ok) {
      throw new HttpStatusError(res.status, `无法从 GitHub 获取更新列表（HTTP ${res.status}）`);
    }
    const list = (await res.json()) as unknown;
    if (!Array.isArray(list)) {
      throw new Error('GitHub 返回的更新列表格式有误');
    }
    return list as GithubReleaseItem[];
  }

  /**
   * 为 GitHub 源解析指定通道对应的 Release tag，并在当前客户端生命周期内缓存。
   * - stable：先查 /releases/latest；若缺少本平台必需附件或 404，回退到 /releases?per_page=30 中非 prerelease 且包含该附件的最大版本
   * - beta：查 /releases?per_page=30，在非 draft（含 prerelease 和正式版）中取满足附件要求的 semver 最大者
   */
  async resolveGithubTag(channel: UpdateChannel, requiredAsset?: string): Promise<string> {
    const cacheKey = `${channel}\0${requiredAsset ?? ''}`;
    const cached = this.githubTagCache.get(cacheKey);
    if (cached) return cached;

    const target = this.describe();
    if (target.kind !== 'github') {
      throw new Error('当前更新源不是 GitHub 仓库');
    }

    const tag = await this.withRetry(async () => {
      try {
        if (channel === 'stable') {
          const url = `${this.githubApiBaseUrl}/repos/${target.owner}/${target.repo}/releases/latest`;
          const res = await fetch(url, {
            signal: AbortSignal.timeout(this.timeoutMs),
            headers: this.githubApiHeaders(),
          });
          this.checkGithubRateLimit(res.status);
          if (res.status === 404) {
            throw new HttpStatusError(404, 'GitHub 上还没有可用的正式版更新');
          }
          if (!res.ok) {
            throw new HttpStatusError(res.status, `无法从 GitHub 获取正式版更新（HTTP ${res.status}）`);
          }
          const data = (await res.json()) as GithubReleaseItem;
          if (!data || data.draft || typeof data.tag_name !== 'string' || !data.tag_name.trim()) {
            throw new HttpStatusError(404, 'GitHub 上的正式版缺少版本标签');
          }
          if (releaseHasRequiredAsset(data, requiredAsset)) {
            return assertSafeTag(data.tag_name);
          }
          // /releases/latest 缺少当前平台必需附件时，回退到 /releases?per_page=30 中满足条件的最新正式版
          const list = await this.fetchGithubReleaseList(target.owner, target.repo);
          const fallback = selectReleaseTag(list, 'stable', requiredAsset);
          if (!fallback) {
            throw new HttpStatusError(404, 'GitHub 上还没有可用的正式版更新');
          }
          return assertSafeTag(fallback);
        }

        const list = await this.fetchGithubReleaseList(target.owner, target.repo);
        const selected = selectReleaseTag(list, 'beta', requiredAsset);
        if (!selected) {
          throw new HttpStatusError(404, 'GitHub 上还没有可用的更新');
        }
        return assertSafeTag(selected);
      } catch (err) {
        throw wrapNetworkError(err, true, `resolveGithubTag(${channel})`);
      }
    });

    this.githubTagCache.set(cacheKey, tag);
    return tag;
  }

  /** 返回指定 tag 对应的 releases/download/<tag> 基地址 */
  githubReleaseDownloadBaseForTag(tag: string): string {
    const target = this.describe();
    if (target.kind !== 'github') {
      throw new Error('当前更新源不是 GitHub 仓库');
    }
    return `${this.githubWebBaseUrl}/${target.owner}/${target.repo}/releases/download/${encodeURIComponent(assertSafeTag(tag))}`;
  }

  /** 返回 GitHub 源当前通道对应的 releases/download/<tag> 基地址（供 Windows generic feedUrl 使用） */
  async resolveGithubReleaseDownloadBase(channel: UpdateChannel, requiredAsset?: string): Promise<string> {
    const target = this.describe();
    if (target.kind !== 'github') {
      throw new Error('当前更新源不是 GitHub 仓库');
    }
    const tag = await this.resolveGithubTag(channel, requiredAsset);
    return `${this.githubWebBaseUrl}/${target.owner}/${target.repo}/releases/download/${encodeURIComponent(tag)}`;
  }

  private githubAssetUrlForTag(owner: string, repo: string, tag: string, assetName: string): string {
    const safeTag = assertSafeTag(tag);
    const safeAsset = assertSafeRelPath(assetName);
    if (safeAsset.includes('/')) {
      throw new Error(`GitHub Release 附件名不能包含子目录: ${assetName}`);
    }
    return `${this.githubWebBaseUrl}/${owner}/${repo}/releases/download/${encodeURIComponent(safeTag)}/${encodeURIComponent(safeAsset)}`;
  }

  private async resolveGithubRelUrl(safeRel: string, owner: string, repo: string): Promise<string> {
    const { channel, assetName } = splitChannelRelPath(safeRel);
    const tag = await this.resolveGithubTag(channel, assetName);
    return this.githubAssetUrlForTag(owner, repo, tag, assetName);
  }

  /** 直接从指定 GitHub tag 读取 JSON 附件（保证与已选中的 tag 一致） */
  async readJsonForGithubTag<T>(tag: string, assetName: string): Promise<T> {
    const target = this.describe();
    if (target.kind !== 'github') {
      throw new Error('当前更新源不是 GitHub 仓库');
    }
    const url = this.githubAssetUrlForTag(target.owner, target.repo, tag, assetName);
    const headers = this.githubDownloadHeaders({ accept: 'application/json', 'cache-control': 'no-cache' });
    return this.withRetry(async () => {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(this.timeoutMs),
          headers,
        });
        this.checkGithubRateLimit(res.status);
        if (res.status === 404) {
          throw new HttpStatusError(404, `未找到更新清单（404）：${url}`);
        }
        if (!res.ok) {
          throw new HttpStatusError(res.status, `请求更新清单失败（HTTP ${res.status}）：${url}`);
        }
        return (await res.json()) as T;
      } catch (err) {
        throw wrapNetworkError(err, true, `readJsonForGithubTag(${tag}/${assetName})`);
      }
    });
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

    const isGithub = target.kind === 'github';
    const url = isGithub
      ? await this.resolveGithubRelUrl(safeRel, target.owner, target.repo)
      : `${target.baseUrl}/${safeRel}`;
    const headers = isGithub
      ? this.githubDownloadHeaders({ accept: 'application/json', 'cache-control': 'no-cache' })
      : { accept: 'application/json', 'cache-control': 'no-cache' };

    return this.withRetry(async () => {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(this.timeoutMs),
          headers,
        });
        if (isGithub) this.checkGithubRateLimit(res.status);
        if (res.status === 404) {
          throw new HttpStatusError(404, `未找到更新清单（404）：${url}`);
        }
        if (!res.ok) {
          throw new HttpStatusError(res.status, `请求更新清单失败（HTTP ${res.status}）：${url}`);
        }
        return (await res.json()) as T;
      } catch (err) {
        throw wrapNetworkError(err, isGithub, `readJson(${safeRel})`);
      }
    });
  }

  /**
   * 发起支持分离连接超时与流式空闲超时的 HTTP 请求：
   * - 连接阶段使用 timeoutMs（等待响应头）
   * - 响应体读取阶段每收到数据就调用 touch() 重置 idleTimeoutMs，持续有流量不会超时
   */
  private async fetchWithIdleTimeout(
    url: string,
    headers: Record<string, string> | undefined,
    externalSignal?: AbortSignal,
  ): Promise<{ res: Response; touch: () => void; clear: () => void; isTimedOut: () => boolean }> {
    throwIfAborted(externalSignal);
    const controller = new AbortController();
    let timedOut = false;
    let cancelledByExternal = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onExternalAbort = (): void => {
      cancelledByExternal = true;
      controller.abort(new UpdateCancelledError());
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    if (externalSignal?.aborted) {
      onExternalAbort();
      externalSignal.removeEventListener('abort', onExternalAbort);
      throw new UpdateCancelledError();
    }

    const arm = (ms: number): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new IdleTimeoutError());
      }, ms);
      timer.unref?.();
    };

    const clear = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      externalSignal?.removeEventListener('abort', onExternalAbort);
    };

    arm(this.timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers,
      });
      // 响应头已到达，切换为流空闲超时
      arm(this.idleTimeoutMs);
      return {
        res,
        touch: () => arm(this.idleTimeoutMs),
        clear,
        isTimedOut: () => timedOut,
      };
    } catch (err) {
      clear();
      if (cancelledByExternal || externalSignal?.aborted) {
        throw new UpdateCancelledError();
      }
      if (timedOut) {
        throw new IdleTimeoutError();
      }
      throw err;
    }
  }

  /**
   * 下载或复制文件到 destPath，流式计算 sha256 校验；不匹配时立刻删除临时文件并抛错。
   */
  async fetchVerifiedFile(
    relPath: string,
    destPath: string,
    expectedSha256: string,
    onBytes?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const safeRel = assertSafeRelPath(relPath);
    const normalizedExpected = expectedSha256.toLowerCase();
    mkdirSync(dirname(destPath), { recursive: true });
    const partPath = `${destPath}.part.${process.pid}.${randomUUID().slice(0, 8)}`;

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
      await this.streamAndVerify(createReadStream(full), partPath, destPath, normalizedExpected, onBytes, signal);
      return;
    }

    const isGithub = target.kind === 'github';
    const url = isGithub
      ? await this.resolveGithubRelUrl(safeRel, target.owner, target.repo)
      : `${target.baseUrl}/${safeRel}`;
    throwIfAborted(signal);
    const headers = isGithub ? this.githubDownloadHeaders() : undefined;
    let maxReported = 0;

    await this.withRetry(async () => {
      throwIfAborted(signal);
      let attemptBytes = 0;
      let handle: { res: Response; touch: () => void; clear: () => void; isTimedOut: () => boolean } | null = null;
      try {
        handle = await this.fetchWithIdleTimeout(url, headers, signal);
        const { res, touch } = handle;
        if (isGithub) this.checkGithubRateLimit(res.status);
        if (res.status === 404) {
          throw new HttpStatusError(404, `更新文件不存在（404）：${url}`);
        }
        if (!res.ok || !res.body) {
          throw new HttpStatusError(res.status, `下载失败（HTTP ${res.status}）：${url}`);
        }
        const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
        await this.streamAndVerify(
          nodeStream,
          partPath,
          destPath,
          normalizedExpected,
          (delta) => {
            touch();
            attemptBytes += delta;
            if (attemptBytes > maxReported) {
              const inc = attemptBytes - maxReported;
              maxReported = attemptBytes;
              onBytes?.(inc);
            }
          },
          signal,
        );
      } catch (err) {
        if (signal?.aborted || isUpdateCancelledError(err)) {
          throw new UpdateCancelledError();
        }
        if (handle?.isTimedOut()) {
          throw wrapNetworkError(new IdleTimeoutError(), isGithub, `fetchVerifiedFile(${safeRel})`);
        }
        throw wrapNetworkError(err, isGithub, `fetchVerifiedFile(${safeRel})`);
      } finally {
        handle?.clear();
      }
    }, signal);
  }

  /**
   * GitHub 源专用：按 blobLocations 分组到 (tag, asset)，把相邻间隔 < 1MB 的区间合并发 Range 请求；
   * 收到 206 按偏移流式切片（严格校验 Content-Range），收到 200 则流式读取整个 asset 再切；
   * 每个 blob 独立 sha256 校验，失败等待写入流关闭后再删除临时文件；重试不重复累加进度字节。
   */
  async fetchVerifiedBlobsFromPacks(
    requests: PackBlobRequest[],
    onBytes?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (requests.length === 0) return;
    throwIfAborted(signal);

    const target = this.describe();
    if (target.kind !== 'github') {
      throw new Error('pack 范围下载仅用于 GitHub 更新源');
    }

    const nonEmpty: PackBlobRequest[] = [];
    for (const req of requests) {
      throwIfAborted(signal);
      const expected = req.sha256.toLowerCase();
      if (
        !Number.isSafeInteger(req.location.offset) ||
        req.location.offset < 0 ||
        !Number.isSafeInteger(req.location.size) ||
        req.location.size < 0 ||
        !Number.isSafeInteger(req.location.offset + req.location.size)
      ) {
        throw new Error(`更新清单中的文件位置无效（${req.sha256.slice(0, 12)}…）`);
      }
      if (req.location.size !== req.size) {
        throw new Error(`更新清单中的文件大小不一致（${req.sha256.slice(0, 12)}…）`);
      }
      if (req.size === 0) {
        if (expected !== EMPTY_SHA256) {
          throw new Error(`文件 SHA-256 校验失败（空文件期望 ${expected.slice(0, 12)}…）`);
        }
        mkdirSync(dirname(req.destPath), { recursive: true });
        const partPath = `${req.destPath}.part.${process.pid}.${randomUUID().slice(0, 8)}`;
        rmSync(partPath, { force: true });
        try {
          writeFileSync(partPath, Buffer.alloc(0));
          renameSync(partPath, req.destPath);
        } catch (err) {
          rmSync(partPath, { force: true });
          throw err;
        }
      } else {
        nonEmpty.push(req);
      }
    }

    // 按 (tag, asset) 分组
    const groups = new Map<string, { tag: string; asset: string; items: PackBlobRequest[] }>();
    for (const req of nonEmpty) {
      const key = `${req.location.tag}\0${req.location.asset}`;
      let group = groups.get(key);
      if (!group) {
        group = { tag: req.location.tag, asset: req.location.asset, items: [] };
        groups.set(key, group);
      }
      group.items.push(req);
    }

    // 记录每个 sha 已向调用方上报的最大字节数，避免重试时重复累加进度
    const reportedBySha = new Map<string, number>();

    for (const group of groups.values()) {
      throwIfAborted(signal);
      const url = this.githubAssetUrlForTag(target.owner, target.repo, group.tag, group.asset);
      const ranges = mergePackRanges(group.items);
      const completed = new Set<string>();

      for (let i = 0; i < ranges.length; i++) {
        throwIfAborted(signal);
        const range = ranges[i];
        const remainingInRange = range.items.filter((it) => !completed.has(it.sha256));
        if (remainingInRange.length === 0) continue;

        let consumedWholeAsset = false;
        await this.withRetry(async () => {
          throwIfAborted(signal);
          const pendingForRange = range.items.filter((it) => !completed.has(it.sha256));
          if (pendingForRange.length === 0) return;

          const start = Math.min(...pendingForRange.map((it) => it.location.offset));
          const end = Math.max(...pendingForRange.map((it) => it.location.offset + it.location.size - 1));

          let handle: { res: Response; touch: () => void; clear: () => void; isTimedOut: () => boolean } | null = null;
          try {
            handle = await this.fetchWithIdleTimeout(
              url,
              this.githubDownloadHeaders({ range: `bytes=${start}-${end}` }),
              signal,
            );
            const { res, touch } = handle;
            this.checkGithubRateLimit(res.status);
            if (res.status === 404) {
              throw new HttpStatusError(404, `在 GitHub 上找不到更新文件（${group.tag} / ${group.asset}）`);
            }
            if ((res.status !== 206 && res.status !== 200) || !res.body) {
              throw new HttpStatusError(res.status, `无法从 GitHub 下载更新文件（HTTP ${res.status}）`);
            }

            const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
            if (res.status === 206) {
              const contentRange = parseContentRange(res.headers.get('content-range'));
              if (!contentRange || contentRange.start !== start || contentRange.end !== end) {
                nodeStream.destroy();
                throw new Error('GitHub 返回的文件范围有误，无法下载更新');
              }
              await this.extractBlobsFromStream(
                nodeStream,
                contentRange.start,
                pendingForRange,
                completed,
                reportedBySha,
                touch,
                onBytes,
                signal,
              );
            } else {
              // 200 兜底：服务端忽略 Range，流式读取整个 asset 并一次性切出本组剩余所有 blob
              const allPendingInGroup = group.items
                .filter((it) => !completed.has(it.sha256))
                .sort((a, b) => a.location.offset - b.location.offset);
              await this.extractBlobsFromStream(
                nodeStream,
                0,
                allPendingInGroup,
                completed,
                reportedBySha,
                touch,
                onBytes,
                signal,
              );
              consumedWholeAsset = true;
            }
          } catch (err) {
            if (signal?.aborted || isUpdateCancelledError(err)) {
              throw new UpdateCancelledError();
            }
            if (handle?.isTimedOut()) {
              throw wrapNetworkError(new IdleTimeoutError(), true, `pack(${group.tag}/${group.asset})`);
            }
            throw wrapNetworkError(err, true, `pack(${group.tag}/${group.asset})`);
          } finally {
            handle?.clear();
          }
        }, signal);

        if (consumedWholeAsset) {
          break;
        }
      }
    }
  }

  private async extractBlobsFromStream(
    input: NodeJS.ReadableStream,
    streamStart: number,
    items: PackBlobRequest[],
    completed: Set<string>,
    reportedBySha: Map<string, number>,
    onDataActivity: () => void,
    onBytes?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const sorted = [...items].sort((a, b) => a.location.offset - b.location.offset);
    let nextIdx = 0;
    let pos = streamStart;
    const active: ActiveBlobWriter[] = [];

    try {
      for await (const rawChunk of input) {
        throwIfAborted(signal);
        onDataActivity();
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : typeof rawChunk === 'string'
            ? Buffer.from(rawChunk)
            : Buffer.from(rawChunk as Uint8Array);
        if (chunk.length === 0) continue;

        const chunkStart = pos;
        const chunkEnd = pos + chunk.length;

        // 为落入当前分片范围内的 blob 打开临时文件写入流
        while (nextIdx < sorted.length && sorted[nextIdx].location.offset < chunkEnd) {
          const req = sorted[nextIdx++];
          if (req.location.offset < streamStart) {
            throw new Error('GitHub 返回的内容缺少所需的更新文件');
          }
          mkdirSync(dirname(req.destPath), { recursive: true });
          const partPath = `${req.destPath}.part.${process.pid}.${randomUUID().slice(0, 8)}.${nextIdx}`;
          rmSync(partPath, { force: true });
          const stream = createWriteStream(partPath);
          const writer: ActiveBlobWriter = {
            req,
            start: req.location.offset,
            end: req.location.offset + req.location.size,
            partPath,
            stream,
            hash: createHash('sha256'),
            written: 0,
            closed: false,
            error: null,
          };
          stream.on('error', (err) => {
            writer.error = err;
          });
          active.push(writer);
        }

        // 将当前分片按偏移切给所有活跃 blob，逐个计算 sha256 并校验
        for (let i = active.length - 1; i >= 0; i--) {
          const w = active[i];
          const ovStart = Math.max(chunkStart, w.start);
          const ovEnd = Math.min(chunkEnd, w.end);
          if (ovEnd <= ovStart) continue;

          if (w.error) throw w.error;
          const slice = chunk.subarray(ovStart - chunkStart, ovEnd - chunkStart);
          w.hash.update(slice);
          if (!w.stream.write(slice)) {
            await once(w.stream, 'drain');
          }
          w.written += slice.length;
          const prevMax = reportedBySha.get(w.req.sha256) ?? 0;
          if (w.written > prevMax) {
            reportedBySha.set(w.req.sha256, w.written);
            onBytes?.(w.written - prevMax);
          }

          if (w.written === w.req.size) {
            await closeWriteStream(w);
            const actual = w.hash.digest('hex').toLowerCase();
            const expected = w.req.sha256.toLowerCase();
            if (actual !== expected) {
              try {
                rmSync(w.partPath, { force: true });
              } catch {
                // 忽略清理异常
              }
              throw new Error(
                `文件 SHA-256 校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`,
              );
            }
            renameSync(w.partPath, w.req.destPath);
            completed.add(w.req.sha256);
            active.splice(i, 1);
          }
        }

        pos = chunkEnd;

        // 所有需要的 blob 均已提取并校验完成，提前结束（200 整包兜底时无需读完剩余尾部）
        if (nextIdx >= sorted.length && active.length === 0) {
          if ('destroy' in input && typeof input.destroy === 'function') {
            input.destroy();
          }
          break;
        }
      }

      if (nextIdx < sorted.length || active.length > 0) {
        throw new Error('更新文件下载不完整，请重试');
      }
    } catch (err) {
      await abortWriters(active);
      if ('destroy' in input && typeof input.destroy === 'function') {
        input.destroy();
      }
      throw err;
    }
  }

  private async streamAndVerify(
    input: NodeJS.ReadableStream,
    partPath: string,
    destPath: string,
    expectedSha256: string,
    onBytes?: (bytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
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
      if (signal) {
        await pipeline(input, out, { signal });
      } else {
        await pipeline(input, out);
      }
      throwIfAborted(signal);
      const actual = hash.digest('hex').toLowerCase();
      if (actual !== expectedSha256) {
        throw new Error(
          `文件 SHA-256 校验失败（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…，已报告 ${reported}B）`,
        );
      }
      renameSync(partPath, destPath);
    } catch (err) {
      await destroyStreamAndWaitClose(out);
      try {
        rmSync(partPath, { force: true });
      } catch {
        // 清理异常不能覆盖原始错误
      }
      if (signal?.aborted) {
        throw new UpdateCancelledError();
      }
      throw err;
    }
  }

  private async withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      throwIfAborted(signal);
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (signal?.aborted || isUpdateCancelledError(err)) {
          throw new UpdateCancelledError();
        }
        // 4xx（如 404 / 403 / 429）不重试
        if (err instanceof HttpStatusError && err.status >= 400 && err.status < 500) {
          throw err;
        }
        if (attempt < this.retries) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)));
          throwIfAborted(signal);
          continue;
        }
      }
    }
    throw lastErr;
  }
}
