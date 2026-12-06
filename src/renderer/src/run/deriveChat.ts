/**
 * 由运行事件流推导出界面需要的全部状态（纯函数，便于测试）。
 * 各组件只读它的结果，不再各自扫描事件流。
 */
import { AGENT_LABELS } from '@shared/types';
import type {
  AgentId,
  ArtifactReport,
  Attachment,
  Availability,
  FileChange,
  MessageIntent,
  NodeRunState,
  QueuedMessage,
  RoleAssignment,
  RoleScores,
  RunEvent,
  RunKind,
  TaskFailReason,
  TurnCheckpoint,
} from '@shared/types';

export interface ChatNodeInfo {
  title: string;
  agent?: AgentId;
  sessionId?: string;
}

export type RolesSource = 'default' | 'manual' | 'review' | 'project' | 'fallback';

export interface TaskResultInfo {
  ok: boolean;
  reason?: TaskFailReason;
  resetsAt?: number;
}

/** 权限请求的处理结果：允许 / 拒绝 / 已失效（如 App 重启） */
export type PermissionOutcome = 'allow' | 'deny' | 'expired';

export type ChatItem =
  | { kind: 'divider'; text: string }
  /** by：分派时的统筹 */
  | { kind: 'dispatch'; nodeId: string; prompt: string; again: boolean; by: AgentId }
  | { kind: 'human'; nodeId: string }
  | { kind: 'text'; nodeId: string; text: string }
  | { kind: 'tools'; nodeId: string; tools: { name: string; detail?: string }[] }
  | { kind: 'status'; nodeId: string; text: string }
  | { kind: 'error'; nodeId: string; text: string }
  | { kind: 'node-end'; nodeId: string; state: 'done' | 'failed' | 'skipped'; result?: TaskResultInfo }
  /** turn：对话中第几轮（从 1 开始）；缺少早期事件且没有检查点时未知 */
  | { kind: 'user'; nodeId: string; text: string; attachments?: Attachment[]; turn?: number }
  /** 分支的起点（复制的父对话历史之后） */
  | { kind: 'branch'; parentRunId: string; keepTurns: number; filesRestored: boolean }
  | { kind: 'permission'; nodeId: string; requestId: string; tool: string; detail: string; outcome?: PermissionOutcome }
  | {
      kind: 'roles';
      roles: RoleAssignment;
      source: RolesSource;
      scores?: RoleScores;
      note?: string;
      unavailable?: Partial<Record<AgentId, Availability>>;
      lead?: AgentId;
    }
  | { kind: 'artifacts'; workspace: string; report?: ArtifactReport; changes: FileChange[] }
  | { kind: 'notice'; tone: 'warn' | 'neutral'; text: string };

export interface PendingPermission {
  nodeId: string;
  requestId: string;
  tool: string;
  detail: string;
}

export interface ChatDerived {
  kind: RunKind | null;
  workspace?: string;
  nodes: Record<string, ChatNodeInfo>;
  nodeStates: Record<string, NodeRunState>;
  items: ChatItem[];
  /** 尚未发送给统筹的排队消息（按时间顺序） */
  queue: QueuedMessage[];
  /** 每个节点最近一次的结构化结果 */
  taskResults: Record<string, TaskResultInfo>;
  permissions: Record<string, PermissionOutcome>;
  pendingPermissions: PendingPermission[];
  /** 最近一次分工：统筹、本轮不可用的成员 */
  lead: AgentId;
  unavailable: Partial<Record<AgentId, Availability>>;
  /** 最近一次 queue-restored（供输入框回填） */
  lastRestored?: { items: QueuedMessage[]; reason: string; ts: number };
  /** 已加载片段中的检查点（按轮次） */
  checkpoints: Record<number, TurnCheckpoint>;
  /** 已知的最后一轮轮号（未知为 0） */
  turns: number;
  /** 本对话是分支时的分叉信息 */
  branch?: { parentRunId: string; keepTurns: number; filesRestored: boolean };
}

export interface DeriveOptions {
  /** 运行已结束（如应用重启导致中断）：仍停在运行 / 待确认的节点显示为已中断 */
  ended?: boolean;
  /** 未传时取 run-started 中的 kind */
  kind?: RunKind | null;
  /** events 不是从第一条开始的片段（分页）：没有检查点时不猜轮号 */
  partial?: boolean;
  /** 主进程记录的节点信息（RunDetail.nodes）：分页片段缺少 node-started 时用来补标题和成员 */
  nodes?: Record<string, { title: string; agent?: AgentId; sessionId?: string }>;
}

export const INTENT_LABELS: Record<MessageIntent, string> = { supplement: '补充', correction: '纠正' };

export const FAIL_REASON_LABELS: Record<TaskFailReason, string> = {
  unavailable: '成员不可用',
  quota: '额度已用完',
  cancelled: '已被你停止',
  'rework-limit': '返工已超过 3 次，需要你决定',
  busy: '该任务正在运行，未能重复启动',
  error: '执行出错',
};

const ROLE_KEYS = ['frontend', 'backend', 'review'] as const;

export function deriveChat(events: RunEvent[], opts: DeriveOptions = {}): ChatDerived {
  const started = events.find((e) => e.type === 'run-started');
  const kind = opts.kind !== undefined ? opts.kind : started?.type === 'run-started' ? started.kind : null;
  const nodes: Record<string, ChatNodeInfo> = {};
  for (const [id, n] of Object.entries(opts.nodes ?? {})) nodes[id] = { title: n.title, agent: n.agent, sessionId: n.sessionId };
  const nodeStates: Record<string, NodeRunState> = {};
  const items: ChatItem[] = [];
  const queue = new Map<string, QueuedMessage>();
  const taskResults: Record<string, TaskResultInfo> = {};
  const permissions: Record<string, PermissionOutcome> = {};
  const requests: PendingPermission[] = [];
  const seenNodes = new Set<string>();
  let lead: AgentId = 'claude';
  let unavailable: Partial<Record<AgentId, Availability>> = {};
  let lastRestored: ChatDerived['lastRestored'];
  const checkpoints: Record<number, TurnCheckpoint> = {};
  let branch: ChatDerived['branch'];
  /** 最近一轮的轮号；undefined 表示未知（片段缺少早期事件） */
  let turn: number | undefined = opts.partial ? undefined : 0;
  let nextTurn: number | undefined;
  const last = (): ChatItem | undefined => items[items.length - 1];

  for (const ev of events) {
    switch (ev.type) {
      case 'run-started':
        // 先用运行时的工作流快照填充所有节点（被跳过的节点不会有 node-started）
        for (const n of ev.workflow.nodes) nodes[n.id] = { title: n.data.title, agent: n.data.agent };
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
        nodes[ev.nodeId] = { ...nodes[ev.nodeId], title: ev.title, agent: ev.agent };
        if (ev.nodeType === 'human') items.push({ kind: 'human', nodeId: ev.nodeId });
        else if (ev.prompt)
          items.push({ kind: 'dispatch', nodeId: ev.nodeId, prompt: ev.prompt, again: seenNodes.has(ev.nodeId), by: lead });
        seenNodes.add(ev.nodeId);
        break;
      case 'node-state':
        nodeStates[ev.nodeId] = ev.state;
        if (ev.state === 'failed' || ev.state === 'skipped') items.push({ kind: 'node-end', nodeId: ev.nodeId, state: ev.state });
        break;
      case 'task-result': {
        const info: TaskResultInfo = { ok: ev.ok, reason: ev.reason, resetsAt: ev.resetsAt };
        taskResults[ev.nodeId] = info;
        // 挂到该节点最近一次的结束标记上（task-result 在 node-state 之后发出）
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === 'node-end' && it.nodeId === ev.nodeId) {
            it.result = info;
            break;
          }
        }
        break;
      }
      case 'user-message': {
        // 对话里发给统筹的消息才算一轮；检查点给出的轮号优先
        const isTurn = kind === 'chat' && ev.nodeId === 'lead';
        if (isTurn) {
          turn = nextTurn ?? (turn === undefined ? undefined : turn + 1);
          nextTurn = undefined;
        }
        items.push({ kind: 'user', nodeId: ev.nodeId, text: ev.text, attachments: ev.attachments, turn: isTurn ? turn : undefined });
        break;
      }
      case 'checkpoint':
        checkpoints[ev.checkpoint.turn] = ev.checkpoint;
        nextTurn = ev.checkpoint.turn;
        break;
      case 'branch-created':
        branch = { parentRunId: ev.parentRunId, keepTurns: ev.keepTurns, filesRestored: ev.filesRestored };
        items.push({ kind: 'branch', ...branch });
        break;
      case 'session-recovered':
        items.push({
          kind: 'notice',
          tone: 'warn',
          text: `${AGENT_LABELS[ev.agent]} 的原会话无法继续，系统已发起摘要接续${ev.reason ? `（${ev.reason}）` : ''}`,
        });
        break;
      case 'queue-added':
      case 'queue-updated':
        queue.set(ev.item.id, ev.item);
        break;
      case 'queue-removed':
        queue.delete(ev.id);
        break;
      case 'queue-flushed':
        for (const id of ev.ids) queue.delete(id);
        if (ev.ids.length) items.push({ kind: 'notice', tone: 'neutral', text: `已合并 ${ev.ids.length} 条排队消息，开始下一轮` });
        break;
      case 'queue-restored':
        for (const it of ev.items) queue.delete(it.id);
        lastRestored = { items: ev.items, reason: ev.reason, ts: ev.ts };
        if (ev.items.length)
          items.push({ kind: 'notice', tone: 'warn', text: `${ev.items.length} 条排队消息已放回输入框：${ev.reason}` });
        break;
      case 'roles-assigned': {
        lead = ev.lead ?? 'claude';
        // 统筹可能换人（Claude 不可用时由 Codex 接任）：之后的消息头像按本轮统筹显示
        if (nodes.lead) nodes.lead = { ...nodes.lead, agent: lead };
        unavailable = ev.unavailable ?? {};
        // 同一分工重复出现时不再显示（如每轮确认手动分工未变）；临时分工和评审结果总是显示
        const prev = [...items].reverse().find((x) => x.kind === 'roles');
        const same =
          prev?.kind === 'roles' && (prev.lead ?? 'claude') === lead && ROLE_KEYS.every((r) => prev.roles[r] === ev.roles[r]);
        if (!same || ev.source === 'review' || ev.source === 'fallback')
          items.push({
            kind: 'roles',
            roles: ev.roles,
            source: ev.source,
            scores: ev.scores,
            note: ev.note,
            unavailable: ev.unavailable,
            lead: ev.lead,
          });
        break;
      }
      case 'artifacts':
        items.push({ kind: 'artifacts', workspace: ev.workspace, report: ev.report, changes: ev.changes });
        break;
      case 'permission-request':
        requests.push({ nodeId: ev.nodeId, requestId: ev.requestId, tool: ev.tool, detail: ev.detail });
        items.push({ kind: 'permission', nodeId: ev.nodeId, requestId: ev.requestId, tool: ev.tool, detail: ev.detail });
        break;
      case 'permission-result': {
        const outcome: PermissionOutcome = ev.expired ? 'expired' : ev.allow ? 'allow' : 'deny';
        permissions[ev.requestId] = outcome;
        const it = items.find((x) => x.kind === 'permission' && x.requestId === ev.requestId);
        if (it?.kind === 'permission') it.outcome = outcome;
        break;
      }
      case 'node-event': {
        const e = ev.event;
        const prev = last();
        if (e.kind === 'session' || e.kind === 'done') {
          // 只给已知节点记会话；不为分页片段里缺少 node-started 的节点凭空建一个无名条目
          if (e.sessionId && nodes[ev.nodeId]) nodes[ev.nodeId] = { ...nodes[ev.nodeId], sessionId: e.sessionId };
        }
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

  // 对话的统筹节点：标题一律显示「统筹」（不读旧事件里的 title）；
  // 分页片段里没有 run-started 或节点缺少 agent 时，用本轮统筹兜底头像
  if (kind === 'chat') nodes.lead = { ...nodes.lead, title: LEAD_TITLE, agent: nodes.lead?.agent ?? lead };

  if (opts.ended) {
    for (const id in nodeStates) if (nodeStates[id] === 'running' || nodeStates[id] === 'waiting') nodeStates[id] = 'interrupted';
  }

  return {
    kind,
    workspace: started?.type === 'run-started' ? started.workflow.workspace : undefined,
    nodes,
    nodeStates,
    items,
    queue: [...queue.values()].sort((a, b) => a.ts - b.ts),
    taskResults,
    permissions,
    pendingPermissions: requests.filter((r) => !(r.requestId in permissions)),
    lead,
    unavailable,
    lastRestored,
    checkpoints,
    turns: turn ?? 0,
    branch,
  };
}

/** 对话里统筹节点的显示标题 */
export const LEAD_TITLE = '统筹';

/** 成员任务可由用户单独停止（评审节点 review-* 与统筹除外） */
export const isMemberTask = (nodeId: string): boolean => nodeId.startsWith('task-');

/** 进度列表里的简短状态 */
export const FAIL_REASON_SHORT: Record<TaskFailReason, string> = {
  unavailable: '不可用',
  quota: '额度用完',
  cancelled: '已停止',
  'rework-limit': '待你决定',
  busy: '忙碌',
  error: '失败',
};

export function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

/** 失败原因的完整说明，如“额度已用完，14:30 重置” */
export function failReasonText(r: TaskResultInfo): string {
  if (!r.reason) return '';
  const base = FAIL_REASON_LABELS[r.reason];
  return r.reason === 'quota' && r.resetsAt ? `${base}，${clock(r.resetsAt)} 重置` : base;
}
