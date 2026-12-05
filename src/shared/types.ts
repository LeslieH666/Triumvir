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

export interface AgentHealth {
  id: AgentId;
  installed: boolean;
  loggedIn: boolean;
  version?: string;
  /** 覆盖默认状态文字（如“未运行”） */
  label?: string;
  detail?: string;
}

/** 各家 Agent 输出统一后的事件 */
export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail?: string }
  | { kind: 'status'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'done'; output: string; sessionId?: string };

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
  | { type: 'user-message'; nodeId: string; text: string }
  /** Agent 请求执行需要批准的工具（如运行命令），等待用户在界面上允许/拒绝 */
  | { type: 'permission-request'; nodeId: string; requestId: string; tool: string; detail: string }
  | { type: 'permission-result'; requestId: string; allow: boolean }
  /** 本次对话采用的分工；source 说明依据（默认 / 手动 / 方案评审 / 沿用项目之前的评审） */
  | {
      type: 'roles-assigned';
      roles: RoleAssignment;
      source: 'default' | 'manual' | 'review' | 'project';
      scores?: RoleScores;
      note?: string;
    }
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
}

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
}

// ---------- 共享上下文 ----------

export interface ContextEntry {
  key: string;
  value: string;
  author: string; // 'user' | AgentId | 'node:<id>'
  updatedAt: number;
}
