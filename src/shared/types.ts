// 主进程与渲染进程共享的类型

export type AgentId = 'claude' | 'codex' | 'antigravity';

export const AGENT_LABELS: Record<AgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Gemini', // 通过 Antigravity.app 运行
};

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
