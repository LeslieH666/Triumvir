import type { AgentQuota, QuotaGroup } from '@shared/types';
import { discover, languageServerCall } from '../agents/antigravity';
import { geminiModels } from '../agents/models';

interface AntigravityQuotaResponse {
  response?: {
    groups?: {
      displayName: string;
      description?: string;
      buckets?: { window: string; remainingFraction?: number | null; resetTime?: string }[];
    }[];
  };
}

export function parseAntigravityQuota(
  data: AntigravityQuotaResponse | null,
  modelLabel: string | undefined,
  fetchedAt: number,
): AgentQuota {
  const noData: AgentQuota = { agent: 'antigravity', ok: false, error: '暂无数据，请在 Antigravity 登录后刷新', fetchedAt };
  const source = data?.response?.groups;
  if (!Array.isArray(source) || !source.length) return noData;
  const groups = source.map(({ displayName, buckets }): QuotaGroup => {
    const group: QuotaGroup = { name: displayName };
    for (const bucket of buckets ?? []) {
      const { window, resetTime, remainingFraction: fraction } = bucket;
      // Proto3 JSON 会省略 0。缺少剩余额度但有重置时间时推断额度已用尽，两者都缺少时按满额处理。
      const remainingFraction = typeof fraction === 'number' ? fraction : resetTime ? 0 : 1;
      if ((window !== '5h' && window !== 'weekly') || !Number.isFinite(remainingFraction)) continue;
      const resetsAt = resetTime ? Date.parse(resetTime) : NaN;
      group[window === '5h' ? 'fiveHour' : 'weekly'] = {
        usedPercent: Math.min(100, Math.max(0, (1 - remainingFraction) * 100)),
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      };
    }
    return group;
  });
  const normalizedLabel = modelLabel?.trim().toLowerCase();
  const activeIndex = normalizedLabel ? source.findIndex(({ description }) =>
    description?.replace(/^Models within this group:\s*/i, '').split(',')
      .some((model) => model.trim().toLowerCase() === normalizedLabel),
  ) : -1;
  const preferredGroup = groups.find(({ name }) => /gemini/i.test(name));
  const { name: activeGroup, fiveHour, weekly } = groups[activeIndex] ?? preferredGroup ?? groups[0];
  if (!fiveHour && !weekly) return noData;
  return { agent: 'antigravity', ok: true, groups, activeGroup, fiveHour, weekly, fetchedAt };
}

export async function fetchAntigravityQuota(model: string | undefined, signal: AbortSignal): Promise<AgentQuota> {
  try {
    const endpoint = await discover(signal);
    if ('error' in endpoint) throw new Error(endpoint.error);
    const [response, models] = await Promise.all([
      languageServerCall<AntigravityQuotaResponse>('RetrieveUserQuotaSummary', {}, signal, endpoint),
      model ? geminiModels(signal, endpoint) : [],
    ]);
    const selected = models.find((option) => option.value === model || option.efforts?.some((e) => e.modelId === model));
    return parseAntigravityQuota(response, selected?.label ?? model, Date.now());
  } catch (err) {
    signal.throwIfAborted();
    const offline = (err instanceof TypeError && err.message === 'fetch failed') ||
      (err instanceof Error && err.message.startsWith('未检测到正在运行的 Antigravity'));
    return {
      agent: 'antigravity', ok: false, error: offline ? 'Antigravity 未运行，请打开后刷新' : '查询失败，请检查 Antigravity 后刷新',
      fetchedAt: Date.now(),
    };
  }
}
