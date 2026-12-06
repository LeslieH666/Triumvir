import { execFile, spawn } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { RemoteRunContextParams } from './rpc';
import {
  AGENT_LABELS,
  type AgentAvailability,
  type AgentEvent,
  type AgentHealth,
  type AgentId,
  type AgentQuota,
  type AvailabilityMap,
  type QuotaGroup,
  type QuotaMap,
  type QuotaWindow,
  type TaskSpec,
} from '@shared/types';
import { normalizeRemoteInputPath } from './workspaceOps';

const execFileP = promisify(execFile);
const CLAUDE_PROVIDERS = ['BEDROCK', 'VERTEX', 'FOUNDRY', 'MANTLE', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD'];
const CLAUDE_LOGIN_ERROR = '未登录或已过期。请在远程终端运行 claude auth login。';
const TEAM_MCP_TIMEOUT_MS = 4 * 3600 * 1000;
const TEAM_MCP_TIMEOUT_SEC = 14400;

/** 绕过 CJS 打包器的静态转换，确保在 host.cjs 中始终调用原生异步 ESM import()（review-w3 #4） */
const nativeDynamicImport = new Function('specifier', 'return import(specifier);') as (
  specifier: string,
) => Promise<unknown>;

async function dynamicImportModule(specifier: string): Promise<unknown> {
  try {
    return await nativeDynamicImport(specifier);
  } catch (err) {
    // 某些测试 VM 运行时（如 Vitest）未给 new Function 挂载动态 import 回调，此时回退标准 import()
    if (err instanceof Error && /dynamic import callback/i.test(err.message)) {
      return await import(/* @vite-ignore */ specifier);
    }
    throw err;
  }
}

/** 收集所有可能安装 SDK 依赖的起点目录并向上遍历 node_modules（绕过 package.json exports 未暴露 ./package.json 的限制，review-w3 #4） */
function candidateSearchDirs(): string[] {
  const roots: string[] = [];
  const add = (dir: string | undefined): void => {
    if (!dir) return;
    const abs = resolve(dir);
    if (!roots.includes(abs)) roots.push(abs);
  };
  if (process.argv[1] && existsSync(process.argv[1])) {
    add(dirname(resolve(process.argv[1])));
  }
  if (process.env.TRIUMVIR_HOST_DIR) {
    add(process.env.TRIUMVIR_HOST_DIR);
  }
  add(process.cwd());
  try {
    add(dirname(fileURLToPath(import.meta.url)));
  } catch {
    // 忽略 CJS 打包场景
  }
  return roots;
}

/** 沿候选目录及父级 node_modules 查找已安装的包目录（不依赖 require.resolve('./package.json')） */
function findInstalledPackageDir(pkgName: string, searchDirs?: string[]): string | null {
  const pkgSegments = pkgName.split('/');
  const visited = new Set<string>();
  for (const startDir of searchDirs ?? candidateSearchDirs()) {
    let cur = resolve(startDir);
    for (let depth = 0; depth < 12; depth++) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const candidateDir = join(cur, 'node_modules', ...pkgSegments);
      if (existsSync(join(candidateDir, 'package.json'))) {
        return candidateDir;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

/** 解析包的 ESM 入口文件 URL（兼容 exports 仅暴露 import 条件且未导出 ./package.json 的包，如 @openai/codex-sdk） */
function resolveEsmEntryHref(pkgName: string): string | null {
  const pkgDir = findInstalledPackageDir(pkgName);
  if (!pkgDir) return null;
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      exports?: unknown;
      module?: string;
      main?: string;
    };
    const pick = (exp: unknown): string | undefined => {
      if (typeof exp === 'string') return exp;
      if (exp && typeof exp === 'object') {
        const obj = exp as Record<string, unknown>;
        if ('.' in obj) return pick(obj['.']);
        for (const key of ['import', 'node', 'default', 'require']) {
          const hit = pick(obj[key]);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const rel = pick(pkg.exports) ?? pkg.module ?? pkg.main ?? 'index.js';
    const full = resolve(pkgDir, rel);
    if (existsSync(full)) return pathToFileURL(full).href;
  } catch {
    // 回退包名
  }
  return null;
}

type SdkLoadResult<T> = { ok: true; mod: T } | { ok: false; error: string };
const sdkCache = new Map<string, Promise<SdkLoadResult<unknown>>>();

/**
 * 统一的缓存异步 ESM SDK 加载器（health 与 run 共用同一入口，review-w3 #4）：
 * - 兼容 Windows Node 26 下 @openai/codex-sdk 的 ESM-only exports（避免 require() 报 ERR_PACKAGE_PATH_NOT_EXPORTED）
 * - 保留真实加载错误便于诊断
 */
export async function loadExternalSdk<T>(pkgName: string, forceReload = false): Promise<SdkLoadResult<T>> {
  if (forceReload) sdkCache.delete(pkgName);
  let pending = sdkCache.get(pkgName);
  if (!pending) {
    pending = (async (): Promise<SdkLoadResult<unknown>> => {
      const entryHref = resolveEsmEntryHref(pkgName);
      try {
        const mod = await dynamicImportModule(entryHref ?? pkgName);
        return { ok: true, mod };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg };
      }
    })();
    sdkCache.set(pkgName, pending);
  }
  const result = (await pending) as SdkLoadResult<T>;
  // 加载失败不永久缓存，允许后续重新检测
  if (!result.ok) sdkCache.delete(pkgName);
  return result;
}

function collaborationPreamble(agent: AgentId, readOnly?: boolean): string {
  if (readOnly) {
    return `你是 Agent 协同平台中的 ${agent}。这是一个只读任务：只阅读与分析，不要创建或修改文件，不要运行命令，不要调用 hub 的 context_write。直接在最终回复中给出结果。\n\n`;
  }
  return [
    `你是 Agent 协同平台中的 ${agent}，与其他 Agent 分工完成同一个项目。`,
    '平台提供名为 "hub" 的 MCP 服务：',
    '- 开始前用 context_list / context_read 了解已有的需求、决策和其他 Agent 的产出；',
    '- 做出重要决策或完成产出时，用 context_write 记录（key 简短明确，如 "api-contract"）。',
    '完成后用简洁的总结作为最终回复，便于下游节点使用。',
    '',
  ].join('\n');
}

// ---------- Claude / Codex 凭据、CLI 与额度检测（远程无 Electron 依赖） ----------

function extractAccessToken(json: string): string | undefined {
  const token: unknown = JSON.parse(json)?.claudeAiOauth?.accessToken;
  return typeof token === 'string' && token.trim() ? token : undefined;
}

async function readRemoteClaudeToken(signal = AbortSignal.timeout(5000)): Promise<string | undefined> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileP(
        '/usr/bin/security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { signal, timeout: 3000, killSignal: 'SIGKILL' },
      );
      const token = extractAccessToken(stdout);
      if (token) return token;
    } catch {
      // 回退到凭据文件
    }
  }
  signal.throwIfAborted();
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return extractAccessToken(await readFile(join(configDir, '.credentials.json'), { encoding: 'utf8', signal }));
  } catch {
    return undefined;
  }
}

async function hasRemoteClaudeLogin(): Promise<boolean> {
  const hasValue = (v: unknown): boolean => typeof v === 'string' && !!v.trim();
  const hasProvider = (env?: Record<string, unknown> | null): boolean =>
    CLAUDE_PROVIDERS.some((p) => /^(1|true|yes|on)$/i.test(String(env?.['CLAUDE_CODE_USE_' + p] ?? '')));
  const hasKey = (env?: Record<string, unknown> | null): boolean =>
    ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some((k) => hasValue(env?.[k]));

  if (hasKey(process.env) || hasProvider(process.env)) return true;
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  if (process.platform !== 'win32' && existsSync(configDir)) return true;
  try {
    const raw = await readFile(join(configDir, 'settings.json'), 'utf8');
    const settings = JSON.parse(raw.replace(/^\uFEFF/, '')) as { env?: Record<string, unknown>; apiKeyHelper?: unknown } | null;
    if (hasKey(settings?.env) || hasProvider(settings?.env) || hasValue(settings?.apiKeyHelper)) return true;
  } catch {
    // 忽略
  }
  return !!(await readRemoteClaudeToken().catch(() => undefined));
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

function searchCodexInVendor(vendorDir: string, preferredTriple: string, binName: string): string | null {
  if (!existsSync(vendorDir)) return null;
  const subdirs = ['bin', 'codex'];
  // 1. 优先精确匹配当前平台 triple 的 bin/ 与旧版 codex/ 子目录
  for (const sub of subdirs) {
    const exact = join(vendorDir, preferredTriple, sub, binName);
    if (existsSync(exact)) return exact;
  }
  // 2. 回退遍历 vendor/*（兼容未来或非标准 Linux/glibc/musl triple 目录名）
  try {
    for (const entry of readdirSync(vendorDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === preferredTriple) continue;
      for (const sub of subdirs) {
        const cand = join(vendorDir, entry.name, sub, binName);
        if (existsSync(cand)) return cand;
      }
    }
  } catch {
    // 忽略目录不可读
  }
  return null;
}

/**
 * 查找当前平台与架构对应的 Codex 原生二进制：
 * - 依次在 @openai/codex-<platform>-<arch>、@openai/codex、@openai/codex-sdk 的 vendor/ 中查找
 * - 同时兼容当前包布局 vendor/<triple>/bin/codex(.exe) 与旧版 vendor/<triple>/codex/codex(.exe)
 * - 若精确 triple 未命中则遍历 vendor/* 回退查找
 */
export function findCodexBinary(opts?: {
  platform?: NodeJS.Platform;
  arch?: string;
  searchDirs?: string[];
}): string | null {
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const preferredTriple = codexPlatformTriple(platform, arch);
  const binName = platform === 'win32' ? 'codex.exe' : 'codex';
  const candidatePkgs = [
    `@openai/codex-${platform}-${arch}`,
    '@openai/codex',
    '@openai/codex-sdk',
  ];

  for (const pkg of candidatePkgs) {
    const pkgDir = findInstalledPackageDir(pkg, opts?.searchDirs);
    if (!pkgDir) continue;
    const hit = searchCodexInVendor(join(pkgDir, 'vendor'), preferredTriple, binName);
    if (hit) return hit;
  }
  return null;
}

export async function remoteHealth(): Promise<AgentHealth[]> {
  const [claudeLoad, codexLoad] = await Promise.all([
    loadExternalSdk<typeof import('@anthropic-ai/claude-agent-sdk')>('@anthropic-ai/claude-agent-sdk'),
    loadExternalSdk<typeof import('@openai/codex-sdk')>('@openai/codex-sdk'),
  ]);

  const claudeInstalled = claudeLoad.ok && typeof claudeLoad.mod?.query === 'function';
  const claudeLoggedIn = claudeInstalled ? await hasRemoteClaudeLogin() : false;

  const codexSdkOk = codexLoad.ok && typeof codexLoad.mod?.Codex === 'function';
  const codexBin = codexSdkOk ? findCodexBinary() : null;
  const codexInstalled = codexSdkOk && !!codexBin;
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  const codexLoggedIn = codexInstalled && (existsSync(join(codexHome, 'auth.json')) || !!process.env.OPENAI_API_KEY);

  const codexDetail = !codexLoad.ok
    ? `远程 Codex SDK 加载失败：${codexLoad.error}`
    : !codexSdkOk
      ? '远程 @openai/codex-sdk 缺少 Codex 构造器'
      : !codexBin
        ? `未找到匹配当前平台架构（${process.platform}-${process.arch}）的 Codex CLI 二进制`
        : codexLoggedIn
          ? '使用远程 Codex 登录'
          : '未找到 ~/.codex/auth.json。请在远程终端运行 codex login。';

  return [
    {
      id: 'claude',
      installed: claudeInstalled,
      loggedIn: claudeLoggedIn,
      ...(claudeInstalled
        ? claudeLoggedIn
          ? { detail: '使用远程 Claude 登录' }
          : { label: '未登录', detail: CLAUDE_LOGIN_ERROR }
        : { detail: claudeLoad.ok ? '远程 Claude SDK 缺少 query 入口' : `远程 Claude SDK 加载失败：${claudeLoad.error}` }),
    },
    {
      id: 'codex',
      installed: codexInstalled,
      loggedIn: codexLoggedIn,
      ...(codexInstalled && !codexLoggedIn ? { label: '未登录' } : {}),
      detail: codexDetail,
    },
    {
      id: 'antigravity',
      installed: false,
      loggedIn: false,
      label: '不支持',
      detail: '远程设备不支持 Antigravity',
    },
  ];
}

function parseClaudeWindow(value?: { utilization?: number; resets_at?: string } | null): QuotaWindow | undefined {
  if (typeof value?.utilization !== 'number' || !Number.isFinite(value.utilization)) return;
  const resetsAt = value.resets_at ? Date.parse(value.resets_at) : NaN;
  return {
    usedPercent: Math.min(100, Math.max(0, value.utilization)),
    ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
  };
}

async function fetchRemoteClaudeQuota(signal: AbortSignal): Promise<AgentQuota> {
  const err = (message: string): AgentQuota => ({ agent: 'claude', ok: false, error: message, fetchedAt: Date.now() });
  try {
    const token = await readRemoteClaudeToken(signal);
    if (!token) return err(CLAUDE_LOGIN_ERROR);
    const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal,
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 401) return err(CLAUDE_LOGIN_ERROR);
      if (resp.status === 429) return err('查询过于频繁，请稍后刷新');
      return err('查询失败，请检查远程网络');
    }
    const body = (await resp.json()) as {
      five_hour?: { utilization?: number; resets_at?: string } | null;
      seven_day?: { utilization?: number; resets_at?: string } | null;
    } | null;
    const fiveHour = parseClaudeWindow(body?.five_hour);
    const weekly = parseClaudeWindow(body?.seven_day);
    if (!fiveHour && !weekly) return err('暂无数据，请使用后刷新');
    return { agent: 'claude', ok: true, fiveHour, weekly, fetchedAt: Date.now() };
  } catch {
    return err('查询失败，请检查远程网络');
  }
}

function parseCodexWindows(
  windows: Array<{ usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null } | null | undefined>,
  fetchedAt: number,
  stale: boolean,
): AgentQuota {
  const quota: Pick<QuotaGroup, 'fiveHour' | 'weekly'> = {};
  for (const w of windows) {
    const minutes = w?.windowDurationMins;
    const used = w?.usedPercent;
    if ((minutes !== 300 && minutes !== 10080) || typeof used !== 'number' || !Number.isFinite(used)) continue;
    const resetsAt = (w?.resetsAt ?? NaN) * 1000;
    quota[minutes === 300 ? 'fiveHour' : 'weekly'] = {
      usedPercent: Math.min(100, Math.max(0, used)),
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
    };
  }
  if (!quota.fiveHour && !quota.weekly) {
    return { agent: 'codex', ok: false, error: '暂无数据，请使用后刷新', fetchedAt };
  }
  return { agent: 'codex', ok: true, ...quota, ...(stale ? { stale: true } : {}), fetchedAt };
}

async function fetchRemoteCodexQuota(signal: AbortSignal): Promise<AgentQuota> {
  const bin = findCodexBinary();
  if (bin) {
    try {
      const result = await new Promise<{ rateLimits?: { primary?: unknown; secondary?: unknown } } | null>(
        (resolve, reject) => {
          const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
          const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('timeout'));
          }, 7000);
          const cleanup = (): void => {
            clearTimeout(timer);
            lines.close();
            child.stdin.end();
            child.kill('SIGKILL');
          };
          const onAbort = (): void => {
            cleanup();
            reject(new Error('aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          child.once('error', (e) => {
            signal.removeEventListener('abort', onAbort);
            cleanup();
            reject(e);
          });
          lines.on('line', (line) => {
            try {
              const msg = JSON.parse(line);
              if (msg?.id === 1 && msg.result) {
                child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
                child.stdin.write(JSON.stringify({ id: 2, method: 'account/rateLimits/read' }) + '\n');
              } else if (msg?.id === 2) {
                signal.removeEventListener('abort', onAbort);
                cleanup();
                if (msg.result) resolve(msg.result);
                else reject(new Error('no result'));
              }
            } catch {
              // 忽略
            }
          });
          child.stdin.write(
            JSON.stringify({
              id: 1,
              method: 'initialize',
              params: { clientInfo: { name: 'triumvir-host', title: 'Triumvir Host', version: '0.1.0' } },
            }) + '\n',
          );
        },
      );
      const q = parseCodexWindows(
        [
          result?.rateLimits?.primary as { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null },
          result?.rateLimits?.secondary as { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null },
        ],
        Date.now(),
        false,
      );
      if (q.ok) return q;
    } catch {
      // 回退到 rollout 日志
    }
  }

  try {
    const dir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const files: Array<{ path: string; mtime: number }> = [];
    for (const e of entries) {
      if (!e.isFile() || !/^rollout-.*\.jsonl$/.test(e.name)) continue;
      const p = join(e.parentPath, e.name);
      const st = await stat(p).catch(() => undefined);
      if (st) files.push({ path: p, mtime: st.mtimeMs });
    }
    files.sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(0, 5)) {
      const input = createReadStream(f.path, { encoding: 'utf8' });
      const rl = createInterface({ input, crlfDelay: Infinity });
      let found: AgentQuota | undefined;
      try {
        for await (const line of rl) {
          if (!line.includes('"rate_limits"')) continue;
          try {
            const rlData = JSON.parse(line)?.payload?.rate_limits;
            if (rlData && typeof rlData === 'object') {
              const parsed = parseCodexWindows(
                [rlData.primary, rlData.secondary].map((w) => ({
                  usedPercent: w?.used_percent,
                  windowDurationMins: w?.window_minutes,
                  resetsAt: w?.resets_at,
                })),
                Date.now(),
                true,
              );
              if (parsed.ok) found = parsed;
            }
          } catch {
            // 忽略
          }
        }
      } finally {
        rl.close();
        input.destroy();
      }
      if (found) return found;
    }
  } catch {
    // 忽略
  }

  return {
    agent: 'codex',
    ok: false,
    error: '获取失败。请在远程终端运行 codex login 后刷新。',
    fetchedAt: Date.now(),
  };
}

export async function remoteQuota(): Promise<QuotaMap> {
  const signal = AbortSignal.timeout(10_000);
  const [claude, codex] = await Promise.all([fetchRemoteClaudeQuota(signal), fetchRemoteCodexQuota(signal)]);
  return {
    claude,
    codex,
    antigravity: {
      agent: 'antigravity',
      ok: false,
      error: '远程设备不支持 Antigravity',
      fetchedAt: Date.now(),
    },
  };
}

function deriveAvailability(health: AgentHealth, quota?: AgentQuota): AgentAvailability {
  const agent = health.id;
  const label = AGENT_LABELS[agent];
  if (!health.installed) {
    return { agent, state: 'not-installed', detail: health.detail ?? `${label} 未安装` };
  }
  if (!health.loggedIn) {
    return { agent, state: 'not-logged-in', detail: health.detail ?? `${label} 未登录` };
  }
  if (quota?.ok) {
    const fiveExhausted = (quota.fiveHour?.usedPercent ?? 0) >= 100;
    const weeklyExhausted = (quota.weekly?.usedPercent ?? 0) >= 100;
    if (fiveExhausted || weeklyExhausted) {
      const resetsCandidates = [
        fiveExhausted ? quota.fiveHour?.resetsAt : undefined,
        weeklyExhausted ? quota.weekly?.resetsAt : undefined,
      ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
      const resetsAt = resetsCandidates.length ? Math.max(...resetsCandidates) : undefined;
      return {
        agent,
        state: 'quota-exhausted',
        detail: `${label} 额度已用完`,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
    }
  }
  return { agent, state: 'ready', detail: health.detail };
}

export async function remoteAvailability(): Promise<AvailabilityMap> {
  const [healthList, quotaMap] = await Promise.all([remoteHealth(), remoteQuota().catch(() => undefined)]);
  const byId = Object.fromEntries(healthList.map((h) => [h.id, h])) as Record<AgentId, AgentHealth>;
  return {
    claude: deriveAvailability(byId.claude, quotaMap?.claude),
    codex: deriveAvailability(byId.codex, quotaMap?.codex),
    antigravity: {
      agent: 'antigravity',
      state: 'not-installed',
      detail: '远程设备不支持 Antigravity',
    },
  };
}

// ---------- 远程 Agent 执行（Claude / Codex + 仅测试环境变量启用的 Echo Agent） ----------

export interface RemoteAgentRunHooks {
  signal: AbortSignal;
  requestPermission: (tool: string, input: Record<string, unknown>) => Promise<boolean>;
}

/** 仅在 TRIUMVIR_ENABLE_ECHO_AGENT=1 且 model='__echo__' 下启用的测试用假 Agent（不消耗真实额度） */
async function* runEchoAgent(
  runKey: string,
  task: TaskSpec,
  ctx: RemoteRunContextParams,
  hooks: RemoteAgentRunHooks,
): AsyncIterable<AgentEvent> {
  const sessionId = task.resumeSessionId || `echo-${runKey}`;
  yield { kind: 'session', sessionId };

  const sleepMatch = /\[SLEEP:(\d+)\]/.exec(task.prompt);
  if (sleepMatch) {
    const ms = Math.min(30_000, Math.max(0, Number(sleepMatch[1])));
    yield { kind: 'status', text: `echo sleeping ${ms}ms` };
    await sleep(ms, undefined, { signal: hooks.signal });
  }

  let permLine = '';
  if (task.prompt.includes('[ASK_PERM]')) {
    const allowed = await hooks.requestPermission('Bash', { command: 'echo perm-roundtrip-test' });
    permLine = `perm=${allowed ? 'allowed' : 'denied'}`;
    yield { kind: 'tool', name: 'Bash', detail: `echo perm-roundtrip-test (${permLine})` };
  }

  let mcpLine = '';
  if (task.prompt.includes('[FETCH_MCP]')) {
    const res = await fetch(ctx.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
      signal: hooks.signal,
    });
    const text = await res.text();
    mcpLine = `mcp_status=${res.status} body_len=${text.length} has_context_list=${text.includes('context_list')}`;
    yield { kind: 'tool', name: 'hub.tools_list', detail: mcpLine };
  }

  const output = [`echo: ${task.prompt}`, `cwd=${task.cwd}`, permLine, mcpLine].filter(Boolean).join(' | ');
  yield { kind: 'text', text: output };
  yield { kind: 'done', output, sessionId };
}

function summarizeInput(input: unknown): string {
  const s = JSON.stringify(input);
  return s.length > 160 ? s.slice(0, 160) + '…' : s;
}

export async function* runRemoteAgent(
  runKey: string,
  agent: AgentId,
  task: TaskSpec,
  ctx: RemoteRunContextParams,
  hooks: RemoteAgentRunHooks,
): AsyncIterable<AgentEvent> {
  const normalizedTask: TaskSpec = { ...task, cwd: normalizeRemoteInputPath(task.cwd) };

  if (normalizedTask.model === '__echo__') {
    if (process.env.TRIUMVIR_ENABLE_ECHO_AGENT !== '1') {
      throw new Error('测试模式 Echo Agent 未启用（仅限隔离测试环境）');
    }
    yield* runEchoAgent(runKey, normalizedTask, ctx, hooks);
    return;
  }

  if (agent === 'antigravity') {
    throw new Error('远程设备不支持 Antigravity');
  }

  if (agent === 'claude') {
    const loaded = await loadExternalSdk<typeof import('@anthropic-ai/claude-agent-sdk')>('@anthropic-ai/claude-agent-sdk');
    if (!loaded.ok) throw new Error(`远程主机加载 Claude SDK 失败：${loaded.error}`);
    const sdk = loaded.mod;

    const abortController = new AbortController();
    const onAbort = (): void => abortController.abort();
    if (hooks.signal.aborted) {
      abortController.abort();
      throw new Error('已取消');
    }
    hooks.signal.addEventListener('abort', onAbort, { once: true });

    const permOpts =
      normalizedTask.readOnly || ctx.permissionMode === 'ask'
        ? { permissionMode: 'default' as const }
        : ctx.permissionMode === 'full'
          ? { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true }
          : { permissionMode: 'acceptEdits' as const };

    const q = sdk.query({
      prompt: (ctx.skipPreamble ? '' : collaborationPreamble('claude', normalizedTask.readOnly)) + normalizedTask.prompt,
      options: {
        cwd: normalizedTask.cwd,
        resume: normalizedTask.resumeSessionId,
        model: normalizedTask.model,
        effort: normalizedTask.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
        ...permOpts,
        allowedTools: ['mcp__hub', 'mcp__team', 'Read', 'Glob', 'Grep'],
        disallowedTools: normalizedTask.readOnly ? ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'] : undefined,
        canUseTool: async (toolName, input) => {
          const ok = ctx.hasPermissionHandler ? await hooks.requestPermission(toolName, input) : false;
          return ok
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: ctx.hasPermissionHandler ? '用户拒绝了这次操作' : '无界面运行，未获批准' };
        },
        abortController,
        settingSources: ['user', 'project'],
        systemPrompt: { type: 'preset', preset: 'claude_code', append: ctx.systemPromptAppend },
        mcpServers: {
          hub: { type: 'http', url: ctx.mcpUrl, alwaysLoad: true },
          ...(ctx.teamMcpUrl
            ? { team: { type: 'http', url: ctx.teamMcpUrl, alwaysLoad: true, timeout: TEAM_MCP_TIMEOUT_MS } }
            : {}),
        },
      },
    });

    try {
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          yield { kind: 'session', sessionId: msg.session_id };
        } else if (msg.type === 'assistant') {
          if (msg.error === 'authentication_failed') throw new Error(CLAUDE_LOGIN_ERROR);
          for (const block of msg.message.content) {
            if (block.type === 'text' && block.text.trim()) yield { kind: 'text', text: block.text };
            else if (block.type === 'tool_use') {
              yield { kind: 'tool', name: block.name, detail: summarizeInput(block.input) };
            }
          }
        } else if (msg.type === 'result') {
          if (msg.subtype === 'success') {
            yield { kind: 'done', output: msg.result, sessionId: msg.session_id };
          } else {
            throw new Error(`Claude 执行失败：${msg.subtype}`);
          }
        }
      }
    } finally {
      hooks.signal.removeEventListener('abort', onAbort);
      q.close();
    }
    return;
  }

  // Codex（与本机 CodexAdapter 对齐：非交互 SDK 通过 sandboxMode 映射权限模式，不走逐条 perm.ask）
  const loaded = await loadExternalSdk<typeof import('@openai/codex-sdk')>('@openai/codex-sdk');
  if (!loaded.ok) throw new Error(`远程主机加载 Codex SDK 失败：${loaded.error}`);
  const sdk = loaded.mod;
  const mcpServers: Record<string, { url: string; default_tools_approval_mode: 'approve'; tool_timeout_sec?: number }> = {
    hub: { url: ctx.mcpUrl, default_tools_approval_mode: 'approve' },
  };
  if (ctx.teamMcpUrl) {
    mcpServers.team = {
      url: ctx.teamMcpUrl,
      default_tools_approval_mode: 'approve',
      tool_timeout_sec: TEAM_MCP_TIMEOUT_SEC,
    };
  }
  const codex = new sdk.Codex({
    config: {
      mcp_servers: mcpServers,
      sandbox_workspace_write: { network_access: ctx.permissionMode !== 'ask' },
    },
  });
  const opts = {
    workingDirectory: normalizedTask.cwd,
    skipGitRepoCheck: true,
    model: normalizedTask.model,
    modelReasoningEffort: normalizedTask.effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined,
    sandboxMode: (normalizedTask.readOnly
      ? 'read-only'
      : ctx.permissionMode === 'full'
        ? 'danger-full-access'
        : 'workspace-write') as 'read-only' | 'workspace-write' | 'danger-full-access',
    approvalPolicy: 'never' as const,
  };
  const thread = normalizedTask.resumeSessionId
    ? codex.resumeThread(normalizedTask.resumeSessionId, opts)
    : codex.startThread(opts);

  const prefix = ctx.systemPromptAppend
    ? `${ctx.systemPromptAppend}\n\n---\n\n`
    : ctx.skipPreamble
      ? ''
      : collaborationPreamble('codex', normalizedTask.readOnly);

  const { events } = await thread.runStreamed(prefix + normalizedTask.prompt, { signal: hooks.signal });
  let threadId: string | undefined;
  let lastMessage = '';
  for await (const ev of events) {
    switch (ev.type) {
      case 'thread.started':
        threadId = ev.thread_id;
        yield { kind: 'session', sessionId: ev.thread_id };
        break;
      case 'item.completed': {
        const item = ev.item;
        if (item.type === 'agent_message') {
          lastMessage = item.text;
          yield { kind: 'text', text: item.text };
        } else if (item.type === 'command_execution') {
          yield { kind: 'tool', name: 'shell', detail: item.command };
        } else if (item.type === 'file_change') {
          yield { kind: 'tool', name: 'edit', detail: item.changes.map((c) => c.path).join(', ') };
        } else if (item.type === 'mcp_tool_call') {
          yield { kind: 'tool', name: `${item.server}.${item.tool}` };
        } else if (item.type === 'error') {
          if (!/^Under-development features enabled/i.test(item.message)) {
            yield { kind: 'error', text: item.message };
          }
        }
        break;
      }
      case 'turn.failed':
        throw new Error(`Codex 执行失败：${ev.error.message}`);
      case 'error':
        throw new Error(`Codex 错误：${ev.message}`);
    }
  }
  yield { kind: 'done', output: lastMessage, sessionId: threadId ?? thread.id ?? undefined };
}
