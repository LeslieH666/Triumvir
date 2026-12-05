import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AGENT_LABELS, type AgentId, type NodeRunState, type RunEvent } from '@shared/types';

export interface ChatNodeInfo {
  title: string;
  agent?: AgentId;
  sessionId?: string;
}

interface Props {
  runId: string | null;
  events: RunEvent[];
  nodes: Record<string, ChatNodeInfo>;
  nodeStates: Record<string, NodeRunState>;
  busy: boolean;
  canApprove: boolean;
  onApprove(nodeId: string, ok: boolean): void;
  onSend(nodeId: string, text: string): void;
}

type Item =
  | { kind: 'divider'; text: string }
  | { kind: 'dispatch'; nodeId: string; prompt: string }
  | { kind: 'human'; nodeId: string }
  | { kind: 'text'; nodeId: string; text: string }
  | { kind: 'tools'; nodeId: string; tools: { name: string; detail?: string }[] }
  | { kind: 'status'; nodeId: string; text: string }
  | { kind: 'error'; nodeId: string; text: string }
  | { kind: 'node-end'; nodeId: string; state: 'done' | 'failed' | 'skipped' }
  | { kind: 'user'; nodeId: string; text: string };

/** 对话模式：把一次运行的事件流渲染成传统聊天界面，实时同步任务进度 */
export function ChatView(props: Props): React.JSX.Element {
  const { runId, events, nodes, nodeStates, busy, canApprove, onApprove, onSend } = props;
  const end = useRef<HTMLDivElement>(null);
  const items = useMemo(() => toItems(events), [events]);
  useEffect(() => {
    void end.current?.scrollIntoView({ block: 'end' });
  }, [items.length, events.length]);

  const running = Object.entries(nodeStates)
    .filter(([, s]) => s === 'running')
    .map(([id]) => id);

  if (!runId) {
    return (
      <div className="chat-empty">
        <div className="chat-empty-icon">💬</div>
        <div>新任务</div>
        <div className="muted small">在左侧“资源”里写好 requirement，编排好画布后点击 ▶ 运行，进度会以对话形式实时显示在这里。</div>
      </div>
    );
  }

  return (
    <div className="chat">
      <div className="chat-scroll">
        {items.map((it, i) => {
          const prev = items[i - 1];
          const node = 'nodeId' in it ? nodes[it.nodeId] : undefined;
          const showHeader =
            (it.kind === 'text' || it.kind === 'tools' || it.kind === 'status' || it.kind === 'error') &&
            !(prev && 'nodeId' in prev && prev.nodeId === it.nodeId && prev.kind !== 'dispatch' && prev.kind !== 'user');
          return (
            <div key={i}>
              {showHeader && node && <AgentHeader node={node} />}
              <ChatItem
                item={it}
                node={node}
                state={'nodeId' in it ? nodeStates[it.nodeId] : undefined}
                canApprove={canApprove}
                onApprove={onApprove}
              />
            </div>
          );
        })}
        {running.map((id) => (
          <div key={id} className="typing">
            <span className={`avatar kind-${nodes[id]?.agent ?? 'claude'}`}>{initial(nodes[id]?.agent)}</span>
            <span>
              {AGENT_LABELS[nodes[id]?.agent ?? 'claude']} · {nodes[id]?.title} 正在处理
            </span>
            <span className="dots">
              <i />
              <i />
              <i />
            </span>
          </div>
        ))}
        <div ref={end} />
      </div>
      <Composer nodes={nodes} busy={busy} onSend={onSend} />
    </div>
  );
}

function AgentHeader({ node }: { node: ChatNodeInfo }): React.JSX.Element {
  return (
    <div className="msg-header">
      <span className={`avatar kind-${node.agent ?? 'human'}`}>{initial(node.agent)}</span>
      <span className="msg-agent">{node.agent ? AGENT_LABELS[node.agent] : '人工'}</span>
      <span className="muted small">{node.title}</span>
    </div>
  );
}

function ChatItem({
  item,
  node,
  state,
  canApprove,
  onApprove,
}: {
  item: Item;
  node?: ChatNodeInfo;
  state?: NodeRunState;
  canApprove: boolean;
  onApprove(nodeId: string, ok: boolean): void;
}): React.JSX.Element | null {
  switch (item.kind) {
    case 'divider':
      return <div className="chat-divider">{item.text}</div>;
    case 'dispatch':
      return (
        <div className="msg-row right">
          <div className="bubble outgoing">
            <div className="bubble-label">
              派发给 {node?.agent ? AGENT_LABELS[node.agent] : ''} · {node?.title}
            </div>
            <Collapsible text={item.prompt} />
          </div>
        </div>
      );
    case 'user':
      return (
        <div className="msg-row right">
          <div className="bubble outgoing user">
            <div className="bubble-label">
              你 → {node?.agent ? AGENT_LABELS[node.agent] : ''} · {node?.title}
            </div>
            <div className="md">{item.text}</div>
          </div>
        </div>
      );
    case 'human':
      return (
        <div className="approval-card">
          <div>👤 等待你确认：{node?.title}</div>
          {state === 'waiting' && canApprove ? (
            <div className="approval-actions">
              <button className="primary" onClick={() => onApprove(item.nodeId, true)}>
                批准，继续
              </button>
              <button className="danger" onClick={() => onApprove(item.nodeId, false)}>
                驳回
              </button>
            </div>
          ) : (
            <div className="muted small">
              {state === 'done' ? '✔ 已批准' : state === 'failed' ? '✖ 已驳回' : state === 'waiting' ? '等待中（运行已结束）' : ''}
            </div>
          )}
        </div>
      );
    case 'text':
      return (
        <div className="msg-row">
          <div className={`bubble incoming kind-${node?.agent ?? 'claude'}`}>
            <div className="md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown>
            </div>
          </div>
        </div>
      );
    case 'tools':
      return (
        <details className="tools">
          <summary>
            🔧 使用了 {item.tools.length} 个工具
            <span className="muted"> · {item.tools[item.tools.length - 1].name}</span>
          </summary>
          {item.tools.map((t, i) => (
            <div key={i} className="tool-line">
              <b>{t.name}</b> {t.detail}
            </div>
          ))}
        </details>
      );
    case 'status':
      return <div className="chat-status">{item.text}</div>;
    case 'error':
      return (
        <div className="msg-row">
          <div className="bubble error">⚠️ {item.text}</div>
        </div>
      );
    case 'node-end':
      return (
        <div className={`node-end node-end-${item.state}`}>
          {item.state === 'done' ? '✔' : item.state === 'failed' ? '✖' : '⤼'} {node?.title}{' '}
          {item.state === 'done' ? '完成' : item.state === 'failed' ? '失败' : '已跳过'}
        </div>
      );
  }
}

function Collapsible({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split('\n').length > 6;
  return (
    <div className={`collapsible ${open || !long ? 'open' : ''}`}>
      <div className="md">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
      </div>
      {long && (
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开完整提示词'}
        </button>
      )}
    </div>
  );
}

function Composer({
  nodes,
  busy,
  onSend,
}: {
  nodes: Record<string, ChatNodeInfo>;
  busy: boolean;
  onSend(nodeId: string, text: string): void;
}): React.JSX.Element {
  const targets = Object.entries(nodes).filter(([, n]) => n.agent && n.sessionId);
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  const effective = targets.some(([id]) => id === target) ? target : (targets[targets.length - 1]?.[0] ?? '');
  const disabled = busy || !effective;

  const send = (): void => {
    if (disabled || !text.trim()) return;
    onSend(effective, text.trim());
    setText('');
  };

  return (
    <div className="composer">
      <textarea
        rows={3}
        value={text}
        disabled={disabled}
        placeholder={
          busy ? '任务进行中…完成后可以继续追问' : !effective ? '运行产生会话后，可在此继续追问某个节点' : '继续追问（Enter 发送，Shift+Enter 换行）'
        }
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="composer-bar">
        <select value={effective} disabled={disabled} onChange={(e) => setTarget(e.target.value)}>
          {targets.map(([id, n]) => (
            <option key={id} value={id}>
              发给 {AGENT_LABELS[n.agent!]} · {n.title}
            </option>
          ))}
        </select>
        <button className="primary" disabled={disabled || !text.trim()} onClick={send}>
          发送
        </button>
      </div>
    </div>
  );
}

function initial(agent?: AgentId): string {
  return agent ? AGENT_LABELS[agent][0] : '人';
}

function toItems(events: RunEvent[]): Item[] {
  const items: Item[] = [];
  const last = (): Item | undefined => items[items.length - 1];
  for (const ev of events) {
    switch (ev.type) {
      case 'run-started':
        items.push({ kind: 'divider', text: `▶ 开始运行「${ev.workflow.name}」· ${clock(ev.ts)}` });
        break;
      case 'run-finished':
        items.push({
          kind: 'divider',
          text: `${ev.ok ? '✅ 运行完成' : `❌ 运行结束：${ev.error ?? ''}`} · ${clock(ev.ts)}`,
        });
        break;
      case 'node-started':
        if (ev.nodeType === 'human') items.push({ kind: 'human', nodeId: ev.nodeId });
        else items.push({ kind: 'dispatch', nodeId: ev.nodeId, prompt: ev.prompt ?? '' });
        break;
      case 'user-message':
        items.push({ kind: 'user', nodeId: ev.nodeId, text: ev.text });
        break;
      case 'node-state':
        if (ev.state === 'failed' || ev.state === 'skipped') {
          items.push({ kind: 'node-end', nodeId: ev.nodeId, state: ev.state });
        }
        break;
      case 'node-event': {
        const e = ev.event;
        const prev = last();
        if (e.kind === 'text') items.push({ kind: 'text', nodeId: ev.nodeId, text: e.text });
        else if (e.kind === 'tool') {
          if (prev?.kind === 'tools' && prev.nodeId === ev.nodeId) prev.tools.push({ name: e.name, detail: e.detail });
          else items.push({ kind: 'tools', nodeId: ev.nodeId, tools: [{ name: e.name, detail: e.detail }] });
        } else if (e.kind === 'status') {
          if (prev?.kind === 'status' && prev.nodeId === ev.nodeId) prev.text = e.text;
          else items.push({ kind: 'status', nodeId: ev.nodeId, text: e.text });
        } else if (e.kind === 'error') items.push({ kind: 'error', nodeId: ev.nodeId, text: e.text });
        else if (e.kind === 'done') items.push({ kind: 'node-end', nodeId: ev.nodeId, state: 'done' });
        break;
      }
    }
  }
  return items;
}

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}
