import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CliBinSource } from '@shared/types';
import {
  collectDarwinDesktopAppCandidates,
  collectDarwinEnvPathCandidates,
  collectDarwinFastCommonCandidates,
  collectDarwinNpmPrefixCandidates,
  createDarwinShellCache,
  darwinSearchedSummary,
  findInDarwinLoginShell,
  invalidateDarwinShellCache,
} from './cliLocator.darwin';
import {
  collectWin32FastCommonCandidates,
  collectWin32NpmPrefixCandidates,
  collectWin32PathCandidates,
  findWin32NpmPrefix,
  win32SearchedSummary,
} from './cliLocator.win32';

const execFileP = promisify(execFile);
const VERSION_TIMEOUT_MS = 5000;
const NPM_PREFIX_TIMEOUT_MS = 5000;
export const DEFAULT_TOTAL_LOCATE_TIMEOUT_MS = 15_000;

const ENV_VAR_BY_AGENT: Record<CliAgentId, string> = {
  claude: 'TRIUMVIR_CLAUDE_PATH',
  codex: 'TRIUMVIR_CODEX_PATH',
};

/** 品牌正向匹配正则：只认可官方 `--version` 输出，拒绝空输出或其他程序 */
const CLAUDE_VERSION_RE = /^\s*(\d+\.\d+\.\d+\S*)\s+\(Claude Code\)/m;
const CODEX_VERSION_RE = /^\s*codex(?:-cli)?\s+(\d+\.\d+\.\d+\S*)/mi;

export type CliAgentId = 'claude' | 'codex';

export interface CliStat {
  isFile(): boolean;
  isDirectory(): boolean;
  mtimeMs: number;
}

export interface CliFs {
  existsSync(p: string): boolean;
  statSync(p: string): CliStat;
  readdirSync(p: string): string[];
  /** 可选：用于将符号链接解析为规范绝对路径；默认使用 node:fs 的 realpathSync */
  realpathSync?(p: string): string;
}

export interface CliExecResult {
  stdout: string;
  stderr: string;
  /** 可选：自定义注入 exec 时可显式返回退出码（未提供且未抛错视为 0） */
  exitCode?: number;
}

export type CliExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv },
) => Promise<CliExecResult>;

export interface CliCandidate {
  path: string;
  source: CliBinSource;
}

export interface CliLocated {
  path: string;
  source: CliBinSource;
  version?: string;
}

export interface CliLocateResult {
  found: CliLocated | null;
  /** 未找到时展示给用户的查找范围简要说明 */
  searchedSummary: string;
  /** 实际尝试校验过的候选路径 */
  checkedPaths: string[];
}

export interface CliValidationResult {
  ok: boolean;
  version?: string;
  /** 校验通过时返回经 realpath 规范化后的绝对路径 */
  resolvedPath?: string;
  error?: string;
}

export interface CliLocatorDeps {
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  home: string;
  fs: CliFs;
  exec: CliExecFn;
  /** 是否为打包后的生产模式（true 时不回退 node_modules 里的平台二进制） */
  isPackaged: boolean;
  /** 读取用户在设置里保存的自定义路径（优先级 1） */
  getCustomPath?: (agent: CliAgentId) => string | undefined;
  /** 开发模式下解析 node_modules 中的平台二进制（优先级最低） */
  resolveDevFallback?: (agent: CliAgentId, platform: NodeJS.Platform, arch: string, fs: CliFs) => string | null;
  /** 单个 agent 整轮查找总时限（默认 15 秒；测试可注入更短值） */
  totalTimeoutMs?: number;
}

export interface CliLocator {
  locate(agent: CliAgentId, opts?: { refresh?: boolean }): Promise<CliLocateResult>;
  validate(agent: CliAgentId, filePath: string): Promise<CliValidationResult>;
  clearCache(agent?: CliAgentId): void;
}

// ---------- 共享纯工具函数 ----------

const SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/;
const NUMERIC_RE = /^(0|[1-9]\d*)$/;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
}

function parseSemverLoose(input: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(input.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    prerelease: m[4] ? m[4].split('.').map((p) => (NUMERIC_RE.test(p) ? Number(p) : p)) : [],
  };
}

/** 按 semver 降序比较版本目录名（版本高者排前；合法 semver 优先于非 semver） */
export function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemverLoose(a);
  const pb = parseSemverLoose(b);
  if (pa && !pb) return -1;
  if (!pa && pb) return 1;
  if (!pa && !pb) return b.localeCompare(a);

  for (const [x, y] of [
    [pa!.major, pb!.major],
    [pa!.minor, pb!.minor],
    [pa!.patch, pb!.patch],
  ]) {
    if (x !== y) return y - x;
  }

  const ap = pa!.prerelease;
  const bp = pb!.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return -1; // 正式版高于预发布版
  if (bp.length === 0) return 1;

  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (i >= ap.length) return 1;
    if (i >= bp.length) return -1;
    const ai = ap[i];
    const bi = bp[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return (bi as number) - (ai as number);
    if (aNum !== bNum) return aNum ? 1 : -1;
    return String(bi).localeCompare(String(ai));
  }
  return 0;
}

/**
 * 严格正向匹配品牌 `--version` 输出并提取版本号：
 * - claude: `/^\s*(\d+\.\d+\.\d+\S*)\s+\(Claude Code\)/m`
 * - codex:  `/^\s*codex(?:-cli)?\s+(\d+\.\d+\.\d+\S*)/mi`
 * 输出为空或不匹配品牌时返回 null。
 */
export function matchCliVersion(agent: CliAgentId, output: string): string | null {
  const text = String(output ?? '');
  if (!text.trim()) return null;
  const re = agent === 'claude' ? CLAUDE_VERSION_RE : CODEX_VERSION_RE;
  const m = re.exec(text);
  return m ? m[1] : null;
}

/** 从 `--version` 输出提取版本号（如 "2.1.335 (Claude Code)" -> "2.1.335"，"codex-cli 0.173.0-alpha.4.1" -> "0.173.0-alpha.4.1"） */
export function parseCliVersion(output: string): string | undefined {
  const text = String(output ?? '').trim();
  if (!text) return undefined;
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(text);
  if (match) return match[1];
  const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return firstLine ? firstLine.slice(0, 64) : undefined;
}

export function isRegularFile(filePath: string, fs: CliFs): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function safeReaddir(dir: string, fs: CliFs): string[] {
  try {
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  } catch {
    return [];
  }
}

/** 有限深度遍历目录，收集符合文件名条件且为普通文件的路径 */
export function findFilesBounded(
  root: string,
  matchName: (name: string) => boolean,
  fs: CliFs,
  pathApi: { join: (...parts: string[]) => string },
  maxDepth: number,
): string[] {
  const results: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const name of safeReaddir(dir, fs)) {
      const full = pathApi.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) {
          if (matchName(name)) results.push(full);
        } else if (st.isDirectory() && depth < maxDepth) {
          walk(full, depth + 1);
        }
      } catch {
        // 忽略无权限或失效条目
      }
    }
  };
  walk(root, 0);
  return results;
}

function isWindowsBlockedExecutable(filePath: string): boolean {
  return !filePath.toLowerCase().endsWith('.exe');
}

function isPlatformAbsolute(filePath: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? win32.isAbsolute(filePath) : posix.isAbsolute(filePath);
}

function normalizeCandidateKey(filePath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function withDeadline<T>(promise: Promise<T>, remainingMs: number, fallback: T): Promise<T> {
  if (remainingMs <= 0) return Promise.resolve(fallback);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(fallback), remainingMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// ---------- 默认依赖（生产/开发运行时） ----------

const defaultFs: CliFs = {
  existsSync,
  statSync: (p) => statSync(p),
  readdirSync: (p) => readdirSync(p),
  realpathSync: (p) => realpathSync(p),
};

const defaultExec: CliExecFn = async (file, args, options) => {
  const res = await execFileP(file, args, {
    timeout: options.timeout,
    windowsHide: options.windowsHide,
    env: options.env,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
    exitCode: 0,
  };
};

// ---------- 开发模式 node_modules 兜底（参考 src/host/agents.ts，不依赖 ./package.json 导出） ----------

function devCandidateSearchDirs(): string[] {
  const roots: string[] = [];
  const add = (dir: string | undefined): void => {
    if (!dir) return;
    const abs = resolve(dir);
    if (!roots.includes(abs)) roots.push(abs);
  };
  try {
    add(dirname(fileURLToPath(import.meta.url)));
  } catch {
    // 忽略非 file URL 场景
  }
  add(process.cwd());
  if (process.argv[1]) {
    add(dirname(resolve(process.argv[1])));
  }
  return roots;
}

function findInstalledPackageDir(pkgName: string, fs: CliFs, searchDirs?: string[]): string | null {
  const pkgSegments = pkgName.split('/');
  const visited = new Set<string>();
  for (const startDir of searchDirs ?? devCandidateSearchDirs()) {
    let cur = resolve(startDir);
    for (let depth = 0; depth < 12; depth++) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const candidateDir = join(cur, 'node_modules', ...pkgSegments);
      if (isRegularFile(join(candidateDir, 'package.json'), fs)) {
        return candidateDir;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

function codexPlatformTriple(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  if (platform === 'win32') {
    return arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  }
  return arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
}

function searchCodexInVendor(vendorDir: string, preferredTriple: string, binName: string, fs: CliFs): string | null {
  if (!fs.existsSync(vendorDir)) return null;
  const subdirs = ['bin', 'codex'];
  for (const sub of subdirs) {
    const exact = join(vendorDir, preferredTriple, sub, binName);
    if (isRegularFile(exact, fs)) return exact;
  }
  for (const entry of safeReaddir(vendorDir, fs)) {
    if (entry === preferredTriple) continue;
    for (const sub of subdirs) {
      const cand = join(vendorDir, entry, sub, binName);
      if (isRegularFile(cand, fs)) return cand;
    }
  }
  return null;
}

/** 开发模式下退回使用 node_modules 中的平台二进制（沿 node_modules 目录查找，不依赖 ./package.json exports） */
export function resolveDefaultDevFallback(
  agent: CliAgentId,
  platform: NodeJS.Platform,
  arch: string,
  fs: CliFs = defaultFs,
  searchDirs?: string[],
): string | null {
  try {
    if (agent === 'claude') {
      const binName = platform === 'win32' ? 'claude.exe' : 'claude';
      const platformPkg = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
      const directDir = findInstalledPackageDir(platformPkg, fs, searchDirs);
      if (directDir) {
        const bin = join(directDir, binName);
        if (isRegularFile(bin, fs)) return bin;
      }
      const sdkDir = findInstalledPackageDir('@anthropic-ai/claude-agent-sdk', fs, searchDirs);
      if (sdkDir) {
        const nestedBin = join(sdkDir, 'node_modules', ...platformPkg.split('/'), binName);
        if (isRegularFile(nestedBin, fs)) return nestedBin;
      }
      return null;
    }

    const binName = platform === 'win32' ? 'codex.exe' : 'codex';
    const preferredTriple = codexPlatformTriple(platform, arch);
    const platformPkg = `@openai/codex-${platform}-${arch}`;
    const candidatePkgs = [platformPkg, '@openai/codex', '@openai/codex-sdk'];

    for (const pkg of candidatePkgs) {
      const pkgDir = findInstalledPackageDir(pkg, fs, searchDirs);
      if (!pkgDir) continue;
      const hit = searchCodexInVendor(join(pkgDir, 'vendor'), preferredTriple, binName, fs);
      if (hit) return hit;
      // 兼容嵌套 node_modules/@openai/codex-<platform>-<arch>
      if (pkg === '@openai/codex' || pkg === '@openai/codex-sdk') {
        const nestedVendor = join(pkgDir, 'node_modules', ...platformPkg.split('/'), 'vendor');
        const nestedHit = searchCodexInVendor(nestedVendor, preferredTriple, binName, fs);
        if (nestedHit) return nestedHit;
      }
    }
  } catch {
    // 找不到平台包（如已打包排除）
  }
  return null;
}

// ---------- 核心工厂（纯函数、全可注入） ----------

export function createCliLocator(deps: CliLocatorDeps): CliLocator {
  const resultCache = new Map<CliAgentId, CliLocateResult>();
  const inflight = new Map<CliAgentId, { gen: number; promise: Promise<CliLocateResult> }>();
  const generation = new Map<CliAgentId, number>();
  const darwinShellCache = createDarwinShellCache();
  const totalTimeoutMs = deps.totalTimeoutMs ?? DEFAULT_TOTAL_LOCATE_TIMEOUT_MS;

  let npmPrefixGen = 0;
  let npmPrefixCache: { gen: number; value: string | null } | null = null;
  let npmPrefixInflight: { gen: number; promise: Promise<string | null> } | null = null;

  /**
   * 共享同一个 Promise 查询 npm 全局 prefix，避免两个 Agent 并发请求时后到的拿到 null；
   * 清缓存递增 npmPrefixGen，过期请求结果不写回。
   */
  const getNpmPrefix = async (remainingMs: number): Promise<string | null> => {
    const myGen = npmPrefixGen;
    if (npmPrefixCache && npmPrefixCache.gen === myGen) {
      return npmPrefixCache.value;
    }
    if (npmPrefixInflight && npmPrefixInflight.gen === myGen) {
      return withDeadline(npmPrefixInflight.promise, remainingMs, null);
    }
    if (remainingMs <= 0) return null;

    const promise = (async (): Promise<string | null> => {
      let value: string | null = null;
      if (deps.platform === 'win32') {
        value = await findWin32NpmPrefix(deps, NPM_PREFIX_TIMEOUT_MS);
      } else {
        try {
          const res = await deps.exec('npm', ['prefix', '-g'], {
            timeout: NPM_PREFIX_TIMEOUT_MS,
            windowsHide: true,
            env: deps.env,
          });
          if (res.exitCode === undefined || res.exitCode === 0) {
            const line = String(res.stdout ?? '')
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find(Boolean);
            value = line || null;
          }
        } catch {
          value = null;
        }
      }
      if (npmPrefixGen === myGen) {
        npmPrefixCache = { gen: myGen, value };
      }
      return value;
    })().finally(() => {
      if (npmPrefixInflight?.promise === promise) {
        npmPrefixInflight = null;
      }
    });

    npmPrefixInflight = { gen: myGen, promise };
    return withDeadline(promise, remainingMs, null);
  };

  const searchedSummary = (agent: CliAgentId): string => {
    if (deps.platform === 'darwin') return darwinSearchedSummary(agent);
    if (deps.platform === 'win32') return win32SearchedSummary(agent);
    return '已检查你设置的路径、系统路径和常见安装位置。';
  };

  /**
   * 统一的可执行文件校验（自动查找与 setCliPath 共用）：
   * 1. 必须为绝对路径，Windows 仅允许 .exe；
   * 2. 文件存在、经 realpath 解析为规范绝对路径且为普通文件；
   * 3. 运行 `--version` 退出码必须为 0 且输出正向匹配对应品牌（空输出或其他程序一律拒绝）。
   */
  const verifyExecutable = async (
    agent: CliAgentId,
    filePath: string,
    opts?: { timeoutMs?: number },
  ): Promise<CliValidationResult> => {
    const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
    if (!trimmed) {
      return { ok: false, error: '请选择要使用的程序文件。' };
    }
    if (!isPlatformAbsolute(trimmed, deps.platform)) {
      return { ok: false, error: '请选择完整路径的程序文件。' };
    }
    if (deps.platform === 'win32' && isWindowsBlockedExecutable(trimmed)) {
      return { ok: false, error: '请在 Windows 上选择 .exe 程序文件。' };
    }
    if (!deps.fs.existsSync(trimmed)) {
      return { ok: false, error: '找不到这个文件，请重新选择。' };
    }

    let resolvedPath = trimmed;
    if (deps.fs.realpathSync) {
      try {
        resolvedPath = deps.fs.realpathSync(trimmed);
      } catch {
        return { ok: false, error: '找不到这个文件，请重新选择。' };
      }
    }
    if (!isPlatformAbsolute(resolvedPath, deps.platform)) {
      return { ok: false, error: '请选择完整路径的程序文件。' };
    }
    if (deps.platform === 'win32' && isWindowsBlockedExecutable(resolvedPath)) {
      return { ok: false, error: '请在 Windows 上选择 .exe 程序文件。' };
    }

    try {
      const st = deps.fs.statSync(resolvedPath);
      if (!st.isFile()) {
        return { ok: false, error: '请选择程序文件。' };
      }
    } catch {
      return { ok: false, error: '无法读取这个文件，请检查权限后重试。' };
    }

    const timeout = Math.max(1, Math.min(VERSION_TIMEOUT_MS, opts?.timeoutMs ?? VERSION_TIMEOUT_MS));
    try {
      const res = await deps.exec(resolvedPath, ['--version'], {
        timeout,
        windowsHide: true,
        env: deps.env,
      });
      if (res.exitCode !== undefined && res.exitCode !== 0) {
        return { ok: false, error: '无法读取版本，请确认选对了程序文件。' };
      }
      const version = matchCliVersion(agent, res.stdout) ?? matchCliVersion(agent, res.stderr);
      if (!version) {
        const expected = agent === 'claude' ? 'Claude Code' : 'Codex';
        return { ok: false, error: `请重新选择 ${expected} 的程序文件。` };
      }
      return { ok: true, version, resolvedPath };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/EACCES/i.test(msg)) {
        return { ok: false, error: '无法运行这个文件，请检查执行权限。' };
      }
      if (/ETIMEDOUT|timed out|killed/i.test(msg)) {
        return { ok: false, error: '检查版本超时，请确认选对了程序文件。' };
      }
      return { ok: false, error: '无法读取版本，请确认选对了程序文件。' };
    }
  };

  const probeCandidate = async (
    agent: CliAgentId,
    candidate: CliCandidate,
    seen: Set<string>,
    checkedPaths: string[],
    deadline: number,
  ): Promise<CliLocated | null> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;

    const trimmed = candidate.path.trim();
    if (!trimmed) return null;
    if (!isPlatformAbsolute(trimmed, deps.platform)) return null;
    if (deps.platform === 'win32' && isWindowsBlockedExecutable(trimmed)) return null;

    const rawKey = normalizeCandidateKey(trimmed, deps.platform);
    if (seen.has(rawKey)) return null;
    seen.add(rawKey);

    if (!isRegularFile(trimmed, deps.fs)) return null;

    let realCandidate = trimmed;
    if (deps.fs.realpathSync) {
      try {
        realCandidate = deps.fs.realpathSync(trimmed);
      } catch {
        return null;
      }
      const realKey = normalizeCandidateKey(realCandidate, deps.platform);
      if (realKey !== rawKey) {
        if (seen.has(realKey)) return null;
        seen.add(realKey);
      }
    }

    checkedPaths.push(realCandidate);

    const check = await withDeadline(
      verifyExecutable(agent, realCandidate, { timeoutMs: Math.min(VERSION_TIMEOUT_MS, remaining) }),
      remaining,
      { ok: false as const, error: 'timeout' },
    );
    if (!check.ok || !check.resolvedPath || !check.version) return null;
    return { path: check.resolvedPath, source: candidate.source, version: check.version };
  };

  const tryList = async (
    agent: CliAgentId,
    candidates: CliCandidate[],
    seen: Set<string>,
    checkedPaths: string[],
    deadline: number,
  ): Promise<CliLocated | null> => {
    for (const c of candidates) {
      if (Date.now() >= deadline) return null;
      const ok = await probeCandidate(agent, c, seen, checkedPaths, deadline);
      if (ok) return ok;
    }
    return null;
  };

  const doLocate = async (agent: CliAgentId): Promise<CliLocateResult> => {
    const seen = new Set<string>();
    const checkedPaths: string[] = [];
    const deadline = Date.now() + totalTimeoutMs;
    const done = (found: CliLocated | null): CliLocateResult => ({
      found,
      searchedSummary: searchedSummary(agent),
      checkedPaths,
    });

    // 1. 用户在设置里指定的路径
    const customPath = deps.getCustomPath?.(agent)?.trim();
    if (customPath && Date.now() < deadline) {
      const ok = await probeCandidate(agent, { path: customPath, source: 'custom' }, seen, checkedPaths, deadline);
      if (ok) return done(ok);
    }

    // 2. 环境变量 TRIUMVIR_CLAUDE_PATH / TRIUMVIR_CODEX_PATH
    const envPath = deps.env[ENV_VAR_BY_AGENT[agent]]?.trim();
    if (envPath && Date.now() < deadline) {
      const ok = await probeCandidate(agent, { path: envPath, source: 'env' }, seen, checkedPaths, deadline);
      if (ok) return done(ok);
    }

    // 3. 登录 shell / 系统 PATH
    if (Date.now() < deadline) {
      if (deps.platform === 'darwin') {
        const shellRem = deadline - Date.now();
        const shellBin = await withDeadline(
          findInDarwinLoginShell(agent, deps, darwinShellCache, shellRem),
          shellRem,
          null,
        );
        if (shellBin && Date.now() < deadline) {
          const ok = await probeCandidate(agent, { path: shellBin, source: 'path' }, seen, checkedPaths, deadline);
          if (ok) return done(ok);
        }
        const envPathHit = await tryList(agent, collectDarwinEnvPathCandidates(agent, deps), seen, checkedPaths, deadline);
        if (envPathHit) return done(envPathHit);
      } else if (deps.platform === 'win32') {
        const pathHit = await tryList(agent, collectWin32PathCandidates(agent, deps), seen, checkedPaths, deadline);
        if (pathHit) return done(pathHit);
      } else {
        const rawPath = deps.env.PATH ?? '';
        const linuxPathCandidates: CliCandidate[] = rawPath
          .split(':')
          .map((d) => d.trim())
          .filter(Boolean)
          .map((d) => ({ path: posix.join(d, agent), source: 'path' as const }));
        const pathHit = await tryList(agent, linuxPathCandidates, seen, checkedPaths, deadline);
        if (pathHit) return done(pathHit);
      }
    }

    // 4. 常见安装位置 & 桌面版自带
    if (Date.now() < deadline) {
      if (deps.platform === 'darwin') {
        const fastCommonHit = await tryList(
          agent,
          collectDarwinFastCommonCandidates(agent, deps),
          seen,
          checkedPaths,
          deadline,
        );
        if (fastCommonHit) return done(fastCommonHit);

        if (Date.now() < deadline) {
          const npmPrefix = await getNpmPrefix(deadline - Date.now());
          if (npmPrefix && Date.now() < deadline) {
            const npmHit = await tryList(
              agent,
              collectDarwinNpmPrefixCandidates(agent, npmPrefix, deps),
              seen,
              checkedPaths,
              deadline,
            );
            if (npmHit) return done(npmHit);
          }
        }

        if (Date.now() < deadline) {
          const desktopHit = await tryList(
            agent,
            collectDarwinDesktopAppCandidates(agent, deps),
            seen,
            checkedPaths,
            deadline,
          );
          if (desktopHit) return done(desktopHit);
        }
      } else if (deps.platform === 'win32') {
        const fastHit = await tryList(
          agent,
          collectWin32FastCommonCandidates(agent, deps),
          seen,
          checkedPaths,
          deadline,
        );
        if (fastHit) return done(fastHit);

        if (Date.now() < deadline) {
          const npmPrefix = await getNpmPrefix(deadline - Date.now());
          if (npmPrefix && Date.now() < deadline) {
            const npmHit = await tryList(
              agent,
              collectWin32NpmPrefixCandidates(agent, npmPrefix, deps),
              seen,
              checkedPaths,
              deadline,
            );
            if (npmHit) return done(npmHit);
          }
        }
      } else {
        const linuxCommon: CliCandidate[] = [
          { path: posix.join(deps.home, '.local', 'bin', agent), source: 'common' },
          { path: posix.join('/usr/local/bin', agent), source: 'common' },
        ];
        const commonHit = await tryList(agent, linuxCommon, seen, checkedPaths, deadline);
        if (commonHit) return done(commonHit);
      }
    }

    // 5. 开发模式（非打包）兜底：退回使用 node_modules 中的平台二进制
    if (!deps.isPackaged && Date.now() < deadline) {
      const resolveDev = deps.resolveDevFallback ?? resolveDefaultDevFallback;
      const devBin = resolveDev(agent, deps.platform, deps.arch, deps.fs);
      if (devBin) {
        const ok = await probeCandidate(agent, { path: devBin, source: 'common' }, seen, checkedPaths, deadline);
        if (ok) return done(ok);
      }
    }

    return done(null);
  };

  const validate = (agent: CliAgentId, filePath: string): Promise<CliValidationResult> =>
    verifyExecutable(agent, filePath);

  const clearCache = (agent?: CliAgentId): void => {
    if (agent) {
      generation.set(agent, (generation.get(agent) ?? 0) + 1);
      resultCache.delete(agent);
      inflight.delete(agent);
      invalidateDarwinShellCache(darwinShellCache, agent);
    } else {
      for (const a of ['claude', 'codex'] as const) {
        generation.set(a, (generation.get(a) ?? 0) + 1);
      }
      resultCache.clear();
      inflight.clear();
      invalidateDarwinShellCache(darwinShellCache);
      npmPrefixGen += 1;
      npmPrefixCache = null;
      npmPrefixInflight = null;
    }
  };

  const locate = (agent: CliAgentId, opts?: { refresh?: boolean }): Promise<CliLocateResult> => {
    if (opts?.refresh) clearCache(agent);

    const curGen = generation.get(agent) ?? 0;
    const cached = resultCache.get(agent);
    if (cached) return Promise.resolve(cached);

    const running = inflight.get(agent);
    if (running && running.gen === curGen) return running.promise;

    const promise = doLocate(agent)
      .then((res) => {
        if ((generation.get(agent) ?? 0) === curGen) {
          resultCache.set(agent, res);
        }
        return res;
      })
      .finally(() => {
        if (inflight.get(agent)?.promise === promise) {
          inflight.delete(agent);
        }
      });
    inflight.set(agent, { gen: curGen, promise });
    return promise;
  };

  return { locate, validate, clearCache };
}

// ---------- 运行时默认单例 ----------

let runtimeConfig: {
  isPackaged: boolean;
  getCustomPath?: (agent: CliAgentId) => string | undefined;
} = {
  isPackaged: false,
};

let defaultLocator: CliLocator = createRuntimeLocator();

function createRuntimeLocator(): CliLocator {
  return createCliLocator({
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    home: homedir(),
    fs: defaultFs,
    exec: defaultExec,
    isPackaged: runtimeConfig.isPackaged,
    getCustomPath: (agent) => runtimeConfig.getCustomPath?.(agent),
  });
}

/** 由主进程启动时注入 isPackaged 与自定义路径读取函数 */
export function configureCliLocator(opts: {
  isPackaged: boolean;
  getCustomPath?: (agent: CliAgentId) => string | undefined;
}): void {
  runtimeConfig = { ...opts };
  defaultLocator = createRuntimeLocator();
}

export function locateCli(agent: CliAgentId, opts?: { refresh?: boolean }): Promise<CliLocateResult> {
  return defaultLocator.locate(agent, opts);
}

export function validateCliPath(agent: CliAgentId, filePath: string): Promise<CliValidationResult> {
  return defaultLocator.validate(agent, filePath);
}

export function clearCliCache(agent?: CliAgentId): void {
  defaultLocator.clearCache(agent);
}

/**
 * 供 IPC `settings:setCliPath` 及单测使用的完整校验 + 保存 + 清缓存 + 刷新编排函数。
 * 校验通过后保存 realpath 规范化后的绝对路径，等待新一轮可用性探测完成后再返回。
 */
export async function applyCliPathSetting(
  agent: CliAgentId,
  filePath: string | null,
  deps: {
    validate: (agent: CliAgentId, p: string) => Promise<CliValidationResult>;
    savePath: (agent: CliAgentId, p: string | null) => void;
    clearCache: (agent?: CliAgentId) => void;
    refreshAvailability: () => Promise<unknown>;
  },
): Promise<{ ok: boolean; version?: string; error?: string }> {
  if (agent !== 'claude' && agent !== 'codex') {
    return { ok: false, error: '请选择 Claude Code 或 Codex。' };
  }
  if (filePath === null) {
    deps.savePath(agent, null);
    deps.clearCache(agent);
    await deps.refreshAvailability().catch(() => undefined);
    return { ok: true };
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: '请选择要使用的程序文件。' };
  }
  const trimmed = filePath.trim();
  const res = await deps.validate(agent, trimmed);
  if (!res.ok) return { ok: false, error: res.error };

  deps.savePath(agent, res.resolvedPath ?? trimmed);
  deps.clearCache(agent);
  await deps.refreshAvailability().catch(() => undefined);
  return { ok: true, ...(res.version ? { version: res.version } : {}) };
}
