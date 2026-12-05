import type { Node } from '@xyflow/react';
import { AGENT_LABELS, type AgentId, type WorkflowNodeData } from '@shared/types';
import type { FlowNodeData } from './FlowNode';

interface Props {
  node: Node<FlowNodeData>;
  onChange(patch: Partial<WorkflowNodeData>): void;
  onDelete(): void;
}

export function Inspector({ node, onChange, onDelete }: Props): React.JSX.Element {
  const isAgent = node.type === 'agent';
  return (
    <section className="panel inspector">
      <h3>节点设置</h3>
      <label>
        标题
        <input value={node.data.title} onChange={(e) => onChange({ title: e.target.value })} />
      </label>
      {isAgent && (
        <>
          <label>
            Agent
            <select value={node.data.agent} onChange={(e) => onChange({ agent: e.target.value as AgentId })}>
              {(Object.keys(AGENT_LABELS) as AgentId[]).map((id) => (
                <option key={id} value={id}>
                  {AGENT_LABELS[id]}
                </option>
              ))}
            </select>
          </label>
          <label>
            任务提示词
            <textarea
              rows={10}
              value={node.data.prompt ?? ''}
              onChange={(e) => onChange({ prompt: e.target.value })}
              placeholder="可用 {{context.key}} 引用共享上下文，{{nodes.节点ID}} 引用某个节点的产出。上游节点产出会自动附加。"
            />
          </label>
          <div className="muted">节点 ID：{node.id}</div>
        </>
      )}
      {!isAgent && <div className="muted">运行到此节点时会暂停，等你批准后继续。</div>}
      <button className="danger" onClick={onDelete}>
        删除节点
      </button>
    </section>
  );
}
