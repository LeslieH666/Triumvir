import { AGENT_LABELS, type AgentId } from '@shared/types';
import { useAvailability } from '../availabilityStore';
import { Button, Section, StatusDot } from '../ui';
import { AgentAvatar } from './AgentAvatar';
import { stateText } from './AgentPanel';
import { QuotaMeter } from './QuotaMeter';
import { RolePanel } from './RolePanel';

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

/** 右栏「团队」：当前项目分工 + 成员状态简表（完整信息在设置 › 成员） */
export function TeamPanel({
  workspace,
  lead,
  onDetails,
}: {
  workspace: string;
  lead?: AgentId;
  /** 打开设置 › 成员 */
  onDetails?(): void;
}): React.JSX.Element {
  return (
    <div className="team-panel">
      <MemberStatus onDetails={onDetails} />
      <RolePanel workspace={workspace} lead={lead} />
    </div>
  );
}

/** 成员状态：每人一行，头像 + 可用状态 + 剩余额度 */
export function MemberStatus({ onDetails }: { onDetails?(): void }): React.JSX.Element {
  const { map } = useAvailability();
  return (
    <Section
      title="成员状态"
      action={
        onDetails && (
          <Button variant="link" onClick={onDetails}>
            成员设置
          </Button>
        )
      }
    >
      <div className="member-rows">
        {AGENTS.map((id) => {
          const a = map?.[id];
          const ok = a?.state === 'ready';
          return (
            <div key={id} className={`member-row ${a && !ok ? 'is-unavailable' : ''}`} title={a?.detail}>
              <span className="agent-avatar-wrap">
                <AgentAvatar agent={id} size="sm" />
                <StatusDot tone={!a ? 'neutral' : ok ? 'ok' : 'warn'} />
              </span>
              <span className="member-name">{AGENT_LABELS[id]}</span>
              <span className="member-state">{a ? stateText(a, undefined, true) : '检测中'}</span>
              <QuotaMeter agent={id} variant="pill" />
            </div>
          );
        })}
      </div>
    </Section>
  );
}
