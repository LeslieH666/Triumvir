import type { ContextEntry } from './types';

/**
 * 共享上下文的额度：每个 Agent 开工前会读取共享上下文，内容过多会挤占它们自己的上下文窗口。
 * 因此给共享上下文设一个总量上限（按 token 估算），超出时提醒 Agent 精简。
 */
export const CONTEXT_BUDGET_TOKENS = 32_000;
/** 项目层共享上下文额度：会进入同一项目的每个对话，保持更精简 */
export const PROJECT_CONTEXT_BUDGET_TOKENS = 16_000;

/** 粗略估算 token 数：中日韩字符约 1 token/字，其余约 4 字符/token */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) if (/[　-鿿가-힯＀-￯]/.test(ch)) cjk++;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

export interface ContextUsage {
  entries: number;
  chars: number;
  tokens: number;
  budget: number;
  remaining: number;
  /** 0–1 */
  ratio: number;
}

export function contextUsage(list: ContextEntry[], budget: number = CONTEXT_BUDGET_TOKENS): ContextUsage {
  const chars = list.reduce((n, e) => n + e.key.length + e.value.length, 0);
  const tokens = list.reduce((n, e) => n + estimateTokens(e.key) + estimateTokens(e.value), 0);
  return {
    entries: list.length,
    chars,
    tokens,
    budget,
    remaining: Math.max(0, budget - tokens),
    ratio: tokens / budget,
  };
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

/** 给 Agent 看的额度说明 */
export function usageNote(
  list: ContextEntry[],
  budget: number = CONTEXT_BUDGET_TOKENS,
  label = '共享上下文',
): string {
  const u = contextUsage(list, budget);
  const base = `${label}：${u.entries} 条，约 ${formatTokens(u.tokens)} / ${formatTokens(u.budget)} tokens，剩余约 ${formatTokens(u.remaining)}。`;
  if (u.ratio >= 1) return `${base}⚠️ 已超出额度：请精简或合并条目（只保留约定、决策和产出摘要，不要写入完整代码或日志）。`;
  if (u.ratio >= 0.8) return `${base}接近额度上限，请保持条目精简。`;
  return base;
}
