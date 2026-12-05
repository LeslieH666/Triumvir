import { AGENT_LABELS, type AgentId } from '@shared/types';
import { useAgentStore } from '../agentStore';

/** Agent 头像：优先使用本机应用图标，取不到时显示首字母色块 */
export function AgentAvatar({
  agent,
  size = 'md',
}: {
  agent?: AgentId;
  size?: 'sm' | 'md' | 'lg';
}): React.JSX.Element {
  const { icons } = useAgentStore();
  const icon = agent ? icons[agent] : undefined;
  const cls = `avatar avatar-${size} kind-${agent ?? 'human'}`;
  return icon ? (
    <img className={`${cls} has-icon`} src={icon} alt={AGENT_LABELS[agent!]} draggable={false} />
  ) : (
    <span className={cls}>{agent ? AGENT_LABELS[agent][0] : '人'}</span>
  );
}
