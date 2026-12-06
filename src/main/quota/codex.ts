import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentQuota, QuotaGroup } from '@shared/types';
import { locateCli } from '../agents/cliLocator';

interface CodexWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface RolloutWindow {
  used_percent?: number;
  window_minutes?: number | null;
  resets_at?: number | null;
}

interface RateLimits<T> {
  primary?: T | null;
  secondary?: T | null;
}

function parseWindows(windows: (CodexWindow | null | undefined)[], fetchedAt: number, stale: boolean): AgentQuota {
  const quota: Pick<QuotaGroup, 'fiveHour' | 'weekly'> = {};
  for (const window of windows) {
    const minutes = window?.windowDurationMins;
    const used = window?.usedPercent;
    if ((minutes !== 300 && minutes !== 10080) || typeof used !== 'number' || !Number.isFinite(used)) continue;
    const resetsAt = (window?.resetsAt ?? NaN) * 1000;
    quota[minutes === 300 ? 'fiveHour' : 'weekly'] = {
      usedPercent: Math.min(100, Math.max(0, used)),
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
    };
  }
  if (!quota.fiveHour && !quota.weekly) {
    return { agent: 'codex', ok: false, error: '暂无数据，请使用后点击刷新', fetchedAt };
  }
  return { agent: 'codex', ok: true, ...quota, ...(stale ? { stale: true } : {}), fetchedAt };
}

export function parseCodexQuota(
  result: { rateLimits?: RateLimits<CodexWindow> | null } | null,
  fetchedAt: number,
): AgentQuota {
  return parseWindows([result?.rateLimits?.primary, result?.rateLimits?.secondary], fetchedAt, false);
}

export function parseCodexRolloutQuota(limits: RateLimits<RolloutWindow> | null, fetchedAt: number): AgentQuota {
  return parseWindows([limits?.primary, limits?.secondary].map((window) => ({
    usedPercent: window?.used_percent,
    windowDurationMins: window?.window_minutes,
    resetsAt: window?.resets_at,
  })), fetchedAt, true);
}

async function readAppServer(bin: string, signal: AbortSignal): Promise<Parameters<typeof parseCodexQuota>[0]> {
  signal.throwIfAborted();
  const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = new Promise<void>((resolve) => child.once('close', resolve));
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('Codex 额度查询失败'));
      const abort = () => {
        child.kill('SIGKILL');
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void closed.then(() => {
        signal.removeEventListener('abort', abort);
        fail();
      });
      child.on('error', fail);
      child.stdin.on('error', fail);
      lines.on('error', fail);

      const send = (request: object) => child.stdin.write(JSON.stringify(request) + '\n');
      lines.on('line', (line) => {
        try {
          const message = JSON.parse(line);
          if (message?.id === 1 && message.result) {
            send({ method: 'initialized' });
            send({ id: 2, method: 'account/rateLimits/read' });
          } else if (message?.id === 2 && message.result) {
            resolve(message.result);
          } else if (message?.id === 1 || message?.id === 2) {
            fail();
          }
        } catch {
          // 忽略非 JSON 输出。
        }
      });
      send({
        id: 1, method: 'initialize',
        params: { clientInfo: { name: 'triumvir', title: 'Triumvir', version: '0.1.0' } },
      });
    });
  } finally {
    lines.close();
    child.stdin.end();
    // 只为本次查询启动。显式终止并等待退出，覆盖响应、异常和超时。
    child.kill('SIGKILL');
    await closed;
  }
}

async function readRolloutQuota(path: string, signal: AbortSignal): Promise<AgentQuota | undefined> {
  let quota: AgentQuota | undefined;
  const input = createReadStream(path, { encoding: 'utf8', signal });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal.throwIfAborted();
      if (!line.includes('"rate_limits"')) continue;
      try {
        const snapshot = JSON.parse(line)?.payload?.rate_limits;
        if (snapshot && typeof snapshot === 'object') {
          const parsed = parseCodexRolloutQuota(snapshot, Date.now());
          if (parsed.ok) quota = parsed;
        }
      } catch {
        // 活跃会话的末行可能尚未完全写入。
      }
    }
    return quota;
  } finally {
    lines.close();
    input.destroy();
  }
}

async function readLatestRollout(signal: AbortSignal): Promise<AgentQuota | undefined> {
  const dir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files: { path: string; mtime: number }[] = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const info = await stat(path).catch(() => undefined);
    if (info) files.push({ path, mtime: info.mtimeMs });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  for (const { path } of files.slice(0, 5)) {
    signal.throwIfAborted();
    // 最近的会话可能尚未记录额度，或已在扫描后被移除。
    const quota = await readRolloutQuota(path, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (quota) return quota;
  }
}

export async function fetchCodexQuota(signal: AbortSignal): Promise<AgentQuota> {
  const bin = (await locateCli('codex')).found?.path ?? null;
  if (bin) {
    try {
      // 给日志回退留出时间，整家查询仍受外层 10 秒上限限制。
      const result = await readAppServer(bin, AbortSignal.any([signal, AbortSignal.timeout(7500)]));
      const quota = parseCodexQuota(result, Date.now());
      if (quota.ok) return quota;
    } catch {
      // 实时查询不可用时回退到最近的本地会话。
    }
  }
  signal.throwIfAborted();
  try {
    const quota = await readLatestRollout(signal);
    if (quota) return quota;
  } catch {
    signal.throwIfAborted();
  }
  return {
    agent: 'codex', ok: false,
    error: bin ? '获取失败，请在终端运行 codex login 后刷新' : '本机找不到 Codex。请先安装，或在左侧 Agent 面板选择已有路径。',
    fetchedAt: Date.now(),
  };
}
