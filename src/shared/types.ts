// 主进程与渲染进程共享的类型

export type AgentId = 'claude' | 'codex' | 'antigravity';

export const AGENT_LABELS: Record<AgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Gemini', // 通过 Antigravity.app 运行
};

export interface QuotaWindow {
  usedPercent: number; // 0–100，已用百分比
  resetsAt?: number; // Unix 时间戳（毫秒）
}

export interface QuotaGroup {
  name: string;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

export interface AgentQuota {
  agent: AgentId;
  ok: boolean;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
  /** Antigravity 的模型组及当前选择对应的组名。 */
  groups?: QuotaGroup[];
  activeGroup?: string;
  error?: string;
  /** 额度可能已过时，例如来自本地会话日志。 */
  stale?: boolean;
  fetchedAt: number; // Unix 时间戳（毫秒）
}

export type QuotaMap = Record<AgentId, AgentQuota>;

export type CliBinSource = 'custom' | 'env' | 'path' | 'desktop-app' | 'common';

export interface CliPathSettings {
  claude?: string;
  codex?: string;
}

export interface AgentHealth {
  id: AgentId;
  installed: boolean;
  loggedIn: boolean;
  version?: string;
  /** 覆盖默认状态文字（如“未运行”） */
  label?: string;
  detail?: string;
  /** 实际使用的可执行文件路径 */
  binPath?: string;
  /** 可执行文件的发现来源 */
  binSource?: CliBinSource;
}

/** 各家 Agent 输出统一后的事件 */
export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail?: string }
  | { kind: 'status'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'done'; output: string; sessionId?: string; media?: AgentMediaArtifact[] };

export interface AgentMediaArtifact {
  kind: 'image';
  uri: string;
  path: string;
  mimeType?: string;
  model?: string;
}

export interface TaskSpec {
  prompt: string;
  cwd: string;
  /** 续接之前的会话（Claude session / Codex thread / Antigravity conversation） */
  resumeSessionId?: string;
  /** 使用的模型；未指定时跟随各家自己的默认设置 */
  model?: string;
  /** 思考强度（low / medium / high …）；未指定时用模型默认值 */
  effort?: string;
  /** 只读：只允许阅读与分析，不改动文件、不运行命令（用于分工评审中的出方案 / 评审） */
  readOnly?: boolean;
}

// ---------- 权限 ----------

/**
 * 权限审批模式（输入框右下角切换）：
 * - ask：每次运行命令、修改文件都需要你批准
 * - auto：工作区内的常规操作自动放行，高风险操作（删除、推送、sudo、工作区外写入等）仍需批准
 * - full：不再询问，全部放行
 */
export type PermissionMode = 'ask' | 'auto' | 'full';

// ---------- 分工 ----------

/** 团队中的职责。总负责人（与你对接、分派、终审、汇报）始终是 Claude */
export type Role = 'frontend' | 'backend' | 'review';

export const ROLE_LABELS: Record<Role, string> = {
  frontend: '前端',
  backend: '后端',
  review: '审查与文案',
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  frontend: '前端实现：界面、交互、样式、前端测试',
  backend: '后端实现：服务端代码、API、数据存储、后端测试',
  review: '后端代码审查 + 页面文案打磨：发现问题交回实现者，直接改进界面文案',
};

export type RoleAssignment = Record<Role, AgentId>;

/** 没有依据时的默认分工 */
export const DEFAULT_ROLES: RoleAssignment = { frontend: 'claude', backend: 'codex', review: 'antigravity' };

/** auto：系统判定（有评审依据用评审结果，否则用默认分工）；manual：手动指定 */
export type RoleMode = 'auto' | 'manual';

export interface RoleSettings {
  mode: RoleMode;
  manual: RoleAssignment;
}

/** 方案评审中某个 Agent 的方案在前端 / 后端部分得到的同行平均分（0–10） */
export type RoleScores = Partial<Record<AgentId, { frontend: number; backend: number; reviews: number }>>;

// ---------- 产物 ----------

export interface ArtifactReport {
  /** 一句话总结产出 */
  summary?: string;
  /** 关键产物文件（相对工作区的路径） */
  files: { path: string; description?: string }[];
  /** 如何启动 / 访问 */
  run: { label: string; command?: string; url?: string; cwd?: string }[];
  /** 可分发的软件包、安装包、构建产物 */
  packages: { path: string; label?: string }[];
}

export interface FileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  /** 新增 / 修改后的行数（文本文件） */
  lines?: number;
}

// ---------- 模型 ----------

export interface EffortOption {
  value: string;
  label: string;
  /** 部分 Agent（Antigravity）的思考强度体现在模型 ID 上 */
  modelId?: string;
}

export interface ModelOption {
  value: string;
  label: string;
  description?: string;
  /** 可选的思考强度；为空表示该模型不支持调节 */
  efforts?: EffortOption[];
  defaultEffort?: string;
}

/** 每个 Agent 可选的模型（value 为空串表示跟随该 Agent 自己的默认设置） */
export type AgentModels = Record<AgentId, ModelOption[]>;

export interface ModelChoice {
  model?: string;
  effort?: string;
}

/** 用户为每个 Agent 选择的模型与思考强度 */
export type ModelSettings = Partial<Record<AgentId, ModelChoice>>;

// ---------- 工作流 ----------

export type WorkflowNodeType = 'agent' | 'human';

export interface WorkflowNodeData {
  title: string;
  agent?: AgentId; // type=agent 时必填
  /** 提示词模板，支持 {{context.key}} 与 {{nodes.<nodeId>}} */
  prompt?: string;
  [key: string]: unknown;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  position: { x: number; y: number };
  data: WorkflowNodeData;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
}

export interface Workflow {
  id: string;
  name: string;
  workspace: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/** 外观：跟随系统 / 浅色 / 深色 */
export type ThemeMode = 'system' | 'light' | 'dark';

export type NodeRunState = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped' | 'interrupted';

export type RunKind = 'workflow' | 'chat';

export type RunEventBody =
  | { type: 'run-started'; title: string; workflow: Workflow; kind: RunKind }
  | {
      type: 'node-started';
      nodeId: string;
      title: string;
      nodeType: WorkflowNodeType;
      agent?: AgentId;
      prompt?: string;
    }
  | { type: 'node-state'; nodeId: string; state: NodeRunState }
  | { type: 'node-event'; nodeId: string; event: AgentEvent }
  /** 用户在对话模式里发出的消息（对话任务发给总负责人，工作流运行中为对某节点会话的追问） */
  | { type: 'user-message'; nodeId: string; text: string; attachments?: Attachment[] }
  /** 运行中发送的消息进入排队（见 docs/edge-cases.md §1） */
  | { type: 'queue-added'; item: QueuedMessage }
  | { type: 'queue-updated'; item: QueuedMessage }
  | { type: 'queue-removed'; id: string }
  /** 排队消息合并为下一轮开始（随后会有一条 user-message） */
  | { type: 'queue-flushed'; ids: string[] }
  /** 本轮失败/取消或额度不足，排队内容退回输入框；reason 给用户看 */
  | { type: 'queue-restored'; items: QueuedMessage[]; reason: string }
  /** Agent 请求执行需要批准的工具（如运行命令），等待用户在界面上允许/拒绝 */
  | { type: 'permission-request'; nodeId: string; requestId: string; tool: string; detail: string }
  /** expired：App 重启等原因导致请求失效（界面显示“已失效”而不是“已拒绝”） */
  | { type: 'permission-result'; requestId: string; allow: boolean; expired?: boolean }
  /** 本次对话采用的分工；source 说明依据（默认 / 手动 / 方案评审 / 沿用项目之前的评审） */
  | {
      type: 'roles-assigned';
      roles: RoleAssignment;
      source: 'default' | 'manual' | 'review' | 'project' | 'fallback';
      scores?: RoleScores;
      note?: string;
      /** 本轮不可用的成员及原因（source 为 fallback 时必有） */
      unavailable?: Partial<Record<AgentId, Availability>>;
      /** 本轮的总负责人（Claude 不可用时可能是 Codex）；缺省为 claude */
      lead?: AgentId;
    }
  /** 成员任务结束时的结构化结果（node-state 之后发出），供界面显示改派等按钮 */
  | { type: 'task-result'; nodeId: string; ok: boolean; reason?: TaskFailReason; resetsAt?: number }
  /** 每轮开始时的检查点（§2） */
  | { type: 'checkpoint'; checkpoint: TurnCheckpoint }
  /** 分支的第一个事件（复制的父对话事件之后） */
  | { type: 'branch-created'; parentRunId: string; keepTurns: number; filesRestored: boolean }
  /** 原生会话失效，已用平台记录的摘要新开会话接续（§6） */
  | { type: 'session-recovered'; nodeId: string; agent: AgentId; reason: string }
  /** 本轮的产物汇报：Agent 申报的产物 + 平台检测到的文件变更 */
  | { type: 'artifacts'; workspace: string; report?: ArtifactReport; changes: FileChange[] }
  | { type: 'run-finished'; ok: boolean; error?: string };

/** 一次运行中的事件；同时用于实时推送和持久化（events.jsonl） */
export type RunEvent = RunEventBody & { runId: string; ts: number };

// ---------- 运行历史 ----------

export type RunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface RunSummary {
  id: string;
  kind: RunKind;
  title: string;
  workflowName: string;
  status: RunStatus;
  startedAt: number;
  updatedAt: number;
  agents: AgentId[];
  /** 工作区（项目目录），用于按项目分组历史 */
  workspace?: string;
  /** 运行中排队、尚未发送给总负责人的消息数 */
  queued?: number;
  /** 分支（§4）：从哪个对话分出、保留了父对话的前几轮、分支名 */
  parentRunId?: string;
  forkedAtTurn?: number;
  branchLabel?: string;
  /** 生命周期（§6）：active 活跃 / idle 闲置 / archived 归档（只读）/ missing 工作区不存在 */
  lifecycle?: RunLifecycle;
  /** 已完成的用户轮数 */
  turns?: number;
  /** 运行位置（§9）：'local' 或远程设备 id；缺省为 local */
  host?: string;
}

export type RunLifecycle = 'active' | 'idle' | 'archived' | 'missing';

export interface RunNodeRecord {
  title: string;
  nodeType: WorkflowNodeType;
  agent?: AgentId;
  sessionId?: string;
  state?: NodeRunState;
}

export interface RunDetail {
  summary: RunSummary;
  nodes: Record<string, RunNodeRecord>;
  events: RunEvent[];
  /** 分页（§7.5）：events 是从 startIndex 开始的连续片段；startIndex>0 表示更早的事件需要 runsGet(id,{before:startIndex}) 加载 */
  startIndex: number;
  totalEvents: number;
}

export interface RunsGetOptions {
  /** 只返回下标小于 before 的事件（加载更早的） */
  before?: number;
  /** 最多返回多少条，默认 500 */
  limit?: number;
}

// ---------- 检查点 / 分支 / 编辑重来（§2 §4） ----------

/** 每轮开始时的检查点；文件检查点用内容寻址的快照（userData/checkpoints），git 与非 git 工作区统一 */
export interface TurnCheckpoint {
  /** 第几轮（从 1 开始） */
  turn: number;
  /** 该轮 user-message 事件在 events.jsonl 中的下标 */
  eventIndex: number;
  ts: number;
  leadAgent: AgentId;
  /** 本轮开始前总负责人会话的最后一条消息 ID（Claude 用于 forkSession upToMessageId） */
  leadMessageId?: string;
  /** 本轮开始时对话层上下文各 key 的版本 */
  contextVersions: Record<string, number>;
  /** 文件快照：ok 可恢复；partial 有文件因过大等原因无法恢复；none 不可恢复 */
  files: { state: 'ok' | 'partial' | 'none'; manifestId?: string; skipped?: string[]; reason?: string };
}

export interface RewindPreview {
  /** 将被丢弃的轮数与消息数 */
  droppedTurns: number;
  droppedMessages: number;
  /** 共享上下文中会回到旧版本 / 被删除的 key */
  contextChanges: { key: string; change: 'revert' | 'remove' }[];
  /** 恢复文件时会变化的文件 */
  files: FileChange[];
  /** 文件能否恢复；不能时 reason 说明 */
  filesRestorable: boolean;
  filesReason?: string;
  /** 自用户上次修改后又被改动、恢复时会跳过的文件 */
  conflicts: string[];
  /** 无法撤销的操作，如 “git push origin main” */
  irreversible: string[];
}

export interface ForkOptions {
  /** 保留父对话的前 keepTurns 轮（编辑第 N 条 = keepTurns N-1） */
  keepTurns: number;
  /** 新分支的第一条消息（编辑后的文本 / 重试时的原文）；省略则分支只保留历史，等待输入 */
  text?: string;
  attachments?: AttachmentDraft[];
  /** 是否把工作区文件恢复到分叉点 */
  restoreFiles: boolean;
  label?: string;
}

export interface CheckoutResult {
  restored: string[];
  /** 因用户在外部修改而跳过的文件 */
  skipped: string[];
}

// ---------- 生命周期（§6） ----------

export interface LifecycleSettings {
  idleDays: number; // 默认 30
  archiveDays: number; // 默认 90
  /** 归档时清理附件目录 */
  purgeAttachmentsOnArchive: boolean;
}

export interface TrashItem {
  id: string;
  kind: 'run' | 'context';
  title: string;
  deletedAt: number;
  /** 到期自动清除的时间 */
  expiresAt: number;
}

// ---------- 共享上下文 ----------

export interface ContextEntry {
  key: string;
  value: string;
  author: string; // 'user' | AgentId | 'node:<id>'
  updatedAt: number;
  /** 每次写入 +1，从 1 开始 */
  version: number;
  /** 写入时所在的成员任务（如 task-2），由平台根据 MCP 地址判定 */
  taskId?: string;
  /** 最近 5 个旧版本（新的在前），不含当前版本 */
  history?: { value: string; author: string; updatedAt: number; version: number }[];
  /** 写入时检测到疑似密钥并已打码 */
  redacted?: boolean;
}

/** 共享上下文的两层：对话层（scope = runId）、项目层（scope = project-<projectId>）；工作流使用 global */
export type ContextLayer = 'chat' | 'project' | 'global';

export interface ContextScopeRef {
  /** runId、project-<projectId> 或 'global' */
  scope: string;
}

export type ContextWriteResult =
  | { ok: true; entry: ContextEntry }
  | { ok: false; conflict: ContextEntry };

// ---------- 附件（§3） ----------

/** 已保存到工作区的附件 */
export interface Attachment {
  name: string;
  /** 相对工作区的路径：.triumvir/attachments/<runId>/<序号>-<文件名> */
  path: string;
  mime: string;
  size: number;
}

/** 界面发送前的附件草稿：本地文件用 sourcePath，粘贴的图片用 dataBase64 */
export interface AttachmentDraft {
  name: string;
  mime: string;
  size: number;
  sourcePath?: string;
  dataBase64?: string;
}

/** 附件限制（界面与主进程共用） */
export const ATTACHMENT_LIMITS = { maxFileBytes: 20 * 1024 * 1024, maxFiles: 10 } as const;

// ---------- 排队消息（§1） ----------

/** supplement：补充，不打断；correction：纠正，提示总负责人优先处理并考虑返工 */
export type MessageIntent = 'supplement' | 'correction';

export interface QueuedMessage {
  id: string;
  text: string;
  intent: MessageIntent;
  attachments?: Attachment[];
  roleOverride?: Partial<RoleAssignment>;
  ts: number;
}

export interface ChatSendOptions {
  intent?: MessageIntent;
  attachments?: AttachmentDraft[];
  /** 只对这条消息开启的那一轮生效的临时分工（不改全局设置）；排队时随条目保存 */
  roleOverride?: Partial<RoleAssignment>;
}

/** chat:send 的结果：started 立即开始新一轮；queued 已排队（运行中） */
export type ChatSendResult = { status: 'started' } | { status: 'queued'; item: QueuedMessage };

// ---------- Agent 可用性（§8） ----------

export type Availability = 'ready' | 'not-running' | 'quota-exhausted' | 'not-logged-in' | 'not-installed';

export interface AgentAvailability {
  agent: AgentId;
  state: Availability;
  /** 给用户看的原因，如“Antigravity 未运行” */
  detail?: string;
  /** quota-exhausted 时的额度重置时间（毫秒） */
  resetsAt?: number;
  /** not-running 时可由平台启动 */
  canLaunch?: boolean;
}

export type AvailabilityMap = Record<AgentId, AgentAvailability>;

export const AVAILABILITY_LABELS: Record<Availability, string> = {
  ready: '就绪',
  'not-running': '未运行',
  'quota-exhausted': '额度已用完',
  'not-logged-in': '未登录',
  'not-installed': '未安装',
};

/** 成员任务失败原因 */
export type TaskFailReason = 'unavailable' | 'quota' | 'cancelled' | 'rework-limit' | 'busy' | 'error';


// ---------- 远程工作区（§9） ----------

/**
 * 工作区 URI：本机为绝对路径（兼容旧记录）；远程为 ssh://<hostId><远程绝对路径>，
 * 例如 ssh://devbox/home/me/proj、ssh://win/D:/proj（Windows 远程路径用 / 分隔并带盘符）。
 */
export type WorkspaceUri = string;

export type RemotePlatform = 'linux' | 'darwin' | 'win32';

export interface RemoteHost {
  /** 设备 id：~/.ssh/config 的 Host 别名，或手动添加时生成的名字 */
  id: string;
  label: string;
  /** ssh 目标：别名，或 user@host */
  target: string;
  port?: number;
  /** 来源：ssh 配置文件 / 手动添加 */
  source: 'ssh-config' | 'manual';
  /** 首次连接后检测到的平台 */
  platform?: RemotePlatform;
  /** 已确认的主机指纹（SHA256:…） */
  fingerprint?: string;
  /** 已从设备列表隐藏（只用于 ssh-config 来源；手动设备直接删除） */
  hidden?: boolean;
  /** 最近一次连接成功的时间（ms） */
  lastConnectedAt?: number;
  /** 最近一次连接到的远程组件版本 */
  hostVersion?: string;
}

/** 编辑设备：label 两种来源都可改；target / port 只有手动设备可改（port: null 表示恢复默认） */
export interface RemoteHostPatch {
  label?: string;
  target?: string;
  port?: number | null;
}

/** 设备的使用情况：删除 / 卸载前提示 */
export interface RemoteHostUsage {
  hostId: string;
  /** 该设备上的对话数（不含回收站） */
  runs: number;
  /** 正在运行（有进行中的轮次）的对话数 */
  activeRuns: number;
  /** 用过的远程工作区路径，最近使用在前，最多 10 个 */
  workspaces: string[];
}

export type RemoteConnState =
  | 'disconnected'
  | 'connecting'
  /** 需要确认主机指纹（首次连接） */
  | 'needs-trust'
  /** 正在部署 / 更新 triumvir-host */
  | 'deploying'
  | 'connected'
  /** 断线后自动重连中 */
  | 'reconnecting'
  | 'error';

export interface RemoteStatus {
  hostId: string;
  state: RemoteConnState;
  /** needs-trust 时的指纹；error 时的原因；deploying 时的步骤 */
  detail?: string;
  fingerprint?: string;
  platform?: RemotePlatform;
  hostVersion?: string;
  /** 远程 Agent 的可用性（远程无界面服务器上 Antigravity 为 not-installed） */
  availability?: AvailabilityMap;
  quota?: QuotaMap;
}

/** 连接向导逐项检测结果 */
export interface RemoteCheck {
  id: 'ssh' | 'platform' | 'node' | 'npm' | 'disk' | 'deploy' | 'claude' | 'codex';
  ok: boolean;
  detail: string;
}

export interface RemoteDirEntry {
  name: string;
  /** 远程绝对路径（/ 分隔） */
  path: string;
  isDir: boolean;
}

// ---------- 应用内更新 ----------

/** stable 正式版；beta 测试版（更频繁，含未正式发布的改动） */
export type UpdateChannel = 'stable' | 'beta';

export interface UpdateSettings {
  channel: UpdateChannel;
  /**
   * 更新来源：
   * - 空字符串：官方默认 GitHub 发布（github:LeslieH666/Triumvir）
   * - github:<owner>/<repo> 或 https://github.com/<owner>/<repo>：从指定 GitHub 仓库 Releases 拉取
   * - 其他 http(s):// 地址：局域网目录源（例如 http://192.168.5.20:47900）
   * - 本机绝对路径：本地发布目录（如发布机调试用）
   */
  source: string;
  /** 启动时及每隔多少小时自动检查；0 表示只手动检查 */
  checkIntervalHours: number;
  /** 发现新版本后自动在后台下载 */
  autoDownload: boolean;
  /** 仅发布机：在局域网共享发布目录（只读 HTTP，端口 47900），供其他设备更新 */
  serveOnLan: boolean;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  /** 已下载并校验完毕，重启即可完成更新 */
  | 'ready'
  | 'installing'
  | 'error'
  /** 开发模式（npm run dev）不支持更新 */
  | 'unsupported';

export interface UpdateStatus {
  phase: UpdatePhase;
  currentVersion: string;
  channel: UpdateChannel;
  /** available / downloading / ready 时的新版本 */
  version?: string;
  /** 新版本的更新说明（Markdown） */
  notes?: string;
  releasedAt?: number;
  /** 本次需要下载的字节数（增量）与完整包大小，用于显示“增量 12 MB / 完整 430 MB” */
  downloadBytes?: number;
  fullBytes?: number;
  /** 下载进度 0–1 */
  progress?: number;
  error?: string;
  checkedAt?: number;
  /** serveOnLan 开启时，其他设备应填写的地址（如 http://192.168.5.20:47900） */
  lanUrl?: string;
  /** 当前生效更新来源的简短描述（如 "GitHub · LeslieH666/Triumvir"、"局域网 http://..."、"本机 /path"） */
  sourceLabel?: string;
}
