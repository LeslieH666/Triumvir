import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import type { AgentId, AgentQuota, QuotaMap } from '@shared/types';
import { fetchAntigravityQuota } from './antigravity';
import { fetchClaudeQuota } from './claude';
import { fetchCodexQuota } from './codex';

const CACHE_MS = 60_000;
const POLL_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
const LABELS: Record<AgentId, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini' };

type FetchQuota = (signal: AbortSignal) => Promise<AgentQuota>;

function quotaValues(quota: AgentQuota): Omit<AgentQuota, 'fetchedAt'> {
  const { fetchedAt: _fetchedAt, ...values } = quota;
  return values;
}

async function bounded(signal: AbortSignal, fetchQuota: FetchQuota): Promise<AgentQuota> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), TIMEOUT_MS);
  const combined = AbortSignal.any([signal, deadline.signal]);
  let onAbort: (() => void) | undefined;
  try {
    combined.throwIfAborted();
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(combined.reason);
      combined.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([cancelled, Promise.resolve().then(() => fetchQuota(combined))]);
  } finally {
    clearTimeout(timer);
    if (onAbort) combined.removeEventListener('abort', onAbort);
  }
}

function settledQuota(agent: AgentId, result: PromiseSettledResult<AgentQuota>): AgentQuota {
  if (result.status === 'fulfilled') return result.value;
  const timeout = result.reason instanceof Error && ['AbortError', 'TimeoutError'].includes(result.reason.name);
  return { agent, ok: false, error: `${LABELS[agent]} 查询${timeout ? '超时' : '失败'}，请稍后刷新`, fetchedAt: Date.now() };
}

/** 共享同一批查询，定时刷新和 IPC 都复用最近的快照。 */
export class QuotaService extends EventEmitter<{ change: [QuotaMap] }> {
  private readonly lifetime = new AbortController();
  private cache?: { value: QuotaMap; at: number };
  private pending?: Promise<QuotaMap>;
  private poll?: ReturnType<typeof setInterval>;

  constructor(private readonly antigravityModel: () => string | undefined) {
    super();
  }

  start(): void {
    if (this.poll || this.lifetime.signal.aborted) return;
    this.poll = setInterval(() => void this.get(true), POLL_MS);
    void this.get();
  }

  stop(): void {
    clearInterval(this.poll);
    this.lifetime.abort();
  }

  get(refresh = false): Promise<QuotaMap> {
    if (!refresh && this.cache && Date.now() - this.cache.at < CACHE_MS) return Promise.resolve(this.cache.value);
    if (this.pending) return this.pending;
    this.pending = this.fetchAll().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  /** 设置改变或流程完成时，确保读取发生在已开始的查询之后。 */
  async refreshAfterPending(): Promise<void> {
    await this.pending;
    if (!this.lifetime.signal.aborted) await this.get(true);
  }

  private async fetchAll(): Promise<QuotaMap> {
    const signal = this.lifetime.signal;
    const [claude, codex, antigravity] = await Promise.allSettled([
      bounded(signal, fetchClaudeQuota),
      bounded(signal, fetchCodexQuota),
      bounded(signal, (querySignal) => fetchAntigravityQuota(this.antigravityModel(), querySignal)),
    ]);
    const value: QuotaMap = {
      claude: settledQuota('claude', claude),
      codex: settledQuota('codex', codex),
      antigravity: settledQuota('antigravity', antigravity),
    };
    const previous = this.cache?.value;
    this.cache = { value, at: Date.now() };
    const changed = !previous || (Object.keys(value) as AgentId[]).some((agent) =>
      !isDeepStrictEqual(quotaValues(previous[agent]), quotaValues(value[agent])),
    );
    if (changed && !signal.aborted) this.emit('change', value);
    return value;
  }
}
