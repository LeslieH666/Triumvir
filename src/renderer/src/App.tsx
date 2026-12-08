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
import { AGENT_LABELS, type AgentId, type ChatSendOptions, type RoleAssignment, type RoleScores, type NodeRunState, type RunKind, type RunSummary, type TaskFailReason, type Workflow, type WorkflowNodeData } from '@shared/types';
import { AgentAvatar } from './components/AgentAvatar';
import { ChatView, type ChatNodeInfo } from './components/ChatView';
import { baseName } from './platform';
import { ContextPanel } from './components/ContextPanel';
import { TeamPanel } from './components/TeamPanel';
import { SettingsView, type SettingsCategory } from './components/SettingsView';
import { FlowNode, type FlowNodeData } from './components/FlowNode';
import { HistorySidebar } from './components/HistorySidebar';
import { ActionCard, Banner, Button, Capped, Chip, Icon, IconButton, Pill, ResizeHandle, RoundButton, Section, Segmented, StatusDot, clamp, focusInLayer, isComposing, nodeTone, runTone, usePersisted } from './ui';
import { ThemeToggle } from './components/ThemeSwitch';
import { Inspector } from './components/Inspector';
import { RunLog } from './components/RunLog';
import { Gallery } from './ui/Gallery';
import { useRunView } from './run/useRunView';
import { FAIL_REASON_LABELS, FAIL_REASON_SHORT, isMemberTask, type TaskResultInfo } from './run/deriveChat';
import { availabilityReason, expectedLead, useAvailability } from './availabilityStore';
import { RewindDialog, type RewindRequest } from './components/RewindDialog';
import { BranchSwitcher, CheckoutDialog, WorkspaceHeadBanner } from './components/Branches';
import { UpdateEntry } from './components/Update';
import { TrashEntry } from './components/Trash';
import { branchFamily, descendants, sameFamily } from './run/branches';
import { DevicePicker } from './components/DevicePicker';
import { ConnectWizard } from './components/ConnectWizard';
import { DesignView } from './design/DesignView';
import { AddDeviceDialog } from './components/Devices';
import { DeviceManager } from './components/DeviceManager';
import { RemoteBrowser } from './components/RemoteBrowser';
import { RemoteConnBanner } from './components/RemoteConnBanner';
import { CONN_LABELS, connState, hostLabel, isConnected, setLocation, useRemote } from './remoteStore';
import { LOCAL_HOST, hostOf, isRemote, parseWorkspace } from './workspaceUri';

type RFNode = Node<FlowNodeData>;
/** 工作视图（持久化，重启后恢复）与整页视图（组件库 / 设置，不持久化，叠在工作视图之上） */
type WorkView = 'chat' | 'canvas' | 'design';
type Overlay = 'library' | 'settings';
type MainView = WorkView | Overlay;
export const isWorkView = (v: string): v is WorkView => v === 'chat' || v === 'canvas' || v === 'design';
/** 右栏宽度（px）：拖动左边缘调整，双击恢复默认 */
const RIGHTBAR = { min: 280, max: 560, default: 300 };
const nodeTypes = { agent: FlowNode, human: FlowNode };
/** 适配视图时四周留白（像素）：顶部让出查看提示，底部让出操作坞 */
/** 对话所在设备：记录的 host，旧记录按工作区 URI 推断 */
const runHost = (r: Pick<RunSummary, 'host' | 'workspace'> | null | undefined): string => r?.host ?? hostOf(r?.workspace);
const CANVAS_LOCAL_ONLY = '工作流画布暂只支持在此计算机运行。要让 Agent 在远程设备上工作，请切换到对话。';

/** 远程目录浏览的用途：新对话的项目 / 新建项目 / 重新定位失效的项目 */
type BrowseIntent = { host: string; mode: 'chat' | 'project' | 'relocate'; oldWs?: string; initialPath?: string };

/** ⌘,（macOS）/ Ctrl+,（其他平台） */
export function isSettingsShortcut(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>, platform: string): boolean {
  if (e.key !== ',' || e.altKey || e.shiftKey) return false;
  return platform === 'darwin' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

const FIT = { padding: { top: 72, right: 56, bottom: 150, left: 56 }, maxZoom: 1.05 };

export function App(): React.JSX.Element {
  // ---- 工作流编辑 ----
  const [wf, setWf] = useState<Workflow | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<RFNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saved, setSaved] = useState(true);

  // ---- 布局 ----
  const [leftCollapsed, setLeftCollapsed] = usePersisted<boolean>('leftCollapsed', false);
  /** 设计视图左侧的设计项目栏（与对话历史栏分开记忆） */
  const [designSideCollapsed, setDesignSideCollapsed] = usePersisted<boolean>('designSideCollapsed', false);
  // 主区域：对话（与 Claude 交流）、画布（编排工作流），或整页的组件库 / 设置。
  // 只持久化工作视图；旧版本存下的 'settings' / 'library' 会回退为对话
  const [workView, setWorkView] = usePersisted<WorkView>('mainView', 'chat', isWorkView);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const mainView: MainView = overlay ?? workView;
  /** 对话 / 画布中最近使用的一个：切到「设计」时它保持挂载（只隐藏），切回来状态原样保留 */
  const [flowView, setFlowView] = useState<'chat' | 'canvas'>(workView === 'canvas' ? 'canvas' : 'chat');
  useEffect(() => {
    if (workView !== 'design') setFlowView(workView);
  }, [workView]);
  const baseView = workView === 'design' ? flowView : workView;
  /** 设计视图首次打开后保持挂载 */
  const [designMounted, setDesignMounted] = useState(workView === 'design');
  useEffect(() => {
    if (workView === 'design') setDesignMounted(true);
  }, [workView]);
  const flowHidden = !!overlay || workView === 'design';
  /** 设计是独立功能：进入设计视图（含从设计打开的设置页）时不显示对话历史栏，左侧由设计项目栏占据 */
  const inDesign = workView === 'design';
  const leftHidden = leftCollapsed || inDesign;
  const setMainView = useCallback(
    (v: MainView) => {
      if (isWorkView(v)) {
        setWorkView(v);
        setOverlay(null);
      } else setOverlay(v);
    },
    [setWorkView],
  );
  const [rightWidth, setRightWidth] = usePersisted<number>('rightbarWidth', RIGHTBAR.default);
  const [settingsCategory, setSettingsCategory] = usePersisted<string>('settingsCategory', 'general');
  const openSettings = useCallback(
    (c?: SettingsCategory) => {
      if (c) setSettingsCategory(c);
      setOverlay('settings');
    },
    [setSettingsCategory],
  );
  /** 关闭设置 / 组件库：回到进入前的工作视图（对话或画布） */
  const closeOverlay = useCallback(() => setOverlay(null), []);
  // ⌘,（macOS）/ Ctrl+,（Windows）打开设置；输入法组字中、焦点在弹窗里时不触发（普通输入框里可以）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!isSettingsShortcut(e, window.hub.platform)) return;
      if (e.defaultPrevented || isComposing(e) || focusInLayer() || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      openSettings();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openSettings]);
  /** 共享上下文：在区块内点击或展开时递增，ContextPanel 据此清除当前层的新写入提示 */
  const [contextSeen, setContextSeen] = useState(0);

  // ---- 运行历史 & 当前查看的运行 ----
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const view = useRunView({ runs, onRunStarted: (kind) => setMainView(kind === 'chat' ? 'chat' : 'canvas') });
  const { viewRunId, events: viewEvents, selectRun, derived, runActive, busy } = view;
  const [error, setError] = useState<string | null>(null);
  // 新对话使用的工作区（记住上次的选择）
  const [chatWorkspace, setChatWorkspace] = usePersisted<string>('chatWorkspace', '');
  /** 用户新建（打开）的项目：还没有对话时也显示在侧栏 */
  const [projects, setProjects] = usePersisted<string[]>('projects', []);
  /** 新对话的运行位置：'local' 或设备 id（远程时 chatWorkspace 为 ssh:// URI 或空） */
  const [chatHostRaw, setChatHost] = usePersisted<string>('chatHost', LOCAL_HOST);
  const chatHost = chatWorkspace ? hostOf(chatWorkspace) : chatHostRaw;
  const [defaultWorkspace, setDefaultWorkspace] = useState('');
  const remote = useRemote();
  /** 连接向导；select：连上后切换为新对话的运行位置；then：连上后继续打开目录浏览 */
  const [wizard, setWizard] = useState<{ host: string; select: boolean; then?: BrowseIntent } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  /** 设备管理对话框；host：打开时选中的设备 */
  const [manage, setManage] = useState<{ host?: string } | null>(null);
  const [browse, setBrowse] = useState<BrowseIntent | null>(null);

  useEffect(() => {
    void window.hub.workflowList().then((list) => {
      const first = list[0];
      setWf(first);
      setNodes(first.nodes.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })));
      setEdges(first.edges.map((e) => ({ ...e })));
    });
    void window.hub.runsList().then(setRuns);
    void window.hub.appInfo().then((info) => {
      setDefaultWorkspace(info.defaultWorkspace);
      if (!localStorage.getItem('chatWorkspace')) setChatWorkspace(info.defaultWorkspace);
    });
    return window.hub.onRunsChanged(setRuns);
  }, [setNodes, setEdges]);

  const nodeStates = derived.nodeStates;
  const chatNodes = derived.nodes;
  const viewSummary = view.summary;
  const viewKind = view.kind;
  const viewWorkspace = view.workspace ?? chatWorkspace;
  const pendingPermissions = derived.pendingPermissions;
  const lifecycle = viewSummary?.lifecycle;
  const contextWorkspace = viewRunId ? viewWorkspace : chatWorkspace;

  // ---- 运行位置（§9） ----
  /** 当前运行位置：查看中的对话所在设备；未开始的对话为选择的设备；画布只支持本机 */
  const location = viewRunId
    ? viewKind === 'chat'
      ? runHost(viewSummary ?? { workspace: view.workspace })
      : LOCAL_HOST
    : mainView === 'canvas'
      ? LOCAL_HOST
      : chatHost;
  useEffect(() => setLocation(location), [location]);
  const locationRemote = location !== LOCAL_HOST;
  const locationLabel = hostLabel(remote.hosts, location);
  const locationStatus = remote.statuses[location];
  const locationState = connState(locationStatus);
  const viewRemote = isRemote(view.workspace);

  // ---- 分支 / 编辑重来 ----
  const [rewindReq, setRewindReq] = useState<RewindRequest | null>(null);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  /** 工作区文件当前对应的对话；与打开的分支不同（且属于同一分支族）时提示切换文件 */
  const [head, setHead] = useState<{ workspace: string; runId: string | null } | null>(null);
  const [headDismissed, setHeadDismissed] = useState<string | null>(null);
  const isChatRun = !!viewRunId && viewKind === 'chat';
  useEffect(() => {
    const ws = view.workspace;
    if (!isChatRun || !ws) return setHead(null);
    let alive = true;
    window.hub.workspaceHead(ws).then(
      (runId) => alive && setHead({ workspace: ws, runId }),
      () => alive && setHead(null),
    );
    return () => {
      alive = false;
    };
    // runs 变化（每轮结束、checkout 后）时重新查询
  }, [isChatRun, viewRunId, view.workspace, runs]);
  const family = useMemo(() => (isChatRun && viewRunId ? branchFamily(runs, viewRunId) : []), [isChatRun, viewRunId, runs]);
  const headRun = head?.runId ? runs.find((r) => r.id === head.runId) : undefined;
  const showHeadBanner =
    isChatRun &&
    !!head?.runId &&
    head.runId !== viewRunId &&
    head.workspace === view.workspace &&
    sameFamily(runs, head.runId, viewRunId!) &&
    !runActive &&
    lifecycle !== 'archived' &&
    lifecycle !== 'missing' &&
    headDismissed !== `${viewRunId}:${head.runId}`;
  const rewindBlocked = busy
    ? '请停止当前任务或等待本轮结束，再创建分支'
    : lifecycle === 'archived'
      ? '对话已归档，请先恢复'
      : lifecycle === 'missing'
        ? '项目文件夹不存在，请先重新定位'
        : null;

  // 欢迎语按项目评审结果（若有）+ 可用性预览分工
  const [projectRoles, setProjectRoles] = useState<{ roles: RoleAssignment; scores?: RoleScores } | null>(null);
  useEffect(() => {
    if (viewRunId || !chatWorkspace) return;
    let alive = true;
    window.hub.projectRoles(chatWorkspace).then(
      (r) => alive && setProjectRoles(r),
      () => alive && setProjectRoles(null),
    );
    return () => {
      alive = false;
    };
  }, [viewRunId, chatWorkspace]);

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
  /** 执行操作，出错时在界面上提示；返回是否成功 */
  const guard = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      setError(null);
      await fn();
      return true;
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      return false;
    }
  };

  const save = (): Promise<boolean> =>
    guard(async () => {
      const w = currentWorkflow();
      if (w) await window.hub.workflowSave(w);
      setSaved(true);
    });

  const run = (): Promise<boolean> =>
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
    if (chatHost !== LOCAL_HOST) return openBrowser({ host: chatHost, mode: 'chat' });
    const dir = await window.hub.pickDirectory();
    if (dir) setChatWorkspace(dir);
  };

  /** 远程目录浏览：从当前项目所在位置开始（同一设备时） */
  const openBrowser = (b: BrowseIntent): void => {
    const cur = b.oldWs ?? chatWorkspace;
    const initialPath = isRemote(cur) && hostOf(cur) === b.host ? parseWorkspace(cur).path : undefined;
    const next = { ...b, initialPath: b.initialPath ?? initialPath };
    // 浏览需要已连接：未连接时先走连接向导，连上后再打开
    if (!isConnected(remote.statuses[b.host])) return setWizard({ host: b.host, select: false, then: next });
    setBrowse(next);
  };

  /** 切换新对话的运行位置：沿用该设备最近的项目；远程设备还没有项目时打开目录浏览 */
  const selectHost = (h: string): void => {
    setChatHost(h);
    const recent = allWorkspaces.filter((w) => hostOf(w) === h);
    const ws = recent[0] ?? (h === LOCAL_HOST ? defaultWorkspace : '');
    setChatWorkspace(ws);
    if (!ws && h !== LOCAL_HOST) openBrowser({ host: h, mode: 'chat', initialPath: undefined });
  };

  const onBrowsePick = (uri: string): void => {
    const b = browse;
    setBrowse(null);
    if (!b) return;
    if (b.mode === 'relocate' && b.oldWs) {
      void guard(async () => {
        const n = await window.hub.runsRelocate(b.oldWs!, uri);
        if (n === 0) throw new Error(`未找到与「${baseName(b.oldWs!)}」匹配的项目记录，请重新选择文件夹`);
        if (chatWorkspace === b.oldWs) setChatWorkspace(uri);
        if (projects.includes(b.oldWs!)) setProjects(projects.map((p) => (p === b.oldWs ? uri : p)));
      });
      return;
    }
    if (b.mode === 'project') setProjects([uri, ...projects.filter((p) => p !== uri)]);
    setChatHost(b.host);
    setChatWorkspace(uri);
    if (b.mode === 'project') newChat(uri);
  };

  const chatSend = (text: string, opts?: ChatSendOptions): Promise<boolean> =>
    guard(async () => {
      // 运行中发送会排队（queue-added 事件会显示为已排队气泡）
      if (viewRunId && viewKind === 'chat') await window.hub.chatSend(viewRunId, text, opts);
      else {
        // 新对话：run-started 事件会自动把它设为当前查看的运行
        await window.hub.chatStart(chatWorkspace, text, opts);
      }
    });

  const respondPermission = (requestId: string, allow: boolean): void => {
    void guard(() => window.hub.respondPermission(requestId, allow));
  };

  // 最近使用的项目：当前选择 + 新建的项目 + 历史记录中出现过的工作区；菜单只列当前设备的
  const allWorkspaces = useMemo(() => {
    const list = [chatWorkspace, ...projects, ...runs.map((r) => r.workspace ?? '')].filter(Boolean);
    return [...new Set(list)];
  }, [chatWorkspace, projects, runs]);
  const recentWorkspaces = useMemo(() => allWorkspaces.filter((w) => hostOf(w) === chatHost).slice(0, 8), [allWorkspaces, chatHost]);

  const newProject = async (): Promise<void> => {
    if (chatHost !== LOCAL_HOST) return openBrowser({ host: chatHost, mode: 'project' });
    const dir = await window.hub.pickDirectory();
    if (!dir) return;
    setProjects([dir, ...projects.filter((p) => p !== dir)]);
    newChat(dir);
  };

  const newChat = (workspace?: string): void => {
    if (workspace) {
      setChatHost(hostOf(workspace));
      setChatWorkspace(workspace);
    }
    selectRun(null);
    setMainView('chat');
  };

  const openRun = (id: string): void => {
    selectRun(id);
    const kind = runs.find((r) => r.id === id)?.kind;
    setMainView(kind === 'chat' ? 'chat' : 'canvas');
  };

  const unarchive = (id: string): Promise<boolean> => guard(() => window.hub.runsUnarchive(id));

  /** 工作区被移动后：选择新位置，按 .triumvir/project.json 匹配并更新该项目的所有记录 */
  const relocate = (oldWs: string): Promise<boolean> =>
    guard(async () => {
      if (isRemote(oldWs)) return openBrowser({ host: hostOf(oldWs), mode: 'relocate', oldWs });
      const dir = await window.hub.pickDirectory();
      if (!dir) return;
      const n = await window.hub.runsRelocate(oldWs, dir);
      if (n === 0) throw new Error(`未找到与「${baseName(oldWs)}」匹配的项目记录，请重新选择文件夹`);
      if (chatWorkspace === oldWs) setChatWorkspace(dir);
      if (projects.includes(oldWs)) setProjects(projects.map((p) => (p === oldWs ? dir : p)));
    });

  const cancelTask = (taskId: string): Promise<boolean> =>
    viewRunId ? guard(() => window.hub.taskCancel(viewRunId, taskId)) : Promise.resolve(false);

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

  const manageDevices = (hostId?: string): void => setManage({ host: hostId });
  // 远程运行位置：设备未连接 / 还没有选择项目文件夹时不能发送
  const locationBlocked =
    !locationRemote || (viewRunId && viewKind !== 'chat')
      ? null
      : !isConnected(locationStatus)
        ? locationState === 'reconnecting'
          ? `正在重新连接 ${locationLabel}，连上后即可发送`
          : `${locationLabel}${CONN_LABELS[locationState]}，请先连接设备`
        : !viewRunId && !chatWorkspace
          ? `请先选择 ${locationLabel} 上的项目文件夹`
          : null;
  const showConnBanner = !!viewRunId && viewKind === 'chat' && locationRemote && locationState !== 'connected' && lifecycle !== 'archived';

  const chatProps = {
    runId: viewRunId,
    kind: viewKind,
    derived,
    restore: view.restore,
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
    onQueueEdit: (id: string, text: string) => (viewRunId ? guard(() => window.hub.queueEdit(viewRunId, id, text)) : Promise.resolve(false)),
    onQueueWithdraw: (id: string) => (viewRunId ? guard(() => window.hub.queueWithdraw(viewRunId, id)) : Promise.resolve(false)),
    onTaskCancel: cancelTask,
    onFollowUp: (nodeId: string, text: string) =>
      viewRunId && void guard(() => window.hub.runsFollowUp(viewRunId, nodeId, text)),
    hasOlder: view.hasOlder,
    loadingOlder: view.loadingOlder,
    startIndex: view.startIndex,
    onLoadOlder: view.loadOlder,
    lifecycle: isChatRun ? lifecycle : undefined,
    onUnarchive: viewRunId ? () => unarchive(viewRunId) : undefined,
    onRelocate: view.workspace ? () => relocate(view.workspace!) : undefined,
    onRewind: isChatRun ? setRewindReq : undefined,
    rewindBlocked,
    runTitle: (id: string) => runs.find((r) => r.id === id)?.title,
    onOpenRun: (id: string) => openRun(id),
    projectRoles,
    device: (
      <DevicePicker
        value={location}
        locked={!!viewRunId}
        onSelect={selectHost}
        onConnect={(h) => setWizard({ host: h, select: true })}
        onAddDevice={() => setAddOpen(true)}
        onManage={() => manageDevices()}
      />
    ),
    remoteLabel: locationRemote ? locationLabel : undefined,
    locationBlocked,
    topBanner:
      showConnBanner || showHeadBanner ? (
        <>
          {showConnBanner && (
            <RemoteConnBanner
              label={locationLabel}
              state={locationState}
              detail={locationStatus?.detail}
              running={runActive}
              onReconnect={() => setWizard({ host: location, select: false })}
            />
          )}
          {showHeadBanner && (
            <WorkspaceHeadBanner
              headTitle={headRun?.title}
              onCheckout={() => setCheckoutOpen(true)}
              onClose={() => setHeadDismissed(`${viewRunId}:${head!.runId}`)}
            />
          )}
        </>
      ) : null,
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

  /** 侧栏底部：设置 · 更新 · 回收站（对话历史栏与设计项目栏共用） */
  const sidebarFoot = (
    <footer className="sidebar-foot">
      <button
        type="button"
        className={`sidebar-foot-btn ${mainView === 'settings' ? 'is-active' : ''}`}
        title={mainView === 'settings' ? '关闭设置' : `打开设置（${window.hub.platform === 'darwin' ? '⌘,' : 'Ctrl+,'}）`}
        onClick={() => (mainView === 'settings' ? closeOverlay() : openSettings())}
      >
        <Icon name="settings" size={13} />
        <span>设置</span>
      </button>
      <UpdateEntry />
      <span className="sidebar-foot-spacer" />
      <TrashEntry />
    </footer>
  );

  return (
    <div
      className={`app view-${mainView} ${leftHidden ? 'left-collapsed' : ''} ${overlay ? 'is-full-page' : ''}`}
      style={{ '--rightbar-w': `${clamp(rightWidth, RIGHTBAR.min, RIGHTBAR.max)}px` } as React.CSSProperties}
    >
      <header className="toolbar">
        {inDesign ? (
          // 设计视图里，这个按钮改为折叠设计项目栏；从设计打开设置页时没有可折叠的侧栏，不显示
          !overlay && (
            <IconButton
              icon="sidebar"
              label={designSideCollapsed ? '展开设计项目栏' : '收起设计项目栏'}
              onClick={() => setDesignSideCollapsed(!designSideCollapsed)}
            />
          )
        ) : (
          <IconButton
            icon="sidebar"
            label={leftCollapsed ? '展开侧边栏' : '收起侧边栏'}
            onClick={() => setLeftCollapsed(!leftCollapsed)}
          />
        )}
        <Segmented<MainView>
          value={overlay ? null : workView}
          onChange={setMainView}
          options={[
            { value: 'chat', label: '对话', icon: 'chat' },
            { value: 'canvas', label: '画布', icon: 'workflow' },
            { value: 'design', label: '设计', icon: 'image' },
          ]}
        />
        <div className="toolbar-title">
          {mainView === 'library' ? (
            <span className="toolbar-title-text">组件库</span>
          ) : mainView === 'settings' ? (
            <span className="toolbar-title-text">设置</span>
          ) : mainView === 'design' ? (
            <span className="toolbar-title-text">设计</span>
          ) : mainView === 'chat' ? (
            <>
              <span className="toolbar-title-text">{viewSummary?.title ?? '新对话'}</span>
              {viewRunId && <BranchSwitcher family={family} currentId={viewRunId} onSelect={openRun} />}
            </>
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
        {flowHidden && pendingPermissions.length > 0 && (
          <Button size="sm" variant="soft" icon="shield" className="toolbar-perm-notice" onClick={() => (overlay ? closeOverlay() : setMainView(flowView))}>
            有 {pendingPermissions.length} 个权限请求待处理
          </Button>
        )}
        <div className="spacer" />
        <ThemeToggle />
      </header>

      {!leftHidden && (
        <aside className="sidebar">
          <div className="sidebar-scroll">
            <HistorySidebar
              runs={runs}
              activeId={viewRunId}
              onSelect={openRun}
              onNew={newChat}
              projects={projects}
              onNewProject={() => void newProject()}
              onRemoveProject={(ws) => setProjects(projects.filter((p) => p !== ws))}
              onRename={(id, t) => void window.hub.runsRename(id, t)}
              onDelete={(id, withBranches) =>
                void guard(async () => {
                  const gone = withBranches ? [id, ...descendants(runs, id).map((r) => r.id)] : [id];
                  await window.hub.runsDelete(id, withBranches);
                  if (viewRunId && gone.includes(viewRunId)) selectRun(null);
                })
              }
              onUnarchive={(id) => void unarchive(id)}
              onRelocate={(ws) => void relocate(ws)}
              showTrash={false}
            />
          </div>
          {sidebarFoot}
        </aside>
      )}

      {overlay === 'library' && (
        <main className="library-main">
          <Gallery onClose={closeOverlay} />
        </main>
      )}
      {overlay === 'settings' && (
        <main className="settings-main">
          <SettingsView
            category={settingsCategory}
            onCategory={setSettingsCategory}
            onClose={closeOverlay}
            onAddDevice={() => setAddOpen(true)}
            onConnectDevice={(h) => setWizard({ host: h, select: false })}
            onManageDevices={manageDevices}
            onOpenLibrary={() => setOverlay('library')}
          />
        </main>
      )}
      {/* 工作视图在组件库 / 设置打开时保持挂载（只用样式隐藏），输入框草稿、附件、滚动位置都原样保留 */}
      {designMounted && (
        <main className="design-main work-main" data-view-hidden={overlay || workView !== 'design' ? '' : undefined}>
          <DesignView
            active={workView === 'design' && !overlay}
            sideCollapsed={designSideCollapsed}
            footer={inDesign ? sidebarFoot : undefined}
            onOpenApiSettings={() => openSettings('imageApi')}
          />
        </main>
      )}
      {baseView === 'chat' ? (
        <main className="chat-main work-main" data-view-hidden={flowHidden ? '' : undefined}>
          {error && (
            <Banner className="floating-banner" onClose={() => setError(null)}>
              {error}
            </Banner>
          )}
          <ChatView {...chatProps} layout="main" />
          {rewindReq && (
            <RewindDialog
              request={rewindReq}
              remote={viewRemote}
              onClose={() => setRewindReq(null)}
              onForked={(id) => {
                setRewindReq(null);
                // 新分支可能还没出现在 runs 列表里：直接按对话打开
                selectRun(id);
                setMainView('chat');
              }}
            />
          )}
          {checkoutOpen && viewRunId && (
            <CheckoutDialog
              runId={viewRunId}
              title={viewSummary?.title ?? ''}
              onClose={() => setCheckoutOpen(false)}
              onDone={() => setHead(view.workspace ? { workspace: view.workspace, runId: viewRunId } : null)}
            />
          )}
        </main>
      ) : (
        <main className={`canvas work-main ${selected ? 'has-inspector' : ''}`} data-view-hidden={flowHidden ? '' : undefined}>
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
                  ? `对话任务 · 由 ${AGENT_LABELS[derived.lead]} 分工，画布不反映此任务`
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
                <DevicePicker value={LOCAL_HOST} localOnlyReason={CANVAS_LOCAL_ONLY} onSelect={() => undefined} />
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

      {/* 右栏同样保持挂载：设置页打开期间共享上下文的写入也会记下来 */}
      <aside className="rightbar" data-view-hidden={flowHidden ? '' : undefined}>
        <ResizeHandle
          edge="left"
          label="右栏宽度"
          value={clamp(rightWidth, RIGHTBAR.min, RIGHTBAR.max)}
          min={RIGHTBAR.min}
          max={RIGHTBAR.max}
          defaultValue={RIGHTBAR.default}
          onChange={setRightWidth}
        />
        {error && workView !== 'chat' && (
          <Banner className="rightbar-banner" onClose={() => setError(null)}>
            {error}
          </Banner>
        )}
        <div className="panel-mode">
          {/* 待处理的权限请求放在最顶部，保证首屏可见 */}
          {permissionCards.length > 0 && <div className="rb-permissions">{permissionCards}</div>}
          <Capped id="team" cap={200} capVar="--cap-team" className="rb-team">
            <TeamPanel
              workspace={contextWorkspace}
              lead={viewRunId && viewKind === 'chat' ? derived.lead : undefined}
              onDetails={() => openSettings('agents')}
            />
          </Capped>
          <div className="rb-context" onPointerDownCapture={() => setContextSeen((n) => n + 1)}>
            <Capped id="context" cap={260} capVar="--cap-context">
              <ContextPanel
                runId={viewRunId && viewKind === 'chat' ? viewRunId : null}
                workspace={contextWorkspace}
                global={!!viewRunId && viewKind === 'workflow'}
                seen={contextSeen}
              />
            </Capped>
          </div>
          <Capped id="progress" cap={320} capVar="--cap-progress" className="rb-progress">
            <TaskProgress
              kind={viewKind}
              nodes={chatNodes}
              states={nodeStates}
              results={derived.taskResults}
              lead={viewRunId ? derived.lead : undefined}
              hasRun={!!viewRunId}
              onCancel={viewKind === 'chat' && runActive ? (id) => void cancelTask(id) : undefined}
            />
          </Capped>
          {viewRunId && (
            <Capped id="log" cap={280} capVar="--cap-log" align="end" className="rb-log">
              <RunLog events={viewEvents} titleOf={titleOf} />
            </Capped>
          )}
        </div>
      </aside>

      {manage && (
        <DeviceManager
          initialHost={manage.host}
          onClose={() => setManage(null)}
          onAdd={() => setAddOpen(true)}
          onConnect={(h) => setWizard({ host: h, select: false })}
        />
      )}
      {addOpen && (
        <AddDeviceDialog
          onClose={() => setAddOpen(false)}
          onAdded={(h) => {
            setAddOpen(false);
            setWizard({ host: h.id, select: !viewRunId });
          }}
        />
      )}
      {wizard && (
        <ConnectWizard
          key={wizard.host}
          hostId={wizard.host}
          onClose={() => setWizard(null)}
          onConnected={(h) => {
            setWizard(null);
            if (wizard.then) setBrowse(wizard.then);
            else if (wizard.select && !viewRunId) selectHost(h);
          }}
        />
      )}
      {browse && (
        <RemoteBrowser
          hostId={browse.host}
          hostLabel={hostLabel(remote.hosts, browse.host)}
          initialPath={browse.initialPath}
          onClose={() => setBrowse(null)}
          onPick={onBrowsePick}
        />
      )}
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
  results,
  lead: currentLead,
  hasRun,
  onCancel,
}: {
  kind: RunKind | null;
  nodes: Record<string, ChatNodeInfo>;
  states: Record<string, NodeRunState>;
  results: Record<string, TaskResultInfo>;
  /** 对话本轮的统筹；未开始对话时不传，按可用性推断 */
  lead?: AgentId;
  hasRun: boolean;
  onCancel?(taskId: string): void;
}): React.JSX.Element {
  const { map } = useAvailability();
  const lead = currentLead ?? expectedLead(map);
  const label = (id: string): string => {
    const s = states[id] ?? 'pending';
    const r = results[id];
    if (s === 'failed' && r?.reason) return FAIL_REASON_SHORT[r.reason as TaskFailReason];
    return STATE_LABEL[s];
  };
  // 没有标题也没有成员的条目信息不全（例如旧版本分页遗留），不显示
  const tasks = Object.entries(nodes).filter(([id, n]) => id !== 'lead' && (n.title || n.agent));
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
      {lead ? (
        <div className="progress-row lead">
          <AgentAvatar agent={lead} size="sm" />
          <span className="progress-title">{AGENT_LABELS[lead]} · 统筹</span>
          <Pill tone={nodeTone(states.lead)}>{states.lead ? STATE_LABEL[states.lead] : hasRun ? '空闲' : '待命'}</Pill>
        </div>
      ) : (
        <div className="progress-row lead">
          <span className="progress-title is-unavailable">暂无统筹</span>
          <Pill tone="danger">无法开始</Pill>
        </div>
      )}
      {!currentLead && map && lead === 'codex' && (
        <div className="muted small progress-empty">{availabilityReason(map.claude)}，将由 Codex 担任统筹。</div>
      )}
      {!lead && map && (
        <div className="muted small progress-empty">
          Claude 和 Codex 都不可用，暂时无法开始对话（{availabilityReason(map.claude)}；{availabilityReason(map.codex)}）。
        </div>
      )}
      {tasks.length === 0 ? (
        lead && (
          <div className="muted small progress-empty">
            {hasRun ? `${AGENT_LABELS[lead]} 还没有分派任务。` : '发送需求后，统筹分派给各成员的任务会显示在这里。'}
          </div>
        )
      ) : (
        tasks.map(([id, n]) => (
          <div key={id} className="progress-row">
            <AgentAvatar agent={n.agent} size="sm" />
            <span className={`progress-title ${n.agent && map && map[n.agent]?.state !== 'ready' ? 'is-unavailable' : ''}`} title={n.title}>
              {n.agent ? AGENT_LABELS[n.agent] : ''} · {n.title}
            </span>
            {onCancel && states[id] === 'running' && isMemberTask(id) && (
              <IconButton size="sm" icon="stop" label="停止此成员" onClick={() => onCancel(id)} />
            )}
            <span title={results[id]?.reason ? FAIL_REASON_LABELS[results[id].reason!] : undefined}>
              <Pill tone={nodeTone(states[id])}>{label(id)}</Pill>
            </span>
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
