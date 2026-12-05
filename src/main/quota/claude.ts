import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentQuota, QuotaWindow } from '@shared/types';

const execFileP = promisify(execFile);
export const CLAUDE_LOGIN_ERROR = '未登录或已过期，请在终端运行 claude auth login';

interface ClaudeWindow {
  utilization?: number;
  resets_at?: string;
}

function parseWindow(value?: ClaudeWindow | null): QuotaWindow | undefined {
  if (typeof value?.utilization !== 'number' || !Number.isFinite(value.utilization)) return;
  const resetsAt = value.resets_at ? Date.parse(value.resets_at) : NaN;
  return {
    usedPercent: Math.min(100, Math.max(0, value.utilization)),
    ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
  };
}

export function parseClaudeQuota(
  response: { five_hour?: ClaudeWindow | null; seven_day?: ClaudeWindow | null } | null,
  fetchedAt: number,
): AgentQuota {
  const fiveHour = parseWindow(response?.five_hour);
  const weekly = parseWindow(response?.seven_day);
  if (!fiveHour && !weekly) return { agent: 'claude', ok: false, error: '暂无数据，请使用后点击刷新', fetchedAt };
  return { agent: 'claude', ok: true, fiveHour, weekly, fetchedAt };
}

function accessToken(json: string): string | undefined {
  const token: unknown = JSON.parse(json)?.claudeAiOauth?.accessToken;
  return typeof token === 'string' && token.trim() ? token : undefined;
}

export async function claudeToken(signal = AbortSignal.timeout(5000)): Promise<string | undefined> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileP('/usr/bin/security', [
        'find-generic-password', '-s', 'Claude Code-credentials', '-w',
      ], { signal, timeout: 3000, killSignal: 'SIGKILL' });
      const token = accessToken(stdout);
      if (token) return token;
    } catch {
      // 钥匙串不可用时读取本地凭据文件。
    }
  }
  signal.throwIfAborted();
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return accessToken(await readFile(join(configDir, '.credentials.json'), { encoding: 'utf8', signal }));
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export async function fetchClaudeQuota(signal: AbortSignal): Promise<AgentQuota> {
  const error = (message: string): AgentQuota => ({ agent: 'claude', ok: false, error: message, fetchedAt: Date.now() });
  try {
    const token = await claudeToken(signal);
    if (!token) return error(CLAUDE_LOGIN_ERROR);
    const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401) return error(CLAUDE_LOGIN_ERROR);
      if (response.status === 429) return error('查询过于频繁，请稍后点击刷新');
      return error('查询失败，请检查网络后刷新');
    }
    return parseClaudeQuota(await response.json(), Date.now());
  } catch {
    signal.throwIfAborted();
    return error('查询失败，请检查网络后刷新');
  }
}
