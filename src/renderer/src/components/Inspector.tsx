import type { Node } from '@xyflow/react';
import { Button, Field, Section } from '../ui';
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
    <Section title="节点设置" className="inspector">
      <Field label="标题">
        <input value={node.data.title} onChange={(e) => onChange({ title: e.target.value })} />
      </Field>
      {isAgent && (
        <>
          <Field label="Agent">
            <select value={node.data.agent} onChange={(e) => onChange({ agent: e.target.value as AgentId })}>
              {(Object.keys(AGENT_LABELS) as AgentId[]).map((id) => (
                <option key={id} value={id}>
                  {AGENT_LABELS[id]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="任务提示词" hint="上游节点的产出会自动附加到提示词后。">
            <textarea
              rows={10}
              value={node.data.prompt ?? ''}
              onChange={(e) => onChange({ prompt: e.target.value })}
              placeholder="可用 {{context.key}} 引用共享上下文，{{nodes.节点ID}} 引用某个节点的产出。上游节点产出会自动附加。"
            />
          </Field>
          <div className="inspector-meta">节点 ID：{node.id}</div>
        </>
      )}
      {!isAgent && <div className="inspector-meta">运行到此节点时会暂停，等你批准后继续。</div>}
      <Button variant="danger" icon="trash" onClick={onDelete}>
        删除节点
      </Button>
    </Section>
  );
}
