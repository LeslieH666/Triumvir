import type { CliPathSettings, UpdateSettings, UpdateStatus, RemoteCheck, RemoteDirEntry, RemoteHost, RemoteHostPatch, RemoteHostUsage, RemoteStatus, FileChange, CheckoutResult, ForkOptions, LifecycleSettings, RewindPreview, RunsGetOptions, TrashItem, AgentHealth, AgentId, AgentModels, AvailabilityMap, ChatSendOptions, ChatSendResult, ContextEntry, ContextWriteResult, ModelChoice, ModelSettings, PermissionMode, QuotaMap, RoleAssignment, RoleScores, RoleSettings, RunDetail, RunEvent, RunSummary, ThemeMode, Workflow } from '../shared/types';

/** 与 NodeJS.Platform 相同的取值；renderer 的 tsconfig 不含 node 类型，故在此展开 */
export type HubPlatform =
  | 'aix' | 'android' | 'darwin' | 'freebsd' | 'haiku' | 'linux' | 'openbsd' | 'sunos' | 'win32' | 'cygwin' | 'netbsd';

export interface HubApi {
  design: DesignApi;
  /** 当前操作系统（process.platform），同步只读 */
  readonly platform: HubPlatform;
  agentsHealth(): Promise<AgentHealth[]>;
  /** 各 Agent 的头像（本机应用图标的 data URL） */
  agentIcons(): Promise<Partial<Record<AgentId, string>>>;
  agentModels(refresh?: boolean): Promise<AgentModels>;
  agentQuota(refresh?: boolean): Promise<QuotaMap>;
  onQuotaChanged(cb: (q: QuotaMap) => void): () => void;
  modelSettings(): Promise<ModelSettings>;
  setModel(agent: AgentId, choice: ModelChoice): Promise<ModelSettings>;
  themeMode(): Promise<ThemeMode>;
  setThemeMode(mode: ThemeMode): Promise<ThemeMode>;
  permissionMode(): Promise<PermissionMode>;
  setPermissionMode(mode: PermissionMode): Promise<PermissionMode>;
  roleSettings(): Promise<RoleSettings>;
  setRoleSettings(r: RoleSettings): Promise<RoleSettings>;
  /** 本机 CLI 自定义路径设置（Claude / Codex） */
  getCliPaths(): Promise<CliPathSettings>;
  /** 校验并保存自定义 CLI 路径（传 null 清除），保存后清缓存并刷新可用性 */
  setCliPath(agent: 'claude' | 'codex', path: string | null): Promise<{ ok: boolean; version?: string; error?: string }>;
  /** 打开系统文件选择框以选择本机 CLI 可执行文件 */
  pickCliPath(agent: 'claude' | 'codex'): Promise<string | null>;
  /** 某个项目最近一次方案评审得出的分工 */
  projectRoles(workspace: string): Promise<{ roles: RoleAssignment; scores?: RoleScores; at: number } | null>;
  /** scope：对话任务的 runId、project-<projectId>；省略为全局 */
  contextList(scope?: string): Promise<ContextEntry[]>;
  /** 用户写入；expectedVersion 不一致时返回冲突（不写入） */
  contextSet(scope: string, key: string, value: string, expectedVersion?: number): Promise<ContextWriteResult>;
  contextDelete(scope: string, key: string): Promise<void>;
  /** 把对话层条目提升到该对话所属项目的项目层（对话层保留原条目） */
  contextPromote(runId: string, key: string): Promise<ContextEntry>;
  /** 恢复某个历史版本（作为新版本写入） */
  contextRestore(scope: string, key: string, version: number): Promise<ContextEntry>;
  /** 工作区对应的项目层 scope（project-<projectId>），必要时创建 .triumvir/project.json */
  projectScope(workspace: string): Promise<string>;
  onContextChanged(cb: (e: { scope: string; list: ContextEntry[] }) => void): () => void;
  workflowList(): Promise<Workflow[]>;
  workflowSave(wf: Workflow): Promise<void>;
  workflowRun(wf: Workflow): Promise<string>;
  workflowCancel(runId: string): Promise<void>;
  workflowApprove(runId: string, nodeId: string, ok: boolean): Promise<void>;
  onRunEvent(cb: (ev: RunEvent) => void): () => void;
  runsList(): Promise<RunSummary[]>;
  /** 默认返回最近 500 条事件；opts.before 加载更早的 */
  runsGet(runId: string, opts?: RunsGetOptions): Promise<RunDetail | null>;
  /** 预览：保留前 keepTurns 轮时会回滚哪些内容 */
  chatRewindPreview(runId: string, keepTurns: number): Promise<RewindPreview>;
  /** 创建分支（编辑重来 / 重试 / 从这里分支），返回新 runId；原对话不变 */
  chatFork(runId: string, opts: ForkOptions): Promise<string>;
  /** 把工作区文件切换到该对话（分支）最近一轮结束时的状态 */
  chatCheckout(runId: string): Promise<CheckoutResult>;
  /** 预览切换文件会改动哪些文件 */
  chatCheckoutPreview(runId: string): Promise<{ files: FileChange[]; conflicts: string[] }>;
  /** 当前工作区文件对应的对话（最近一次运行或 checkout 的那个），用于提示“文件不是这个分支的状态” */
  workspaceHead(workspace: string): Promise<string | null>;
  /** 生命周期 */
  lifecycleSettings(): Promise<LifecycleSettings>;
  setLifecycleSettings(s: LifecycleSettings): Promise<LifecycleSettings>;
  /** 恢复归档对话为活跃 */
  runsUnarchive(runId: string): Promise<void>;
  /** 工作区被移动后重新定位：按 .triumvir/project.json 的 id 匹配，更新该项目所有记录 */
  runsRelocate(oldWorkspace: string, newWorkspace: string): Promise<number>;
  /** 删除会进入回收站（保留 7 天） */
  trashList(): Promise<TrashItem[]>;
  trashRestore(id: string): Promise<void>;
  trashPurge(id?: string): Promise<void>;
  runsRename(runId: string, title: string): Promise<void>;
  /** 删除进回收站；withBranches 同时删除其分支，否则分支变为独立对话 */
  runsDelete(runId: string, withBranches?: boolean): Promise<void>;
  runsFollowUp(runId: string, nodeId: string, text: string): Promise<void>;
  onRunsChanged(cb: (list: RunSummary[]) => void): () => void;
  chatStart(workspace: string, text: string, opts?: ChatSendOptions): Promise<string>;
  /** 运行中发送会排队，本轮成功结束后自动续跑 */
  chatSend(runId: string, text: string, opts?: ChatSendOptions): Promise<ChatSendResult>;
  /** 修改 / 撤回排队中的消息 */
  queueEdit(runId: string, id: string, text: string): Promise<void>;
  queueWithdraw(runId: string, id: string): Promise<void>;
  /** 只停止某个成员任务，结果以“被用户中止”交回总负责人 */
  taskCancel(runId: string, taskId: string): Promise<void>;
  /** 各 Agent 的可用性（30 秒缓存；refresh 强制重新检测） */
  agentsAvailability(refresh?: boolean): Promise<AvailabilityMap>;
  /** 启动未运行的 Agent 应用（目前仅 Antigravity），就绪后返回最新可用性 */
  agentLaunch(agent: AgentId): Promise<AvailabilityMap>;
  onAvailabilityChanged(cb: (m: AvailabilityMap) => void): () => void;
  /** 拖拽文件的本地路径（Electron webUtils.getPathForFile） */
  pathForFile(file: File): string;
  respondPermission(requestId: string, allow: boolean): Promise<void>;
  pickDirectory(): Promise<string | null>;
  // ---- 应用内更新 ----
  updateStatus(): Promise<UpdateStatus>;
  onUpdateStatus(cb: (s: UpdateStatus) => void): () => void;
  updateCheck(): Promise<UpdateStatus>;
  updateDownload(): Promise<UpdateStatus>;
  /** 退出并安装已下载的更新，然后重新打开；有运行中任务时由主进程弹确认 */
  updateInstall(): Promise<void>;
  updateSettings(): Promise<UpdateSettings>;
  setUpdateSettings(s: UpdateSettings): Promise<UpdateSettings>;
  // ---- 远程工作区（§9） ----
  /** 设备列表：~/.ssh/config 中的 Host + 手动添加的设备（包含 hidden 的设备，由界面过滤） */
  remoteHosts(): Promise<RemoteHost[]>;
  /** 手动添加设备（只保存目标、端口，不保存密码） */
  remoteAddHost(h: { label: string; target: string; port?: number }): Promise<RemoteHost>;
  /** 删除手动设备；ssh-config 设备抛错（改用 remoteSetHidden）。会先断开连接 */
  remoteRemoveHost(hostId: string): Promise<void>;
  /** 编辑设备；改 target / port 时会断开连接并清除已保存的指纹 */
  remoteUpdateHost(hostId: string, patch: RemoteHostPatch): Promise<RemoteHost>;
  /** 隐藏 / 恢复 ssh-config 设备；隐藏时会先断开连接 */
  remoteSetHidden(hostId: string, hidden: boolean): Promise<void>;
  /** 使用情况：对话数、进行中的对话、用过的工作区 */
  remoteUsage(hostId: string): Promise<RemoteHostUsage>;
  /** 卸载远程组件：停止 daemon 并删除远程 ~/.triumvir-host；有进行中的对话时抛错；不动远程工作区文件 */
  remoteUninstall(hostId: string): Promise<void>;
  /** 连接：必要时进入 needs-trust（等待 remoteTrust）或 deploying，进度经 onRemoteStatus 推送 */
  remoteConnect(hostId: string): Promise<RemoteStatus>;
  remoteDisconnect(hostId: string): Promise<void>;
  /** 用户确认指纹后写入 known_hosts 并继续连接 */
  remoteTrust(hostId: string, fingerprint: string): Promise<RemoteStatus>;
  remoteStatus(hostId?: string): Promise<RemoteStatus[]>;
  onRemoteStatus(cb: (s: RemoteStatus) => void): () => void;
  /** 连接向导：逐项检测（ssh、平台、Node、npm、磁盘、部署、远程登录） */
  remoteCheck(hostId: string): Promise<RemoteCheck[]>;
  /** 远程目录浏览；path 省略为远程用户主目录 */
  remoteList(hostId: string, path?: string): Promise<{ path: string; entries: RemoteDirEntry[] }>;
  /** 为远程设备上的 http://localhost:PORT 建立本地转发，返回本机可打开的地址 */
  remoteForward(hostId: string, url: string): Promise<string>;
  /** 打开远程 SSH 终端（用于在远程登录 Claude / Codex） */
  remoteOpenTerminal(hostId: string): Promise<void>;
  appInfo(): Promise<{ mcpUrl: string; defaultWorkspace: string }>;
  /** 产物操作：路径相对工作区，只允许工作区内 */
  openPath(workspace: string, path: string): Promise<void>;
  revealPath(workspace: string, path: string): Promise<void>;
  openUrl(url: string): Promise<void>;
}

declare global {
  interface Window {
    hub: HubApi;
  }
}
import type { DesignApi } from '../shared/design/types';
