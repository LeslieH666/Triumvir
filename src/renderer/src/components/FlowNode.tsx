import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { AGENT_LABELS, type NodeRunState, type WorkflowNodeData } from '@shared/types';

export type FlowNodeData = WorkflowNodeData & { runState?: NodeRunState };

const STATE_LABEL: Record<NodeRunState, string> = {
  pending: '等待中',
  running: '运行中',
  waiting: '待确认',
  done: '完成',
  failed: '失败',
  skipped: '已跳过',
};

export function FlowNode({ data, type, selected }: NodeProps<Node<FlowNodeData>>): React.JSX.Element {
  const kind = type === 'human' ? 'human' : (data.agent ?? 'claude');
  return (
    <div className={`flow-node kind-${kind} ${data.runState ? `state-${data.runState}` : ''} ${selected ? 'selected' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="flow-node-badge">{type === 'human' ? '👤 人工' : AGENT_LABELS[data.agent ?? 'claude']}</div>
      <div className="flow-node-title">{data.title}</div>
      {data.runState && <div className="flow-node-state">{STATE_LABEL[data.runState]}</div>}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
