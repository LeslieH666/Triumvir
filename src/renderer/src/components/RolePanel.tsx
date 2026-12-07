import { useEffect, useState } from 'react';
import {
  AGENT_LABELS,
  DEFAULT_ROLES,
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  type AgentId,
  type Role,
  type RoleAssignment,
  type RoleMode,
  type RoleScores,
} from '@shared/types';
import { setRoleSettings, useAgentStore } from '../agentStore';
import { availabilityShort, expectedLead, useAvailability } from '../availabilityStore';
import { Section, Segmented } from '../ui';
import { AgentAvatar } from './AgentAvatar';

const ROLES: Role[] = ['frontend', 'backend', 'review'];
const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

/**
 * 配置页：团队分工。统筹默认是 Claude，Claude 不可用时由 Codex 接任；
 * 前端 / 后端 / 审查与文案三项可以手动指定，也可以交给自动分工。
 */
export function RolePanel({
  workspace,
  lead: currentLead,
}: {
  workspace: string;
  /** 正在查看的对话本轮的统筹（来自 roles-assigned）；未开始对话时不传 */
  lead?: AgentId;
}): React.JSX.Element {
  const { roles } = useAgentStore();
  const { map } = useAvailability();
  const why = (a: AgentId): string => availabilityShort(map?.[a]);
  const [project, setProject] = useState<{ roles: RoleAssignment; scores?: RoleScores; at: number } | null>(null);
  useEffect(() => {
    if (!workspace) return setProject(null);
    void window.hub.projectRoles(workspace).then(setProject);
  }, [workspace, roles.mode]);

  // 对话开始后按该对话的统筹显示；未开始时按可用性推断谁将担任
  const lead: AgentId | null = currentLead ?? expectedLead(map);
  const shown: RoleAssignment = roles.mode === 'manual' ? roles.manual : (project?.roles ?? DEFAULT_ROLES);

  // 手动指定时保持三人三职：把某个职责交给 A，原本由 A 承担的职责换给原负责人
  const assign = (role: Role, agent: AgentId): void => {
    const next = { ...roles.manual };
    const swapped = ROLES.find((r) => next[r] === agent);
    if (swapped) next[swapped] = next[role];
    next[role] = agent;
    void setRoleSettings({ ...roles, manual: next });
  };

  return (
    <Section title="团队分工">
      <Segmented<RoleMode>
        stretch
        value={roles.mode}
        onChange={(mode) => void setRoleSettings({ ...roles, mode })}
        options={[
          { value: 'auto', label: '自动分工' },
          { value: 'manual', label: '手动指定' },
        ]}
      />
      <div className="role-rows">
        <div className="role-row is-fixed" title="负责沟通、分派、验收和汇报">
          <span className="role-name">统筹</span>
          {lead ? (
            <>
              <span className={`role-agent ${why(lead) ? 'is-unavailable' : ''}`} title={map?.[lead]?.detail}>
                <AgentAvatar agent={lead} size="sm" /> {AGENT_LABELS[lead]}
              </span>
              {why(lead) ? (
                <span className="role-why">{why(lead)}</span>
              ) : (
                !currentLead && lead !== 'claude' && <span className="role-why">Claude {why('claude')}，由 Codex 接任</span>
              )}
            </>
          ) : (
            <>
              <span className="role-agent is-unavailable" title={`${map?.claude.detail ?? ''} ${map?.codex.detail ?? ''}`}>
                暂无
              </span>
              <span className="role-why">Claude、Codex 都不可用，无法开始对话</span>
            </>
          )}
        </div>
        {ROLES.map((r) => (
          <div key={r} className="role-row" title={ROLE_DESCRIPTIONS[r]}>
            <span className="role-name">{ROLE_LABELS[r]}</span>
            {roles.mode === 'manual' ? (
              <select
                className={why(shown[r]) ? 'is-unavailable' : ''}
                value={shown[r]}
                title={map?.[shown[r]]?.detail}
                onChange={(e) => assign(r, e.target.value as AgentId)}
              >
                {AGENTS.map((a) => (
                  <option key={a} value={a}>
                    {AGENT_LABELS[a]}
                    {why(a) ? `（${why(a)}）` : ''}
                  </option>
                ))}
              </select>
            ) : (
              <>
                <span className={`role-agent ${why(shown[r]) ? 'is-unavailable' : ''}`} title={map?.[shown[r]]?.detail}>
                  <AgentAvatar agent={shown[r]} size="sm" /> {AGENT_LABELS[shown[r]]}
                </span>
                {why(shown[r]) && <span className="role-why">{why(shown[r])}</span>}
              </>
            )}
          </div>
        ))}
      </div>
      <div className="muted small role-note">
        {roles.mode === 'auto' && map && AGENTS.some((a) => why(a))
          ? `${AGENTS.filter((a) => why(a)).map((a) => `${AGENT_LABELS[a]}${why(a)}`).join('、')}：发送时会按可用成员调整分工。`
          : ''}
        {roles.mode === 'manual'
          ? '这套分工用于新对话和后续消息。'
          : project
            ? `当前项目沿用 ${new Date(project.at).toLocaleDateString('zh-CN')} 的方案评审结果。涉及前后端的新需求可能再次评审。`
            : '当前使用默认分工。涉及前后端的较大需求可由成员提出方案，再按盲评得分分工。'}
      </div>
    </Section>
  );
}
