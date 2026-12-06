import type { ReactNode } from 'react';
import {
  AGENT_LABELS,
  ROLE_LABELS,
  type AgentAvailability,
  type AgentId,
  type AvailabilityMap,
  type Role,
  type RoleAssignment,
  type RoleSettings,
} from '@shared/types';
import { Icon, type IconName } from '../ui';
import { availabilityReason } from '../availabilityStore';

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const ROLES: Role[] = ['frontend', 'backend', 'review'];

export interface RoleIssue {
  role: Role;
  agent: AgentId;
  avail: AgentAvailability;
}

export interface AvailabilityGate {
  /** 没有任何可用成员：禁止发送，值为原因 */
  blocked: string | null;
  /** 手动分工中指派给不可用成员的职责 */
  issues: RoleIssue[];
  /** 「这次换成」后的完整分工；没有可替换的成员时为 null */
  swap: RoleAssignment | null;
  /** 只含被替换职责的临时分工（随这条消息作为 ChatSendOptions.roleOverride 发送） */
  override: Partial<RoleAssignment> | null;
  /** 替换说明，如“Codex” 或 “前端 → Claude，后端 → Codex” */
  swapLabel: string;
  /** 用于「仍然发送」确认后不再重复提示：问题变化时签名随之变化 */
  signature: string;
}

const conflicts = (role: Role, agent: AgentId, a: RoleAssignment): boolean =>
  (role === 'frontend' && a.backend === agent) ||
  (role === 'backend' && (a.frontend === agent || a.review === agent)) ||
  (role === 'review' && a.backend === agent);

/** 根据可用性和分工设置，判断发送前是否需要提示（纯函数） */
export function computeGate(map: AvailabilityMap | null, roles: RoleSettings): AvailabilityGate {
  const none: AvailabilityGate = { blocked: null, issues: [], swap: null, override: null, swapLabel: '', signature: '' };
  if (!map) return none;
  const ready = AGENTS.filter((a) => !map[a] || map[a].state === 'ready');
  if (ready.length === 0) {
    const why = AGENTS.map((a) => availabilityReason(map[a])).join('；');
    return { ...none, blocked: `没有可用成员。请处理以下状态后再发送（${why}）` };
  }
  // 统筹只能由 Claude 或 Codex 担任
  if (!ready.includes('claude') && !ready.includes('codex')) {
    return {
      ...none,
      blocked: `Claude 和 Codex 都不可用，没有成员能担任统筹，暂时无法开始（${availabilityReason(map.claude)}；${availabilityReason(map.codex)}）`,
    };
  }
  if (roles.mode !== 'manual') return none;
  const issues = ROLES.flatMap((role) => {
    const agent = roles.manual[role];
    const avail = map[agent];
    return avail && avail.state !== 'ready' ? [{ role, agent, avail }] : [];
  });
  if (!issues.length) return none;

  // 逐个职责找替代：优先不违反“前后端分开、审查不由后端自己做”的可用成员
  const next: RoleAssignment = { ...roles.manual };
  for (const { role } of issues) {
    next[role] = ready.find((c) => !conflicts(role, c, next)) ?? ready[0];
  }
  const targets = [...new Set(issues.map((i) => next[i.role]))];
  const swapLabel =
    targets.length === 1 ? AGENT_LABELS[targets[0]] : issues.map((i) => `${ROLE_LABELS[i.role]} → ${AGENT_LABELS[next[i.role]]}`).join('，');
  return {
    blocked: null,
    issues,
    swap: next,
    override: Object.fromEntries(issues.map((i) => [i.role, next[i.role]])) as Partial<RoleAssignment>,
    swapLabel,
    signature: issues.map((i) => `${i.role}:${i.agent}:${i.avail.state}`).join('|'),
  };
}

/** 一句话说明手动分工中的问题，如“你指定的后端负责人 Gemini 当前未运行” */
export function describeIssues(issues: RoleIssue[]): string {
  const byAgent = new Map<AgentId, RoleIssue[]>();
  for (const i of issues) byAgent.set(i.agent, [...(byAgent.get(i.agent) ?? []), i]);
  return [...byAgent.values()]
    .map((list) => `你指定的${list.map((i) => ROLE_LABELS[i.role]).join('、')}负责人 ${availabilityReason(list[0].avail)}`)
    .join('；');
}

/** 输入框上方的提示条 */
export function AvailabilityNotice({
  tone = 'warn',
  icon = 'alert',
  children,
  actions,
}: {
  tone?: 'warn' | 'danger' | 'neutral';
  icon?: IconName;
  children: ReactNode;
  actions?: ReactNode;
}): React.JSX.Element {
  return (
    <div role="status" className={`composer-notice ui-tone-${tone}`}>
      <Icon name={icon} size={14} />
      <div className="composer-notice-body">{children}</div>
      {actions && <div className="composer-notice-actions">{actions}</div>}
    </div>
  );
}
