/**
 * 仅用于界面预览的分工重映射（欢迎语、输入框说明）。
 * 规则与 src/main/workflow/roles.ts 的 remapRoles 保持一致（docs/edge-cases.md §8.3）：
 * - 3 人可用：不变；手动分工：不替换（发送前另有提示），只在需要时换统筹
 * - 2 人可用（A、B）：A 前端、B 后端、审查 = A；优先保留原分工中仍可用成员的职责，其次按评审分数，再其次接近默认分工
 * - 只剩 Claude：Claude 包揽；只剩 Codex：Codex 担任统筹并包揽；没有 Claude / Codex：无法开始
 * 真正的分工以主进程发出的 roles-assigned 为准。
 */
import {
  AGENT_LABELS,
  AVAILABILITY_LABELS,
  DEFAULT_ROLES,
  type AgentId,
  type Availability,
  type AvailabilityMap,
  type Role,
  type RoleAssignment,
  type RoleScores,
} from '@shared/types';

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const ROLES: Role[] = ['frontend', 'backend', 'review'];

export type RolesPreview =
  | {
      ok: true;
      roles: RoleAssignment;
      lead: AgentId;
      /** 是否因成员不可用而调整过 */
      adjusted: boolean;
      unavailable: Partial<Record<AgentId, Availability>>;
      note?: string;
    }
  | { ok: false; error: string; unavailable: Partial<Record<AgentId, Availability>> };

export function previewRoles(
  base: RoleAssignment,
  source: 'default' | 'manual' | 'review' | 'project',
  availability: AvailabilityMap | null,
  scores?: RoleScores,
): RolesPreview {
  // 可用性未知时按原分工
  if (!availability) return { ok: true, roles: { ...base }, lead: 'claude', adjusted: false, unavailable: {} };
  const ready = (a: AgentId): boolean => !availability[a] || availability[a].state === 'ready';
  const available = AGENTS.filter(ready);
  const unavailable: Partial<Record<AgentId, Availability>> = {};
  for (const a of AGENTS) if (!ready(a)) unavailable[a] = availability[a].state;
  const summary = (Object.entries(unavailable) as [AgentId, Availability][])
    .map(([a, st]) => `${AGENT_LABELS[a]}（${AVAILABILITY_LABELS[st]}）`)
    .join('、');

  if (available.length === 0) return { ok: false, unavailable, error: `当前没有可用成员（${summary}）` };
  const lead: AgentId | null = available.includes('claude') ? 'claude' : available.includes('codex') ? 'codex' : null;
  if (!lead) return { ok: false, unavailable, error: `对话需要 Claude 或 Codex 担任统筹（当前不可用：${summary}）` };

  if (source === 'manual') {
    return {
      ok: true,
      roles: { ...base },
      lead,
      adjusted: false,
      unavailable,
      note: lead !== 'claude' ? `Claude ${AVAILABILITY_LABELS[availability.claude.state]}，本轮改由 ${AGENT_LABELS[lead]} 担任统筹` : undefined,
    };
  }

  if (available.length === 3) return { ok: true, roles: { ...base }, lead, adjusted: false, unavailable: {} };

  if (available.length === 2) {
    const [a, b] = available;
    let frontend: AgentId;
    let backend: AgentId;
    const feOk = available.includes(base.frontend);
    const beOk = available.includes(base.backend);
    if (feOk && beOk && base.frontend !== base.backend) {
      frontend = base.frontend;
      backend = base.backend;
    } else if (feOk && !beOk) {
      frontend = base.frontend;
      backend = frontend === a ? b : a;
    } else if (!feOk && beOk) {
      backend = base.backend;
      frontend = backend === a ? b : a;
    } else {
      ({ frontend, backend } = bestOfTwo(scores ?? {}, a, b));
    }
    const leadPart = lead !== 'claude' ? `由 ${AGENT_LABELS[lead]} 担任统筹，` : '';
    return {
      ok: true,
      roles: { frontend, backend, review: frontend },
      lead,
      adjusted: true,
      unavailable,
      note: `${summary}，${leadPart}本轮调整为 ${AGENT_LABELS[frontend]} 负责前端与审查、${AGENT_LABELS[backend]} 负责后端`,
    };
  }

  const solo = available[0];
  return {
    ok: true,
    roles: { frontend: solo, backend: solo, review: solo },
    lead,
    adjusted: true,
    unavailable,
    note:
      solo === 'claude'
        ? `${summary}，本轮仅 Claude 可用，承担前后端并以独立只读会话进行审查`
        : `${summary}，本轮由 Codex 担任统筹并承担全部职责`,
  };
}

/** 与 roles.ts bestAssignment 的 2 人分支相同：前端 + 后端得分最高，平分时接近默认分工 */
function bestOfTwo(scores: RoleScores, a: AgentId, b: AgentId): RoleAssignment {
  const candidates: RoleAssignment[] = [
    { frontend: a, backend: b, review: a },
    { frontend: b, backend: a, review: b },
  ];
  let best = candidates[0];
  let bestKey = -Infinity;
  for (const r of candidates) {
    const total = (scores[r.frontend]?.frontend ?? 0) + (scores[r.backend]?.backend ?? 0);
    const key = total * 10 + ROLES.filter((role) => r[role] === DEFAULT_ROLES[role]).length * 0.01;
    if (key > bestKey) {
      bestKey = key;
      best = r;
    }
  }
  return best;
}
