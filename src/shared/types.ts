// 主进程与渲染进程共享的类型

export type AgentId = 'claude' | 'codex' | 'antigravity';

export const AGENT_LABELS: Record<AgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export interface AgentHealth {
  id: AgentId;
  installed: boolean;
  loggedIn: boolean;
  version?: string;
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
}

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

export type NodeRunState = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';

export type RunEventBody =
  | { type: 'run-started'; title: string; workflow: Workflow }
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
  /** 用户在对话模式里对某个节点会话的追问 */
  | { type: 'user-message'; nodeId: string; text: string }
  | { type: 'run-finished'; ok: boolean; error?: string };

/** 一次运行中的事件；同时用于实时推送和持久化（events.jsonl） */
export type RunEvent = RunEventBody & { runId: string; ts: number };

// ---------- 运行历史 ----------

export type RunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface RunSummary {
  id: string;
  title: string;
  workflowName: string;
  status: RunStatus;
  startedAt: number;
  updatedAt: number;
  agents: AgentId[];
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
