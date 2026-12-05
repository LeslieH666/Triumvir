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
import { Section, Segmented } from '../ui';
import { AgentAvatar } from './AgentAvatar';

const ROLES: Role[] = ['frontend', 'backend', 'review'];
const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

/**
 * 配置页：团队分工。总负责人固定为 Claude（与你对接、分派、终审、汇报），
 * 前端 / 后端 / 审查与文案三项可以手动指定，也可以交给系统判定。
 */
export function RolePanel({ workspace }: { workspace: string }): React.JSX.Element {
  const { roles } = useAgentStore();
  const [project, setProject] = useState<{ roles: RoleAssignment; scores?: RoleScores; at: number } | null>(null);
  useEffect(() => {
    void window.hub.projectRoles(workspace).then(setProject);
  }, [workspace, roles.mode]);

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
    <Section title="分工">
      <Segmented<RoleMode>
        stretch
        value={roles.mode}
        onChange={(mode) => void setRoleSettings({ ...roles, mode })}
        options={[
          { value: 'auto', label: '系统判定' },
          { value: 'manual', label: '手动指定' },
        ]}
      />
      <div className="role-rows">
        <div className="role-row is-fixed" title="与你对接、方案与分派、终审、汇报">
          <span className="role-name">总负责人</span>
          <span className="role-agent">
            <AgentAvatar agent="claude" size="sm" /> Claude
          </span>
        </div>
        {ROLES.map((r) => (
          <div key={r} className="role-row" title={ROLE_DESCRIPTIONS[r]}>
            <span className="role-name">{ROLE_LABELS[r]}</span>
            {roles.mode === 'manual' ? (
              <select value={shown[r]} onChange={(e) => assign(r, e.target.value as AgentId)}>
                {AGENTS.map((a) => (
                  <option key={a} value={a}>
                    {AGENT_LABELS[a]}
                  </option>
                ))}
              </select>
            ) : (
              <span className="role-agent">
                <AgentAvatar agent={shown[r]} size="sm" /> {AGENT_LABELS[shown[r]]}
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="muted small role-note">
        {roles.mode === 'manual'
          ? '新对话和后续消息按此分工执行。'
          : project
            ? `当前项目沿用 ${new Date(project.at).toLocaleDateString('zh-CN')} 的方案评审结果。遇到前后端兼有的新需求，Claude 会再次发起评审。`
            : '暂无依据，使用默认分工。遇到前后端兼有的较大需求时，Claude 会发起方案评审：三家各出方案、互相盲评，按得分分工。'}
      </div>
    </Section>
  );
}
