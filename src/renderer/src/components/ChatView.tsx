import { useEffect, useMemo, useRef, useState } from 'react';
import { ActionCard, Button, Icon } from '../ui';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AgentAvatar } from './AgentAvatar';
import { Composer } from './Composer';
import { ModelPicker } from './ModelPicker';
import { AGENT_LABELS, type AgentId, type NodeRunState, type RunEvent, type RunKind } from '@shared/types';

export interface ChatNodeInfo {
  title: string;
  agent?: AgentId;
  sessionId?: string;
}

interface Props {
  runId: string | null;
  kind: RunKind | null;
  events: RunEvent[];
  nodes: Record<string, ChatNodeInfo>;
  nodeStates: Record<string, NodeRunState>;
  busy: boolean;
  canApprove: boolean;
  /** 新对话使用的工作区 */
  workspace: string;
  recentWorkspaces: string[];
  onWorkspaceChange(dir: string): void;
  onPickWorkspace(): void;
  onStop(): void;
  /** main：主区域居中大号布局；side：右侧栏紧凑布局 */
  layout: 'main' | 'side';
  onApprove(nodeId: string, ok: boolean): void;
  onPermission(requestId: string, allow: boolean): void;
  /** 对话任务 / 新对话：发给总负责人 Claude */
  onChatSend(text: string): void;
  /** 工作流运行：追问某个节点 */
  onFollowUp(nodeId: string, text: string): void;
}

type Item =
  | { kind: 'divider'; text: string }
  | { kind: 'dispatch'; nodeId: string; prompt: string; again: boolean }
  | { kind: 'human'; nodeId: string }
  | { kind: 'text'; nodeId: string; text: string }
  | { kind: 'tools'; nodeId: string; tools: { name: string; detail?: string }[] }
  | { kind: 'status'; nodeId: string; text: string }
  | { kind: 'error'; nodeId: string; text: string }
  | { kind: 'node-end'; nodeId: string; state: 'done' | 'failed' | 'skipped' }
  | { kind: 'user'; nodeId: string; text: string }
  | { kind: 'permission'; nodeId: string; requestId: string; tool: string; detail: string; result?: boolean };

/** 对话模式：传统聊天界面。对话任务中用户直接与总负责人 Claude 交流；工作流运行则同步展示进度 */
export function ChatView(props: Props): React.JSX.Element {
  const { runId, kind, events, nodes, nodeStates, busy } = props;
  const end = useRef<HTMLDivElement>(null);
  const isChat = kind === 'chat' || !runId;
  const items = useMemo(() => toItems(events, kind), [events, kind]);
  useEffect(() => {
    void end.current?.scrollIntoView({ block: 'end' });
  }, [items.length, events.length]);

  const followTargets = Object.entries(nodes)
    .filter(([, n]) => n.agent && n.sessionId)
    .map(([id, n]) => ({ id, label: `${AGENT_LABELS[n.agent!]} · ${n.title}` }));

  const running = Object.entries(nodeStates)
    .filter(([, s]) => s === 'running')
    .map(([id]) => id);

  return (
    <div className={`chat chat-${props.layout}`}>
      <div className="chat-scroll">
        {!runId && (
          <div className="chat-empty">
            <div className="chat-empty-logo">
              <AgentAvatar agent="claude" size="lg" />
              <AgentAvatar agent="codex" size="lg" />
              <AgentAvatar agent="antigravity" size="lg" />
            </div>
            <div className="chat-empty-title">今天想让团队做点什么？</div>
            <div className="muted chat-empty-sub">
              Claude 作为总负责人与你对接并分工：Codex 负责后端，Gemini 负责文案和前端，Claude 终审后向你汇报。
            </div>
          </div>
        )}
        {items.map((it, i) => {
          const prev = items[i - 1];
          const node = 'nodeId' in it ? nodes[it.nodeId] : undefined;
          const showHeader =
            (it.kind === 'text' || it.kind === 'tools' || it.kind === 'status' || it.kind === 'error') &&
            !(prev && 'nodeId' in prev && prev.nodeId === it.nodeId && prev.kind !== 'dispatch' && prev.kind !== 'user');
          return (
            <div key={i}>
              {showHeader && node && <AgentHeader node={node} isLead={isChat && it.nodeId === 'lead'} />}
              <ChatItem
                item={it}
                node={node}
                isChat={isChat}
                state={'nodeId' in it ? nodeStates[it.nodeId] : undefined}
                canApprove={props.canApprove}
                busy={busy}
                onApprove={props.onApprove}
                onPermission={props.onPermission}
              />
            </div>
          );
        })}
        {running.map((id) => (
          <div key={id} className="typing">
            <AgentAvatar agent={nodes[id]?.agent ?? 'claude'} />
            <span>
              {AGENT_LABELS[nodes[id]?.agent ?? 'claude']} · {nodes[id]?.title} {id === 'lead' ? '正在思考' : '正在处理'}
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
      <div className="chat-composer-wrap">
        <Composer
          workspace={props.workspace}
          workspaceLocked={!!runId}
          recentWorkspaces={props.recentWorkspaces}
          onWorkspaceChange={props.onWorkspaceChange}
          onPickWorkspace={props.onPickWorkspace}
          busy={busy}
          autoFocus={!runId}
          onStop={props.onStop}
          placeholder={
            isChat
              ? runId
                ? '回复 Claude…'
                : '描述你要做的事，例如：做一个待办事项 Web 应用'
              : followTargets.length
                ? '继续追问某个节点…'
                : '运行产生会话后，可在此继续追问某个节点'
          }
          footer={<ModelPicker />}
          targets={isChat ? undefined : followTargets}
          onSend={(text, target) => (isChat ? props.onChatSend(text) : target && props.onFollowUp(target, text))}
        />
      </div>
    </div>
  );
}

function AgentHeader({ node, isLead }: { node: ChatNodeInfo; isLead: boolean }): React.JSX.Element {
  return (
    <div className="msg-header">
      <AgentAvatar agent={node.agent} />
      <span className="msg-agent">{node.agent ? AGENT_LABELS[node.agent] : '人工'}</span>
      <span className="muted small">{isLead ? '总负责人' : node.title}</span>
    </div>
  );
}

function ChatItem({
  item,
  node,
  isChat,
  state,
  canApprove,
  busy,
  onApprove,
  onPermission,
}: {
  item: Item;
  node?: ChatNodeInfo;
  isChat: boolean;
  state?: NodeRunState;
  canApprove: boolean;
  busy: boolean;
  onApprove(nodeId: string, ok: boolean): void;
  onPermission(requestId: string, allow: boolean): void;
}): React.JSX.Element | null {
  const agentName = node?.agent ? AGENT_LABELS[node.agent] : '';
  switch (item.kind) {
    case 'divider':
      return <div className="chat-divider">{item.text}</div>;
    case 'dispatch':
      // 对话任务：总负责人 Claude 分派给成员；工作流：平台派发给节点
      return isChat ? (
        <div className="delegation">
          <div className="delegation-label">
            <AgentAvatar agent="claude" size="sm" /> Claude {item.again ? '要求返工' : '分派任务'} →{' '}
            <b>{agentName}</b> · {node?.title}
          </div>
          <Collapsible text={item.prompt} />
        </div>
      ) : (
        <div className="msg-row right">
          <div className="bubble outgoing">
            <div className="bubble-label">
              派发给 {agentName} · {node?.title}
            </div>
            <Collapsible text={item.prompt} />
          </div>
        </div>
      );
    case 'user':
      return (
        <div className="msg-row right">
          <div className="bubble outgoing user">
            {!(isChat && item.nodeId === 'lead') && (
              <div className="bubble-label">
                你 → {agentName} · {node?.title}
              </div>
            )}
            <div className="md user-text">{item.text}</div>
          </div>
        </div>
      );
    case 'human':
      return (
        <ActionCard icon="hand" title={<>等待你确认：{node?.title}</>}>
          {state === 'waiting' && canApprove ? (
            <>
              <Button size="sm" variant="primary" onClick={() => onApprove(item.nodeId, true)}>
                批准，继续
              </Button>
              <Button size="sm" variant="danger" onClick={() => onApprove(item.nodeId, false)}>
                驳回
              </Button>
            </>
          ) : state === 'done' ? (
            '✓ 已批准'
          ) : state === 'failed' ? (
            '✕ 已驳回'
          ) : state === 'waiting' ? (
            '未处理（运行已结束）'
          ) : null}
        </ActionCard>
      );
    case 'permission':
      return (
        <ActionCard
          tone="warn"
          icon="shield"
          title={
            <>
              {agentName} 请求执行 <code>{item.tool}</code>
            </>
          }
          detail={item.detail}
        >
          {item.result === undefined && busy ? (
            <>
              <Button size="sm" variant="primary" onClick={() => onPermission(item.requestId, true)}>
                允许
              </Button>
              <Button size="sm" variant="danger" onClick={() => onPermission(item.requestId, false)}>
                拒绝
              </Button>
            </>
          ) : item.result === true ? (
            '✓ 已允许'
          ) : item.result === false ? (
            '✕ 已拒绝'
          ) : (
            '未处理（运行已结束）'
          )}
        </ActionCard>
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
            <Icon name="wrench" size={12} /> 使用了 {item.tools.length} 个工具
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
          <div className="bubble error">
            <Icon name="alert" size={14} /> {item.text}
          </div>
        </div>
      );
    case 'node-end':
      // 对话任务中总负责人每轮结束不额外提示
      if (isChat && item.nodeId === 'lead' && item.state === 'done') return null;
      return (
        <div className={`node-end node-end-${item.state}`}>
          {item.state === 'done' ? '✔' : item.state === 'failed' ? '✖' : '⤼'} {agentName ? `${agentName} · ` : ''}
          {node?.title} {item.state === 'done' ? '完成' : item.state === 'failed' ? '失败' : '已跳过'}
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
        <Button variant="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开全部'}
        </Button>
      )}
    </div>
  );
}

function initial(agent?: AgentId): string {
  return agent ? AGENT_LABELS[agent][0] : '人';
}

function toItems(events: RunEvent[], kind: RunKind | null): Item[] {
  const items: Item[] = [];
  const started = new Set<string>();
  const last = (): Item | undefined => items[items.length - 1];
  for (const ev of events) {
    switch (ev.type) {
      case 'run-started':
        items.push({
          kind: 'divider',
          text: kind === 'chat' ? `对话开始 · ${clock(ev.ts)}` : `▶ 开始运行「${ev.workflow.name}」· ${clock(ev.ts)}`,
        });
        break;
      case 'run-finished':
        // 对话任务每轮都会结束一次，只在出错时提示
        if (kind === 'chat' && ev.ok) break;
        items.push({
          kind: 'divider',
          text: `${ev.ok ? '✅ 运行完成' : `❌ ${kind === 'chat' ? '本轮中断' : '运行结束'}：${ev.error ?? ''}`} · ${clock(ev.ts)}`,
        });
        break;
      case 'node-started':
        if (ev.nodeType === 'human') items.push({ kind: 'human', nodeId: ev.nodeId });
        else if (ev.prompt) items.push({ kind: 'dispatch', nodeId: ev.nodeId, prompt: ev.prompt, again: started.has(ev.nodeId) });
        started.add(ev.nodeId);
        break;
      case 'user-message':
        items.push({ kind: 'user', nodeId: ev.nodeId, text: ev.text });
        break;
      case 'permission-request':
        items.push({ kind: 'permission', nodeId: ev.nodeId, requestId: ev.requestId, tool: ev.tool, detail: ev.detail });
        break;
      case 'permission-result': {
        const it = items.find((x) => x.kind === 'permission' && x.requestId === ev.requestId);
        if (it && it.kind === 'permission') it.result = ev.allow;
        break;
      }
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
