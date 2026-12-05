import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addEdge,
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
} from '@xyflow/react';
import { AGENT_LABELS, type AgentId, type NodeRunState, type RunEvent, type RunSummary, type Workflow, type WorkflowNodeData } from '@shared/types';
import { AgentAvatar } from './components/AgentAvatar';
import { AgentPanel } from './components/AgentPanel';
import { ChatView, type ChatNodeInfo } from './components/ChatView';
import { ContextPanel } from './components/ContextPanel';
import { FlowNode, type FlowNodeData } from './components/FlowNode';
import { HistorySidebar } from './components/HistorySidebar';
import { Inspector } from './components/Inspector';
import { RunLog } from './components/RunLog';

type RFNode = Node<FlowNodeData>;
type LeftTab = 'history' | 'resources';
type RightMode = 'panel' | 'chat';
type MainView = 'chat' | 'canvas';
const nodeTypes = { agent: FlowNode, human: FlowNode };

function usePersisted<T extends string | boolean>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    const raw = localStorage.getItem(key);
    return raw === null ? initial : (JSON.parse(raw) as T);
  });
  return [v, (nv: T) => (localStorage.setItem(key, JSON.stringify(nv)), setV(nv))];
}

export function App(): React.JSX.Element {
  // ---- 工作流编辑 ----
  const [wf, setWf] = useState<Workflow | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<RFNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saved, setSaved] = useState(true);

  // ---- 布局 ----
  const [leftTab, setLeftTab] = usePersisted<LeftTab>('leftTab', 'history');
  const [leftCollapsed, setLeftCollapsed] = usePersisted<boolean>('leftCollapsed', false);
  const [rightMode, setRightMode] = usePersisted<RightMode>('rightMode', 'chat');
  // 主区域：对话（与 Claude 交流）或画布（编排工作流）
  const [mainView, setMainView] = usePersisted<MainView>('mainView', 'chat');

  // ---- 运行历史 & 当前查看的运行 ----
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [viewRunId, setViewRunId] = useState<string | null>(null);
  const [viewEvents, setViewEvents] = useState<RunEvent[]>([]);
  const viewRunRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 新对话使用的工作区（记住上次的选择）
  const [chatWorkspace, setChatWorkspace] = usePersisted<string>('chatWorkspace', '');

  useEffect(() => {
    void window.hub.workflowList().then((list) => {
      const first = list[0];
      setWf(first);
      setNodes(first.nodes.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })));
      setEdges(first.edges.map((e) => ({ ...e })));
    });
    void window.hub.runsList().then(setRuns);
    void window.hub.appInfo().then((info) => {
      if (!localStorage.getItem('chatWorkspace')) setChatWorkspace(info.defaultWorkspace);
    });
    return window.hub.onRunsChanged(setRuns);
  }, [setNodes, setEdges]);

  const selectRun = useCallback((id: string | null) => {
    viewRunRef.current = id;
    setViewRunId(id);
    setViewEvents([]);
    if (id) void window.hub.runsGet(id).then((d) => viewRunRef.current === id && d && setViewEvents(d.events));
  }, []);

  // 实时事件：新运行自动成为当前查看对象；其它运行的事件只更新历史列表（由 runs:changed 推送）
  useEffect(
    () =>
      window.hub.onRunEvent((ev) => {
        if (ev.type === 'run-started') {
          setMainView(ev.kind === 'chat' ? 'chat' : 'canvas');
          viewRunRef.current = ev.runId;
          setViewRunId(ev.runId);
          setViewEvents([ev]);
          return;
        }
        if (ev.runId === viewRunRef.current) setViewEvents((list) => [...list, ev]);
      }),
    [],
  );

  // 由事件流推导：节点运行状态、对话中的节点信息
  const { nodeStates, chatNodes } = useMemo(() => {
    const states: Record<string, NodeRunState> = {};
    const info: Record<string, ChatNodeInfo> = {};
    for (const ev of viewEvents) {
      // 先用运行时的工作流快照填充所有节点（被跳过的节点不会有 node-started）
      if (ev.type === 'run-started') {
        for (const n of ev.workflow.nodes) info[n.id] = { title: n.data.title, agent: n.data.agent };
      }
      if (ev.type === 'node-state') states[ev.nodeId] = ev.state;
      if (ev.type === 'node-started') info[ev.nodeId] = { ...info[ev.nodeId], title: ev.title, agent: ev.agent };
      if (ev.type === 'node-event' && (ev.event.kind === 'session' || ev.event.kind === 'done') && ev.event.sessionId) {
        info[ev.nodeId] = { ...info[ev.nodeId], sessionId: ev.event.sessionId };
      }
    }
    return { nodeStates: states, chatNodes: info };
  }, [viewEvents]);

  const viewSummary = runs.find((r) => r.id === viewRunId);
  const runActive = viewSummary?.status === 'running';
  const busy = runActive || Object.values(nodeStates).some((s) => s === 'running');
  const startedEv = viewEvents.find((e) => e.type === 'run-started');
  const viewKind = viewSummary?.kind ?? (startedEv?.type === 'run-started' ? startedEv.kind : null);
  const viewWorkspace = startedEv?.type === 'run-started' ? startedEv.workflow.workspace : chatWorkspace;
  // 尚未处理的权限请求
  const pendingPermissions = useMemo(() => {
    const done = new Set(viewEvents.flatMap((e) => (e.type === 'permission-result' ? [e.requestId] : [])));
    return viewEvents.flatMap((e) => (e.type === 'permission-request' && !done.has(e.requestId) ? [e] : []));
  }, [viewEvents]);

  // ---- 画布 ----
  const viewNodes = useMemo(
    () => nodes.map((n) => ({ ...n, data: { ...n.data, runState: nodeStates[n.id] } })),
    [nodes, nodeStates],
  );

  const currentWorkflow = useCallback(
    (): Workflow | null =>
      wf && {
        ...wf,
        nodes: nodes.map((n) => ({
          id: n.id,
          type: n.type as 'agent' | 'human',
          position: n.position,
          data: stripRunState(n.data),
        })),
        edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      },
    [wf, nodes, edges],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      setEdges((es) => addEdge({ ...c, id: `e-${c.source}-${c.target}` }, es));
      setSaved(false);
    },
    [setEdges],
  );

  const addNode = (type: 'agent' | 'human', agent?: AgentId): void => {
    const id = `${agent ?? type}-${Math.random().toString(36).slice(2, 7)}`;
    const data: WorkflowNodeData =
      type === 'human' ? { title: '人工确认' } : { title: `${agent} 任务`, agent, prompt: '' };
    setNodes((ns) => [...ns, { id, type, position: { x: 120 + ns.length * 30, y: 80 + ns.length * 30 }, data }]);
    setSelectedId(id);
    setRightMode('panel');
    setSaved(false);
  };

  const updateNodeData = (id: string, patch: Partial<WorkflowNodeData>): void => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)));
    setSaved(false);
  };

  const deleteNode = (id: string): void => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
    setSelectedId(null);
    setSaved(false);
  };

  // ---- 操作 ----
  const guard = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      setError(null);
      await fn();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  };

  const save = (): Promise<void> =>
    guard(async () => {
      const w = currentWorkflow();
      if (w) await window.hub.workflowSave(w);
      setSaved(true);
    });

  const run = (): Promise<void> =>
    guard(async () => {
      const w = currentWorkflow();
      if (w) await window.hub.workflowRun(w);
    });

  const pickWorkspace = async (): Promise<void> => {
    const dir = await window.hub.pickDirectory();
    if (dir && wf) {
      setWf({ ...wf, workspace: dir });
      setSaved(false);
    }
  };

  const pickChatWorkspace = async (): Promise<void> => {
    const dir = await window.hub.pickDirectory();
    if (dir) setChatWorkspace(dir);
  };

  const chatSend = (text: string): void => {
    void guard(async () => {
      if (viewRunId && viewKind === 'chat') await window.hub.chatSend(viewRunId, text);
      else {
        // 新对话：run-started 事件会自动把它设为当前查看的运行
        await window.hub.chatStart(chatWorkspace, text);
        setRightMode('chat');
      }
    });
  };

  const respondPermission = (requestId: string, allow: boolean): void => {
    void guard(() => window.hub.respondPermission(requestId, allow));
  };

  // 最近使用的项目：当前选择 + 历史记录中出现过的工作区
  const recentWorkspaces = useMemo(() => {
    const list = [chatWorkspace, ...runs.map((r) => r.workspace ?? '')].filter(Boolean);
    return [...new Set(list)].slice(0, 8);
  }, [chatWorkspace, runs]);

  const newChat = (workspace?: string): void => {
    if (workspace) setChatWorkspace(workspace);
    selectRun(null);
    setMainView('chat');
  };

  const openRun = (id: string): void => {
    selectRun(id);
    const kind = runs.find((r) => r.id === id)?.kind;
    if (kind === 'chat') setMainView('chat');
    else setRightMode('chat');
  };

  const stop = (): void => {
    if (viewRunId) void guard(() => window.hub.workflowCancel(viewRunId));
  };

  const approve = (nodeId: string, ok: boolean): void => {
    if (viewRunId) void guard(() => window.hub.workflowApprove(viewRunId, nodeId, ok));
  };

  const selected = nodes.find((n) => n.id === selectedId) ?? null;
  const waitingNodes = Object.entries(nodeStates)
    .filter(([, s]) => s === 'waiting')
    .map(([id]) => id);
  const titleOf = (id: string): string => chatNodes[id]?.title ?? nodes.find((n) => n.id === id)?.data.title ?? id;

  if (!wf) return <div className="loading">加载中…</div>;

  const chatProps = {
    runId: viewRunId,
    kind: viewKind,
    events: viewEvents,
    nodes: chatNodes,
    nodeStates,
    busy,
    canApprove: runActive,
    workspace: viewRunId ? viewWorkspace : chatWorkspace,
    recentWorkspaces,
    onWorkspaceChange: setChatWorkspace,
    onPickWorkspace: () => void pickChatWorkspace(),
    onStop: stop,
    onApprove: approve,
    onPermission: respondPermission,
    onChatSend: chatSend,
    onFollowUp: (nodeId: string, text: string) =>
      viewRunId && void guard(() => window.hub.runsFollowUp(viewRunId, nodeId, text)),
  };

  const permissionCards = pendingPermissions.map((p) => (
    <div key={p.requestId} className="approval">
      <div>
        🔐 {titleOf(p.nodeId)} 请求执行 {p.tool}：{p.detail}
      </div>
      <button className="primary" onClick={() => respondPermission(p.requestId, true)}>
        允许
      </button>
      <button className="danger" onClick={() => respondPermission(p.requestId, false)}>
        拒绝
      </button>
    </div>
  ));

  return (
    <div className={`app view-${mainView} ${leftCollapsed ? 'left-collapsed' : ''}`}>
      <header className="toolbar">
        <button
          className="icon toggle-left"
          title={leftCollapsed ? '展开侧边栏' : '收起侧边栏'}
          onClick={() => setLeftCollapsed(!leftCollapsed)}
        >
          ☰
        </button>
        <div className="segmented view-switch">
          <button className={mainView === 'chat' ? 'on' : ''} onClick={() => setMainView('chat')}>
            💬 对话
          </button>
          <button className={mainView === 'canvas' ? 'on' : ''} onClick={() => setMainView('canvas')}>
            ◇ 画布
          </button>
        </div>
        {mainView === 'chat' ? (
          <>
            <div className="toolbar-title">{viewSummary?.title ?? '新对话'}</div>
            <div className="spacer" />
          </>
        ) : (
          <>
            <input
              className="wf-name"
              value={wf.name}
              onChange={(e) => (setWf({ ...wf, name: e.target.value }), setSaved(false))}
            />
            <button className="ghost" onClick={pickWorkspace} title="Agent 在此目录中工作">
              📁 {wf.workspace}
            </button>
            <div className="spacer" />
            <span className="palette-label">添加节点：</span>
            <button onClick={() => addNode('agent', 'claude')}>+ Claude</button>
            <button onClick={() => addNode('agent', 'codex')}>+ Codex</button>
            <button onClick={() => addNode('agent', 'antigravity')}>+ Gemini</button>
            <button onClick={() => addNode('human')}>+ 人工确认</button>
            <div className="divider" />
            <button onClick={save} disabled={saved}>
              {saved ? '已保存' : '保存'}
            </button>
            {busy && viewRunId ? (
              <button className="danger" onClick={stop}>
                ■ 停止
              </button>
            ) : (
              <button className="primary" onClick={run}>
                ▶ 运行
              </button>
            )}
          </>
        )}
      </header>

      {!leftCollapsed && (
        <aside className="sidebar">
          <div className="segmented">
            <button className={leftTab === 'history' ? 'on' : ''} onClick={() => setLeftTab('history')}>
              历史
            </button>
            <button className={leftTab === 'resources' ? 'on' : ''} onClick={() => setLeftTab('resources')}>
              资源
            </button>
          </div>
          {leftTab === 'history' ? (
            <HistorySidebar
              runs={runs}
              activeId={viewRunId}
              onSelect={openRun}
              onNew={newChat}
              onRename={(id, t) => void window.hub.runsRename(id, t)}
              onDelete={(id) =>
                void guard(async () => {
                  await window.hub.runsDelete(id);
                  if (id === viewRunId) selectRun(null);
                })
              }
            />
          ) : (
            <>
              <AgentPanel />
              <ContextPanel />
            </>
          )}
        </aside>
      )}

      {mainView === 'chat' ? (
        <main className="chat-main">
          {error && (
            <div className="error-banner" onClick={() => setError(null)}>
              ⚠️ {error}
            </div>
          )}
          <ChatView {...chatProps} layout="main" />
        </main>
      ) : (
        <main className="canvas">
          {viewSummary && (
            <div className="canvas-banner">
              正在查看：{viewSummary.title}
              {viewSummary.kind === 'chat' ? (
                <span className="muted">（对话任务 · Claude 负责分工，画布不反映此任务）</span>
              ) : (
                viewSummary.workflowName !== wf.name && (
                  <span className="muted">（来自工作流「{viewSummary.workflowName}」，节点状态仅对同名节点显示）</span>
                )
              )}
            </div>
          )}
          <ReactFlow
            nodes={viewNodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={(c) => (
              onNodesChange(c), [...c].some((x) => x.type !== 'select' && x.type !== 'dimensions') && setSaved(false)
            )}
            onEdgesChange={(c) => (onEdgesChange(c), setSaved(false))}
            onConnect={onConnect}
            onNodeClick={(_, n) => (setSelectedId(n.id), setRightMode('panel'))}
            onPaneClick={() => setSelectedId(null)}
            fitView
          >
            <Background />
            <Controls />
            <MiniMap pannable zoomable />
          </ReactFlow>
        </main>
      )}

      <aside className="rightbar">
        {mainView === 'chat' ? (
          <div className="panel-mode">
            <TaskProgress nodes={chatNodes} states={nodeStates} hasRun={!!viewRunId} />
            {permissionCards}
            {viewRunId && <RunLog events={viewEvents} titleOf={titleOf} />}
          </div>
        ) : (
          <>
            <div className="segmented">
              <button className={rightMode === 'panel' ? 'on' : ''} onClick={() => setRightMode('panel')}>
                面板
              </button>
              <button className={rightMode === 'chat' ? 'on' : ''} onClick={() => setRightMode('chat')}>
                对话
                {(busy || pendingPermissions.length > 0) && <span className="live-dot" />}
              </button>
            </div>
            {error && (
              <div className="error-banner" onClick={() => setError(null)}>
                ⚠️ {error}
              </div>
            )}
            {rightMode === 'chat' ? (
              <ChatView {...chatProps} layout="side" />
            ) : (
              <div className="panel-mode">
                {permissionCards}
                {runActive &&
                  waitingNodes.map((id) => (
                    <div key={id} className="approval">
                      <div>等待确认：{titleOf(id)}</div>
                      <button className="primary" onClick={() => approve(id, true)}>
                        批准
                      </button>
                      <button className="danger" onClick={() => approve(id, false)}>
                        驳回
                      </button>
                    </div>
                  ))}
                {selected ? (
                  <Inspector
                    node={selected}
                    onChange={(p) => updateNodeData(selected.id, p)}
                    onDelete={() => deleteNode(selected.id)}
                  />
                ) : (
                  <div className="hint">点击节点编辑；从节点右侧圆点拖到另一个节点左侧圆点来连线。</div>
                )}
                <RunLog events={viewEvents} titleOf={titleOf} />
              </div>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

const STATE_LABEL: Record<NodeRunState, string> = {
  pending: '等待中',
  running: '进行中',
  waiting: '待确认',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

/** 对话视图右侧：团队成员与子任务进度 */
function TaskProgress({
  nodes,
  states,
  hasRun,
}: {
  nodes: Record<string, ChatNodeInfo>;
  states: Record<string, NodeRunState>;
  hasRun: boolean;
}): React.JSX.Element {
  const tasks = Object.entries(nodes).filter(([id]) => id !== 'lead');
  return (
    <section className="panel progress">
      <h3>任务进度</h3>
      <div className="progress-row lead">
        <AgentAvatar agent="claude" size="sm" />
        <span className="progress-title">Claude · 总负责人</span>
        <span className={`progress-state state-${states.lead ?? 'idle'}`}>
          {states.lead ? STATE_LABEL[states.lead] : hasRun ? '空闲' : '待命'}
        </span>
      </div>
      {tasks.length === 0 ? (
        <div className="muted small progress-empty">
          {hasRun ? 'Claude 还没有分派任务。' : '发送需求后，Claude 分派给 Codex / Gemini 的任务会显示在这里。'}
        </div>
      ) : (
        tasks.map(([id, n]) => (
          <div key={id} className="progress-row">
            <AgentAvatar agent={n.agent} size="sm" />
            <span className="progress-title" title={n.title}>
              {n.agent ? AGENT_LABELS[n.agent] : ''} · {n.title}
            </span>
            <span className={`progress-state state-${states[id] ?? 'pending'}`}>{STATE_LABEL[states[id] ?? 'pending']}</span>
          </div>
        ))
      )}
    </section>
  );
}

function stripRunState(d: FlowNodeData): WorkflowNodeData {
  const { runState: _omit, ...rest } = d;
  return rest;
}
