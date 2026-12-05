import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { AgentAvatar } from './AgentAvatar';
import { Icon, Pill, nodeTone } from '../ui';
import { AGENT_LABELS, type NodeRunState, type WorkflowNodeData } from '@shared/types';

export type FlowNodeData = WorkflowNodeData & { runState?: NodeRunState };

const STATE_LABEL: Record<NodeRunState, string> = {
  pending: '等待中',
  running: '运行中',
  waiting: '待确认',
  done: '完成',
  failed: '失败',
  skipped: '已跳过',
  interrupted: '已中断',
};

export function FlowNode({ data, type, selected }: NodeProps<Node<FlowNodeData>>): React.JSX.Element {
  const kind = type === 'human' ? 'human' : (data.agent ?? 'claude');
  return (
    <div className={`flow-node kind-${kind} ${data.runState ? `state-${data.runState}` : ''} ${selected ? 'selected' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="flow-node-head">
        {type === 'human' ? (
          <span className="flow-node-human">
            <Icon name="hand" size={12} />
          </span>
        ) : (
          <AgentAvatar agent={data.agent ?? 'claude'} size="sm" />
        )}
        <span className="flow-node-badge">{type === 'human' ? '人工确认' : AGENT_LABELS[data.agent ?? 'claude']}</span>
        {data.runState && <Pill tone={nodeTone(data.runState)}>{STATE_LABEL[data.runState]}</Pill>}
      </div>
      <div className="flow-node-title">{data.title}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
