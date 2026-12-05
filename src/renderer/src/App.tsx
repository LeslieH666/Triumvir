import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addEdge,
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
} from '@xyflow/react';
import { AGENT_LABELS, type AgentId, type NodeRunState, type RunEvent, type RunKind, type RunSummary, type Workflow, type WorkflowNodeData } from '@shared/types';
import { AgentAvatar } from './components/AgentAvatar';
import { AgentPanel } from './components/AgentPanel';
import { ChatView, type ChatNodeInfo } from './components/ChatView';
import { baseName } from './components/Composer';
import { ContextPanel } from './components/ContextPanel';
import { RolePanel } from './components/RolePanel';
import { FlowNode, type FlowNodeData } from './components/FlowNode';
import { HistorySidebar } from './components/HistorySidebar';
import { ActionCard, Banner, Button, Chip, Icon, IconButton, Pill, RoundButton, Section, Segmented, StatusDot, nodeTone, runTone } from './ui';
import { ThemePanel, ThemeToggle } from './components/ThemeSwitch';
import { Inspector } from './components/Inspector';
import { RunLog } from './components/RunLog';
import { Gallery } from './ui/Gallery';

type RFNode = Node<FlowNodeData>;
type LeftTab = 'history' | 'resources';
type MainView = 'chat' | 'canvas' | 'library';
const nodeTypes = { agent: FlowNode, human: FlowNode };
/** 适配视图时四周留白（像素）：顶部让出查看提示，底部让出操作坞 */
const FIT = { padding: { top: 72, right: 56, bottom: 150, left: 56 }, maxZoom: 1.05 };

function usePersisted<T extends string | boolean | string[]>(key: string, initial: T): [T, (v: T) => void] {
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
  /** 用户新建（打开）的项目：还没有对话时也显示在侧栏 */
  const [projects, setProjects] = usePersisted<string[]>('projects', []);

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

  const summaryStatus = runs.find((r) => r.id === viewRunId)?.status;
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
    // 运行已结束（如应用重启导致中断）时，仍停在运行/待确认的节点显示为已中断
    const ended = summaryStatus !== undefined && summaryStatus !== 'running';
    if (ended) for (const id in states) if (states[id] === 'running' || states[id] === 'waiting') states[id] = 'interrupted';
    return { nodeStates: states, chatNodes: info };
  }, [viewEvents, summaryStatus]);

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

  const newProject = async (): Promise<void> => {
    const dir = await window.hub.pickDirectory();
    if (!dir) return;
    setProjects([dir, ...projects.filter((p) => p !== dir)]);
    newChat(dir);
  };

  const newChat = (workspace?: string): void => {
    if (workspace) setChatWorkspace(workspace);
    selectRun(null);
    setMainView('chat');
  };

  const openRun = (id: string): void => {
    selectRun(id);
    const kind = runs.find((r) => r.id === id)?.kind;
    setMainView(kind === 'chat' ? 'chat' : 'canvas');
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
    <ActionCard
      key={p.requestId}
      tone="warn"
      icon="shield"
      title={
        <>
          {titleOf(p.nodeId)} 请求执行 <code>{p.tool}</code>
        </>
      }
      detail={p.detail}
    >
      <Button size="sm" variant="primary" onClick={() => respondPermission(p.requestId, true)}>
        允许
      </Button>
      <Button size="sm" variant="danger" onClick={() => respondPermission(p.requestId, false)}>
        拒绝
      </Button>
    </ActionCard>
  ));

  return (
    <div className={`app view-${mainView} ${leftCollapsed ? 'left-collapsed' : ''}`}>
      <header className="toolbar">
        <IconButton
          icon="sidebar"
          label={leftCollapsed ? '展开侧边栏' : '收起侧边栏'}
          onClick={() => setLeftCollapsed(!leftCollapsed)}
        />
        <Segmented<MainView>
          value={mainView === 'library' ? null : mainView}
          onChange={setMainView}
          options={[
            { value: 'chat', label: '对话', icon: 'chat' },
            { value: 'canvas', label: '画布', icon: 'workflow' },
          ]}
        />
        <div className="toolbar-title">
          {mainView === 'library' ? (
            <span className="toolbar-title-text">组件库</span>
          ) : mainView === 'chat' ? (
            <span className="toolbar-title-text">{viewSummary?.title ?? '新对话'}</span>
          ) : (
            <>
              <input
                className="wf-name"
                value={wf.name}
                title="工作流名称（点击修改）"
                onChange={(e) => (setWf({ ...wf, name: e.target.value }), setSaved(false))}
              />
              <span className={`save-state ${saved ? 'saved' : 'dirty'}`}>{saved ? '已保存' : '未保存'}</span>
            </>
          )}
        </div>
        <div className="spacer" />
        <ThemeToggle />
      </header>

      {!leftCollapsed && (
        <aside className="sidebar">
          <Segmented<LeftTab>
            stretch
            value={leftTab}
            onChange={setLeftTab}
            options={[
              { value: 'history', label: '历史' },
              { value: 'resources', label: '配置' },
            ]}
          />
          {leftTab === 'history' ? (
            <HistorySidebar
              runs={runs}
              activeId={viewRunId}
              onSelect={openRun}
              onNew={newChat}
              projects={projects}
              onNewProject={() => void newProject()}
              onRemoveProject={(ws) => setProjects(projects.filter((p) => p !== ws))}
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
              <RolePanel workspace={viewRunId ? viewWorkspace : chatWorkspace} />
              <ThemePanel />
              <Section title="设计系统">
                <Button variant="soft" icon="workflow" className="library-entry" onClick={() => setMainView('library')}>
                  打开组件库
                </Button>
              </Section>
              <ContextPanel
                scope={viewRunId && viewKind === 'chat' ? viewRunId : 'global'}
                label={viewRunId && viewKind === 'chat' ? '当前对话' : '工作流（全局）'}
              />
            </>
          )}
        </aside>
      )}

      {mainView === 'library' ? (
        <main className="library-main">
          <Gallery onClose={() => setMainView('chat')} />
        </main>
      ) : mainView === 'chat' ? (
        <main className="chat-main">
          {error && (
            <Banner className="floating-banner" onClose={() => setError(null)}>
              {error}
            </Banner>
          )}
          <ChatView {...chatProps} layout="main" />
        </main>
      ) : (
        <main className={`canvas ${selected ? 'has-inspector' : ''}`}>
          <ReactFlow
            nodes={viewNodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={(c) => (
              onNodesChange(c), [...c].some((x) => x.type !== 'select' && x.type !== 'dimensions') && setSaved(false)
            )}
            onEdgesChange={(c) => (onEdgesChange(c), setSaved(false))}
            onConnect={onConnect}
            onNodeClick={(_, n) => setSelectedId(n.id)}
            onPaneClick={() => setSelectedId(null)}
            fitView
            fitViewOptions={FIT}
            proOptions={{ hideAttribution: true }}
          >
            <AutoFit />
            <Background gap={20} size={1.2} />
            <Controls position="bottom-left" showInteractive={false} fitViewOptions={FIT} />
            {!selected && (
              <MiniMap
                position="top-right"
                pannable
                zoomable
                style={{ width: 168, height: 104 }}
                nodeBorderRadius={6}
                nodeColor={(n) => (n.type === 'human' ? 'var(--accent)' : `var(--${(n.data as FlowNodeData).agent ?? 'claude'})`)}
              />
            )}
          </ReactFlow>

          {/* 左上：正在查看的运行 */}
          {viewSummary && (
            <div className="canvas-header">
              <StatusDot tone={runTone(viewSummary.status)} pulse={viewSummary.status === 'running'} />
              <span className="canvas-header-title" title={viewSummary.title}>
                {viewSummary.title}
              </span>
              <span className="canvas-header-note">
                {viewSummary.kind === 'chat'
                  ? '对话任务 · 由 Claude 分工，画布不反映此任务'
                  : viewSummary.workflowName !== wf.name
                    ? `来自工作流「${viewSummary.workflowName}」`
                    : '工作流运行'}
              </span>
              <IconButton size="sm" icon="x" label="退出查看，回到编辑" onClick={() => selectRun(null)} />
            </div>
          )}

          {/* 待确认的人工节点 */}
          {runActive && waitingNodes.length > 0 && (
            <div className="canvas-approvals">
              {waitingNodes.map((id) => (
                <ActionCard key={id} icon="hand" title={<>等待你确认：{titleOf(id)}</>}>
                  <Button size="sm" variant="primary" onClick={() => approve(id, true)}>
                    批准
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => approve(id, false)}>
                    驳回
                  </Button>
                </ActionCard>
              ))}
            </div>
          )}

          {/* 右上：节点编辑 */}
          {selected && (
            <div className="canvas-inspector">
              <IconButton size="sm" icon="x" label="关闭" className="canvas-inspector-close" onClick={() => setSelectedId(null)} />
              <Inspector
                node={selected}
                onChange={(p) => updateNodeData(selected.id, p)}
                onDelete={() => deleteNode(selected.id)}
              />
            </div>
          )}

          {/* 底部：与对话输入框同款的操作坞——运行位置、添加节点、保存与运行 */}
          <div className="canvas-dock-wrap">
            <div className={`composer-card canvas-dock ${busy && viewRunId ? 'is-busy' : ''}`}>
              <div className="composer-chips">
                <Chip icon="monitor" readOnly title="Agent 在本机运行">
                  此计算机
                </Chip>
                <Chip icon="folder" caret title={`工作目录：${wf.workspace}（点击更换）`} onClick={pickWorkspace}>
                  {baseName(wf.workspace)}
                </Chip>
                <span className="composer-spacer" />
                <span className="dock-hint">点击节点编辑 · 拖动节点边缘圆点连线</span>
              </div>
              <div className="composer-body dock-body">
                <span className="dock-label">添加节点</span>
                {(['claude', 'codex', 'antigravity'] as AgentId[]).map((a) => (
                  <Button key={a} size="sm" variant="soft" pill className="dock-add" onClick={() => addNode('agent', a)} title={`添加 ${AGENT_LABELS[a]} 节点`}>
                    <AgentAvatar agent={a} size="sm" /> <span className="dock-add-text">{AGENT_LABELS[a]}</span>
                  </Button>
                ))}
                <Button size="sm" variant="soft" pill className="dock-add" onClick={() => addNode('human')} title="添加人工确认节点">
                  <span className="dock-human">
                    <Icon name="hand" size={12} />
                  </span>
                  <span className="dock-add-text">人工确认</span>
                </Button>
                <span className="composer-spacer" />
                <Button size="sm" variant="ghost" icon={saved ? 'check' : 'save'} onClick={save} disabled={saved} title="保存工作流">
                  <span className="dock-add-text">{saved ? '已保存' : '保存'}</span>
                </Button>
                {busy && viewRunId ? (
                  <RoundButton icon="stop" tone="stop" label="停止运行" onClick={stop} />
                ) : (
                  <RoundButton icon="play" label="运行工作流" onClick={run} />
                )}
              </div>
            </div>
          </div>
        </main>
      )}

      <aside className="rightbar">
        {error && mainView !== 'chat' && (
          <Banner className="rightbar-banner" onClose={() => setError(null)}>
            {error}
          </Banner>
        )}
        <div className="panel-mode">
          <TaskProgress kind={viewKind} nodes={chatNodes} states={nodeStates} hasRun={!!viewRunId} />
          {permissionCards}
          {viewRunId && <RunLog events={viewEvents} titleOf={titleOf} />}
        </div>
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
  interrupted: '已中断',
};

/** 对话视图右侧：团队成员与子任务进度 */
function TaskProgress({
  kind,
  nodes,
  states,
  hasRun,
}: {
  kind: RunKind | null;
  nodes: Record<string, ChatNodeInfo>;
  states: Record<string, NodeRunState>;
  hasRun: boolean;
}): React.JSX.Element {
  const tasks = Object.entries(nodes).filter(([id]) => id !== 'lead');
  if (kind === 'workflow') {
    return (
      <Section title="工作流进度" className="progress">
        {tasks.map(([id, n]) => (
          <div key={id} className="progress-row">
            <AgentAvatar agent={n.agent} size="sm" />
            <span className="progress-title" title={n.title}>
              {n.agent ? `${AGENT_LABELS[n.agent]} · ` : ''}
              {n.title}
            </span>
            <Pill tone={nodeTone(states[id])}>{STATE_LABEL[states[id] ?? 'pending']}</Pill>
          </div>
        ))}
      </Section>
    );
  }
  return (
    <Section title="任务进度" className="progress">
      <div className="progress-row lead">
        <AgentAvatar agent="claude" size="sm" />
        <span className="progress-title">Claude · 总负责人</span>
        <Pill tone={nodeTone(states.lead)}>{states.lead ? STATE_LABEL[states.lead] : hasRun ? '空闲' : '待命'}</Pill>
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
            <Pill tone={nodeTone(states[id])}>{STATE_LABEL[states[id] ?? 'pending']}</Pill>
          </div>
        ))
      )}
    </Section>
  );
}

/** 节点尺寸测量完成后适配视图（fitView 属性在测量前执行，首屏会裁切节点） */
function AutoFit(): null {
  const ready = useNodesInitialized();
  const rf = useReactFlow();
  useEffect(() => {
    if (!ready) return;
    // 头像图标异步加载后节点尺寸会再变化，稍后再适配一次
    const fit = (): void => void rf.fitView(FIT);
    fit();
    const t = setTimeout(fit, 500);
    return () => clearTimeout(t);
  }, [ready, rf]);
  return null;
}

function stripRunState(d: FlowNodeData): WorkflowNodeData {
  const { runState: _omit, ...rest } = d;
  return rest;
}
