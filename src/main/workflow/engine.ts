import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AGENT_LABELS,
  AVAILABILITY_LABELS,
  DEFAULT_ROLES,
  type AgentId,
  type ArtifactReport,
  type Attachment,
  type AvailabilityMap,
  type ChatSendOptions,
  type ChatSendResult,
  type ContextEntry,
  type LifecycleSettings,
  type ModelChoice,
  type ModelSettings,
  type NodeRunState,
  type PermissionMode,
  type QueuedMessage,
  type QuotaMap,
  type RemotePlatform,
  type Role,
  type RoleAssignment,
  type RoleSettings,
  type RunEvent,
  type RunEventBody,
  type RunLifecycle,
  type TaskFailReason,
  type TaskSpec,
  type TurnCheckpoint,
  type Workflow,
  type WorkflowNode,
} from '@shared/types';
import { cancelActiveAntigravityConversations } from '../agents/antigravity';
import { adapters } from '../agents/registry';
import { SessionNotFoundError, type AgentAdapter, type RunContext } from '../agents/types';
import type { SnapshotResult } from '../checkpoints';
import type { ContextStore } from '../context/store';
import type { ChatInfo, TaskMeta } from '../runs/store';
import type { ProjectRoles } from '../settings';
import { LocalWorkspace, type Workspace } from '../workspace';
import { hostOfWorkspace, isPathInsideRoot, isRemoteWorkspaceUri, parseWorkspaceUri, pathApiFor } from '../workspace/uri';
import { diffSnapshotsWs } from './artifacts';
import { formatAttachmentsSection, saveAttachmentsWs } from './attachments';
import {
  leadSystemPrompt,
  subtaskPrompt,
  type RoleSource,
  type SubtaskResult,
  type SubtaskSpec,
  type TeamDeps,
} from './lead';
import {
  AGENTS,
  averageScores,
  bestAssignment,
  describeRoles,
  parseScores,
  planPrompt,
  planSection,
  remapRoles,
  reviewPrompt,
} from './roles';

const MAX_REWORK_COUNT = 3;
const AUTO_FLUSH_QUOTA_THRESHOLD = 90;

/** 引擎需要的平台设置与服务 */
export interface EnginePolicy {
  /** 用户为各 Agent 选择的模型 */
  model(agent: AgentId): Promise<ModelChoice>;
  permissionMode(): PermissionMode;
  roles(): RoleSettings;
  projectRoles(workspace: string): ProjectRoles | undefined;
  setProjectRoles(workspace: string, value: ProjectRoles): void;
  /** 对话任务自己的共享上下文 */
  contextFor(runId: string): ContextStore;
  /** 项目层共享上下文 */
  projectContextFor(workspace: string): ContextStore;
  /** 删除临时作用域（只读任务用完即删） */
  dropContext(scope: string): void;
  /** 查询各 Agent 可用性（health 30s 缓存） */
  availability(refresh?: boolean): Promise<AvailabilityMap>;
  /** 认证或连接失败时使 health 缓存失效 */
  invalidateAvailability?(): void;
  /** 查询各 Agent 额度 */
  quota(): Promise<QuotaMap>;
  /** 按用途派生 HMAC 能力 MCP 地址 */
  leadMcpUrl(runId: string): string;
  teamMcpUrl(runId: string): string;
  taskMcpUrl(runId: string, taskId: string): string;
  readOnlyMcpUrl(scope: string): string;
  /** 为进行中的对话轮注册/注销 HTTP team 与只读 MCP 路由 */
  registerTeam(runId: string, deps: TeamDeps): void;
  unregisterTeam(runId: string): void;
  registerReadOnly?(scope: string): void;
  unregisterReadOnly?(scope: string): void;
  /** 记录子任务结构化职责与只读状态 */
  setTaskMeta?(runId: string, taskId: string, meta: TaskMeta): void;
  /** 生成切换统筹或会话失效恢复时的历史对话摘要 */
  handoffSummary?(runId: string): string | undefined;
  /** 提取单个成员任务的原始说明与产出摘要（继承任务续接 / 会话失效恢复用） */
  taskSummary?(runId: string, taskId: string): string | undefined;
  /** 当前各 Agent 的模型设置（用于判断项目评审结论是否过时） */
  allModels?(): ModelSettings;
  /** 生命周期配置（用于判断恢复闲置对话时是否需要提示核对上下文） */
  lifecycleSettings?(): LifecycleSettings;
  /** 为工作区创建内容寻址检查点快照 */
  createCheckpointSnapshot?(workspace: string, prevManifestId?: string): SnapshotResult;
  /** 读取某个 run 当前已落盘的事件总数（用于计算 checkpoint.eventIndex） */
  eventCount?(runId: string): number;
  /** 获取 Claude 统筹会话当前最后一条链消息 UUID（供 forkSession upToMessageId 使用） */
  lastLeadMessageId?(agent: AgentId, sessionId: string, workspace: string): Promise<string | undefined>;
  /** 更新 run 最近一轮结束时的 headManifest */
  setHeadManifest?(runId: string, manifestId: string): void;
  /** 更新工作区当前文件对应的 runId */
  setWorkspaceHead?(workspace: string, runId: string): void;
  /** 为检查点轮次绑定源会话 ID 与完整上下文快照（评审 #5 / #11） */
  setCheckpointMeta?(runId: string, turn: number, data: { leadSessionId?: string; contextSnapshot?: ContextEntry[] }): void;
  /** 消费归档恢复后的一次性闲置上下文核对提示（评审 #7） */
  clearStaleNotice?(runId: string): void;
  /** 远程工作区扩展：解析 Workspace、按工作区选择适配器/可用性/额度、设备名称与断线续接游标 */
  resolveWorkspace?(uri: string): Workspace;
  adapterFor?(workspace: string, agent: AgentId): AgentAdapter;
  availabilityForWorkspace?(workspace: string, refresh?: boolean): Promise<AvailabilityMap>;
  quotaForWorkspace?(workspace: string): Promise<QuotaMap>;
  projectContextForWs?(ws: Workspace): Promise<ContextStore>;
  hostLabel?(hostId: string): string;
  onRemoteProgress?(
    runId: string,
    info: { hostId: string; runKey: string; nodeId: string; lastSeq: number; agent?: AgentId },
  ): void;
  onRemoteRunDone?(runId: string, runKey: string): void;
  clearRemoteProgress?(runId: string): void;
  acquireRemoteWorkspaceLock?(workspace: string, ownerId: string): Promise<void>;
  releaseRemoteWorkspaceLock?(workspace: string, ownerId: string): Promise<void>;
  /** 判断远程设备是否正在卸载远程组件（卸载中拒绝在该设备上启动新轮次） */
  isHostUninstalling?(hostId: string): boolean;
}

interface ActiveRun {
  id: string;
  abort: AbortController;
  wsKey: string;
  approvals: Map<string, (approved: boolean) => void>;
}

interface TurnOwnership {
  token: symbol;
  abort: AbortController;
  wsKey: string;
}

/** 合并排队中的多条补充/纠正消息为下一轮提示词、附件列表与最后一条的临时分工覆盖 */
export function mergeQueuedMessages(items: QueuedMessage[]): {
  text: string;
  attachments: Attachment[];
  roleOverride?: Partial<RoleAssignment>;
} {
  const lines = items.map((item, idx) => {
    const prefix = item.intent === 'correction' ? '【纠正】' : '';
    const body = item.text.trim() || (item.attachments?.length ? `（附加了 ${item.attachments.length} 个文件）` : '');
    return `${idx + 1}. ${prefix}${body}`;
  });
  const attachments: Attachment[] = [];
  const seen = new Set<string>();
  let roleOverride: Partial<RoleAssignment> | undefined;
  for (const item of items) {
    for (const a of item.attachments ?? []) {
      if (!seen.has(a.path)) {
        seen.add(a.path);
        attachments.push(a);
      }
    }
    if (item.roleOverride) roleOverride = item.roleOverride;
  }
  return {
    text: ['【执行期间用户补充了以下内容（按时间顺序）】', ...lines].join('\n'),
    attachments,
    ...(roleOverride ? { roleOverride } : {}),
  };
}

/** 根据错误文本、取消状态与额度信息归类成员任务失败原因 */
export function classifyTaskFailure(
  message: string,
  opts: { cancelled?: boolean; agent: AgentId; quota?: QuotaMap },
): { reason: TaskFailReason; resetsAt?: number } {
  if (opts.cancelled) return { reason: 'cancelled' };
  if (/\b429\b|rate[\s_-]*limit|quota|too many requests|usage limit|额度/i.test(message)) {
    const q = opts.quota?.[opts.agent];
    const resetsAt = q?.fiveHour?.resetsAt ?? q?.weekly?.resetsAt;
    return { reason: 'quota', ...(resetsAt !== undefined ? { resetsAt } : {}) };
  }
  if (
    /未检测到正在运行|未运行|未安装|未登录|ECONNREFUSED|无法连接 Antigravity|authentication_failed|not logged in|探测超时/i.test(
      message,
    )
  ) {
    return { reason: 'unavailable' };
  }
  return { reason: 'error' };
}

/**
 * 严格判断原生会话 resume 报错是否属于“目标会话/线程不存在”（评审 #10）：
 * - 优先识别 adapter 抛出的结构化 SessionNotFoundError；
 * - 拒绝把普通文件 ENOENT、通用 HTTP 404/NOT_FOUND、额度/认证/取消误判为会话失效。
 */
export function isSessionNotFoundError(agent: AgentId, err: unknown): boolean {
  if (err instanceof SessionNotFoundError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (/已取消|aborted|cancel/i.test(msg)) return false;
  if (/\b429\b|rate[\s_-]*limit|quota|authentication_failed|未登录|未安装|未检测到正在运行/i.test(msg)) {
    return false;
  }
  if (agent === 'claude') {
    return /no\s+conversation\s+found\s+with\s+session|could\s+not\s+(?:find|resume)\s+session|session\s+(?:id\s+)?[\w-]*\s*(?:not\s*found|does\s+not\s+exist)|unknown\s+session\s+id/i.test(
      msg,
    );
  }
  if (agent === 'codex') {
    return /no\s+such\s+thread|thread\s+(?:id\s+)?[\w-]*\s*(?:not\s*found|does\s+not\s+exist)|could\s+not\s+(?:find|resume)\s+thread|rollout\s+.*not\s*found/i.test(
      msg,
    );
  }
  if (agent === 'antigravity') {
    return /conversation\s+(?:id\s+)?[\w-]*\s*(?:not\s*found|does\s+not\s+exist)|no\s+such\s+conversation/i.test(msg);
  }
  return false;
}

const STALE_PROJECT_ROLES_MS = 60 * 24 * 60 * 60 * 1000;

/** 判断项目方案评审结论是否过时：超过 60 天，或三家模型设置较评审时已变化（§6.2） */
export function isProjectRolesStale(
  project: ProjectRoles,
  currentModels?: ModelSettings,
  now = Date.now(),
): boolean {
  if (now - project.at > STALE_PROJECT_ROLES_MS) return true;
  if (project.models && currentModels) {
    for (const a of AGENTS) {
      const prev = project.models[a];
      const cur = currentModels[a];
      if ((prev?.model ?? '') !== (cur?.model ?? '') || (prev?.effort ?? '') !== (cur?.effort ?? '')) {
        return true;
      }
    }
  }
  return false;
}

/** 用 realpath 规范化工作区锁键；远程 URI 规范为 ssh://<hostId><uriPath>（不调用本机 realpath） */
export function normalizeWorkspaceKey(workspace: string): string {
  if (isRemoteWorkspaceUri(workspace)) {
    const parsed = parseWorkspaceUri(workspace);
    const normPath = parsed.looksWin32 ? parsed.uriPath.toLowerCase() : parsed.uriPath;
    return `ssh://${parsed.host}${normPath}`;
  }
  let canonical: string;
  try {
    canonical = realpathSync.native ? realpathSync.native(workspace) : realpathSync(workspace);
  } catch {
    canonical = resolve(workspace);
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? canonical.toLowerCase() : canonical;
}

/**
 * 工作流执行器 + 对话模式编排引擎：
 * - DAG 工作流按依赖并行调度，与对话模式共用同一工作区写锁
 * - 每对话唯一轮次所有权（TurnOwnership），串行化启动、结束、额度查询与排队交接
 * - 支持运行中排队（含 roleOverride）、单任务中止、子任务互斥与返工原子计数、附件落盘与五级可用性降级
 */
export class WorkflowEngine extends EventEmitter {
  private runs = new Map<string, ActiveRun>();
  /** 对话任务 / 节点追问的唯一轮次所有权：runId -> TurnOwnership */
  private activeTurns = new Map<string, TurnOwnership>();
  /** 正在进行中的非轮次原子操作（fork / checkout 等）：runId -> 计数，使 isBusy(runId) 阻塞并发删除/生命周期压缩（评审 #7） */
  private activeOps = new Map<string, number>();
  /** 工作区写锁：canonical workspace -> runId（对话、工作流与节点追问统一共用） */
  private workspaceLocks = new Map<string, string>();
  /** 活跃对话轮所属工作区 URI：runId -> workspace（用于判断退出时是否存在远程运行中任务） */
  private activeWorkspaces = new Map<string, string>();
  /** 正在运行中的成员任务独立控制器：`${runId}:${taskId}` -> AbortController */
  private taskControllers = new Map<string, AbortController>();
  /** 权威返工计数（防止并发 continue_task 越过上限 3） */
  private reworkCounts = new Map<string, number>();
  /** 记录被单任务停止（taskCancel）的成员任务，用于区分整轮取消 */
  private cancelledTasks = new Set<string>();
  /** 等待用户决定的权限请求：requestId -> 回调 */
  private permissions = new Map<string, (allow: boolean, expired?: boolean) => void>();
  /** 启动后恢复的远程续接任务取消句柄：runId -> cancelFn */
  private recoveredCancels = new Map<string, () => void>();

  constructor(
    private readonly store: ContextStore,
    private readonly getGlobalMcpUrl: () => string,
    /** 读取对话任务的最新状态（由运行记录提供，App 重启后仍可续接） */
    private readonly chatLookup: (runId: string) => ChatInfo | null,
    private readonly policy: EnginePolicy,
  ) {
    super();
  }

  // ---------- 工作区锁与轮次所有权 ----------

  private acquireWorkspaceLock(workspace: string, runId: string): string {
    const key = normalizeWorkspaceKey(workspace);
    const holder = this.workspaceLocks.get(key);
    if (holder && holder !== runId) {
      throw new Error('此工作区有任务正在运行。请停止当前任务或等待任务结束后重试。');
    }
    this.workspaceLocks.set(key, runId);
    return key;
  }

  private releaseWorkspaceLock(wsKey: string, runId: string): void {
    if (this.workspaceLocks.get(wsKey) === runId) {
      this.workspaceLocks.delete(wsKey);
    }
  }

  private resolveWs(workspace: string): Workspace {
    return this.policy.resolveWorkspace ? this.policy.resolveWorkspace(workspace) : new LocalWorkspace(workspace);
  }

  private availabilityFor(workspace: string, refresh?: boolean): Promise<AvailabilityMap> {
    if (this.policy.availabilityForWorkspace) {
      return this.policy.availabilityForWorkspace(workspace, refresh);
    }
    return this.policy.availability(refresh);
  }

  private quotaFor(workspace: string): Promise<QuotaMap> {
    if (this.policy.quotaForWorkspace) {
      return this.policy.quotaForWorkspace(workspace);
    }
    return this.policy.quota();
  }

  private releaseTurn(runId: string, owner: TurnOwnership): void {
    if (this.activeTurns.get(runId)?.token === owner.token) {
      this.activeTurns.delete(runId);
      this.activeWorkspaces.delete(runId);
      this.releaseWorkspaceLock(owner.wsKey, runId);
    }
  }

  /** 判断指定工作区当前是否持有写锁（供分支/文件切换校验） */
  isWorkspaceBusy(workspace: string): boolean {
    return this.workspaceLocks.has(normalizeWorkspaceKey(workspace));
  }

  /** 在持有工作区写锁的保护下执行异步操作（用于分支创建、文件切换等原子操作） */
  async withWorkspaceLock<T>(workspace: string, holderId: string, fn: () => Promise<T>): Promise<T> {
    const wsKey = this.acquireWorkspaceLock(workspace, holderId);
    try {
      return await fn();
    } finally {
      this.releaseWorkspaceLock(wsKey, holderId);
    }
  }

  /** 同时锁定 runId 与其工作区（供 fork / checkout 使用，防止 await 期间被删除或生命周期压缩交错，评审 #7） */
  async withRunLock<T>(runId: string, workspace: string, fn: () => Promise<T>): Promise<T> {
    const wsKey = this.acquireWorkspaceLock(workspace, runId);
    this.activeOps.set(runId, (this.activeOps.get(runId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (this.activeOps.get(runId) ?? 1) - 1;
      if (next <= 0) this.activeOps.delete(runId);
      else this.activeOps.set(runId, next);
      this.releaseWorkspaceLock(wsKey, runId);
    }
  }

  // ---------- 对话任务（统筹：Claude，不可用时可降级 Codex） ----------

  private assertHostNotUninstalling(workspace: string): void {
    if (!isRemoteWorkspaceUri(workspace)) return;
    const hostId = hostOfWorkspace(workspace);
    if (this.policy.isHostUninstalling?.(hostId)) {
      throw new Error('该设备正在卸载远程组件');
    }
  }

  /** 新建对话任务：先同步占锁与轮次所有权，再异步校验可用性、保存附件并启动第一轮 */
  async startChat(workspace: string, text: string, opts?: ChatSendOptions): Promise<string> {
    this.assertHostNotUninstalling(workspace);
    const runId = randomUUID();
    const wsKey = this.acquireWorkspaceLock(workspace, runId);
    const turn: TurnOwnership = { token: Symbol('turn'), abort: new AbortController(), wsKey };
    this.activeTurns.set(runId, turn);
    this.activeWorkspaces.set(runId, workspace);

    let handedOff = false;
    try {
      const ws = this.resolveWs(workspace);
      const availability = await this.availabilityFor(workspace);
      const settings = this.policy.roles();
      const project = this.policy.projectRoles(workspace);
      const baseRoles: RoleAssignment = {
        ...(settings.mode === 'manual' ? settings.manual : (project?.roles ?? DEFAULT_ROLES)),
        ...opts?.roleOverride,
      };
      const baseSource = settings.mode === 'manual' ? 'manual' : project ? 'project' : 'default';
      const remapped = remapRoles(baseRoles, baseSource, availability, project?.scores);
      if (!remapped.ok) {
        throw new Error(remapped.error);
      }

      const attachments = opts?.attachments?.length ? await saveAttachmentsWs(ws, runId, opts.attachments) : [];

      const oneLine = text.trim().replace(/\s+/g, ' ');
      const fallbackTitle = attachments.length ? `附件：${attachments.map((a) => a.name).join('、')}` : '新对话';
      const rawTitle = oneLine || fallbackTitle;
      const title = rawTitle.length > 40 ? rawTitle.slice(0, 40) + '…' : rawTitle;

      const workflow: Workflow = {
        id: 'chat',
        name: '对话任务',
        workspace,
        nodes: [{ id: 'lead', type: 'agent', position: { x: 0, y: 0 }, data: { title: '统筹', agent: remapped.lead } }],
        edges: [],
      };
      this.emitEvent(runId, { type: 'run-started', title, workflow, kind: 'chat' });
      this.emitEvent(runId, {
        type: 'node-started',
        nodeId: 'lead',
        title: '统筹',
        nodeType: 'agent',
        agent: remapped.lead,
      });

      handedOff = true;
      void this.runChatTurn(runId, turn, text, attachments, { roleOverride: opts?.roleOverride });
      return runId;
    } finally {
      if (!handedOff) this.releaseTurn(runId, turn);
    }
  }

  /**
   * 在对话任务中继续发消息：
   * - 运行中（含结束交接阶段）同步入队，绝不重叠启动；
   * - 空闲时同步占位后再做异步预检，防止并发 chat:send 双重启动。
   */
  async chatSend(runId: string, text: string, opts?: ChatSendOptions): Promise<ChatSendResult> {
    const info = this.chatLookup(runId);
    if (!info) throw new Error('找不到此对话，请从历史记录重新打开');
    if (info.lifecycle === 'archived') {
      throw new Error('对话已归档。恢复后即可继续发送消息。');
    }
    this.assertHostNotUninstalling(info.workspace);

    // 运行中直接同步排队（无任何 await 竞态）
    if (this.isBusy(runId)) {
      const ws = this.resolveWs(info.workspace);
      const attachments = opts?.attachments?.length ? await saveAttachmentsWs(ws, runId, opts.attachments) : [];
      const item: QueuedMessage = {
        id: randomUUID(),
        text,
        intent: opts?.intent ?? 'supplement',
        ...(attachments.length ? { attachments } : {}),
        ...(opts?.roleOverride ? { roleOverride: opts.roleOverride } : {}),
        ts: Date.now(),
      };
      this.emitEvent(runId, { type: 'queue-added', item });
      return { status: 'queued', item };
    }

    // 空闲：同步获取工作区锁与轮次所有权，阻塞并发 chat:send 进入排队分支
    const wsKey = this.acquireWorkspaceLock(info.workspace, runId);
    const turn: TurnOwnership = { token: Symbol('turn'), abort: new AbortController(), wsKey };
    this.activeTurns.set(runId, turn);
    this.activeWorkspaces.set(runId, info.workspace);

    let handedOff = false;
    try {
      const ws = this.resolveWs(info.workspace);
      const availability = await this.availabilityFor(info.workspace);
      const settings = this.policy.roles();
      const project = this.policy.projectRoles(info.workspace);
      const baseRoles: RoleAssignment = {
        ...(settings.mode === 'manual' ? settings.manual : (info.roles ?? project?.roles ?? DEFAULT_ROLES)),
        ...opts?.roleOverride,
      };
      const baseSource = settings.mode === 'manual' ? 'manual' : info.roles ? 'default' : project ? 'project' : 'default';
      const remapped = remapRoles(baseRoles, baseSource, availability, project?.scores);
      if (!remapped.ok) {
        throw new Error(remapped.error);
      }

      const attachments = opts?.attachments?.length ? await saveAttachmentsWs(ws, runId, opts.attachments) : [];
      handedOff = true;
      void this.runChatTurn(runId, turn, text, attachments, { roleOverride: opts?.roleOverride });
      return { status: 'started' };
    } finally {
      if (!handedOff) this.releaseTurn(runId, turn);
    }
  }

  /** 修改排队中的消息内容 */
  queueEdit(runId: string, id: string, text: string): void {
    const info = this.chatLookup(runId);
    if (!info) throw new Error('找不到此对话，请从历史记录重新打开');
    if (info.lifecycle === 'archived') throw new Error('对话已归档。恢复后即可继续发送消息。');
    const existing = info.pending.find((i) => i.id === id);
    if (!existing) throw new Error('这条消息已离开队列，请查看对话记录');
    this.emitEvent(runId, { type: 'queue-updated', item: { ...existing, text } });
  }

  /** 撤回排队中的消息 */
  queueWithdraw(runId: string, id: string): void {
    const info = this.chatLookup(runId);
    if (!info) throw new Error('找不到此对话，请从历史记录重新打开');
    if (info.lifecycle === 'archived') throw new Error('对话已归档。恢复后即可继续发送消息。');
    if (!info.pending.some((i) => i.id === id)) return;
    this.emitEvent(runId, { type: 'queue-removed', id });
  }

  /** 只停止某个正在运行的成员任务；其余并行成员继续，结果以“被用户中止”交回统筹 */
  taskCancel(runId: string, taskId: string): void {
    const key = `${runId}:${taskId}`;
    const ctrl = this.taskControllers.get(key);
    if (!ctrl) return;
    this.cancelledTasks.add(key);
    ctrl.abort();
  }

  /** 本轮使用的分工：先应用临时 roleOverride（如有），再按当前可用成员重映射 */
  private resolveRoles(
    runId: string,
    info: ChatInfo,
    availability: AvailabilityMap,
    roleOverride?: Partial<RoleAssignment>,
  ): {
    ok: true;
    roles: RoleAssignment;
    source: RoleSource;
    lead: AgentId;
    unavailable: Partial<Record<AgentId, AvailabilityMap[AgentId]['state']>>;
    note?: string;
    soloClaude?: boolean;
    staleRolesWarning?: boolean;
  } | { ok: false; error: string } {
    const settings = this.policy.roles();
    let baseRoles: RoleAssignment;
    let baseSource: 'default' | 'manual' | 'review' | 'project';
    let projectNote: string | undefined;
    let staleRolesWarning = false;
    const projectForWs = this.policy.projectRoles(info.workspace);
    let scores = projectForWs?.scores;

    if (settings.mode === 'manual') {
      baseRoles = { ...settings.manual };
      baseSource = 'manual';
      scores = undefined;
    } else if (info.roles) {
      baseRoles = { ...info.roles };
      baseSource = 'default';
      if (projectForWs && isProjectRolesStale(projectForWs, this.policy.allModels?.())) {
        staleRolesWarning = true;
      }
    } else {
      const project = projectForWs;
      if (project) {
        baseRoles = { ...project.roles };
        baseSource = 'project';
        scores = project.scores;
        staleRolesWarning = isProjectRolesStale(project, this.policy.allModels?.());
        projectNote = `沿用本项目 ${new Date(project.at).toLocaleDateString('zh-CN')} 的方案评审结果${staleRolesWarning ? '（评审结果可能已过时）' : ''}`;
      } else {
        baseRoles = { ...DEFAULT_ROLES };
        baseSource = 'default';
        scores = undefined;
      }
    }

    const hasOverride = !!roleOverride && Object.keys(roleOverride).length > 0;
    if (hasOverride) {
      baseRoles = { ...baseRoles, ...roleOverride };
    }

    const remapped = remapRoles(baseRoles, baseSource, availability, scores);
    if (!remapped.ok) return { ok: false, error: remapped.error };

    // 有临时 roleOverride 时标记 source='fallback'（不污染持久基线 roles）
    const effectiveSource: RoleSource = hasOverride ? 'fallback' : remapped.source;
    const overrideNote = hasOverride ? '本轮采用临时调整的分工' : undefined;
    const staleNote = staleRolesWarning && !projectNote ? '评审结果可能已过时' : undefined;
    const note = [overrideNote, remapped.note ?? projectNote, staleNote].filter(Boolean).join('；') || undefined;
    const hasUnavailable = Object.keys(remapped.unavailable).length > 0;
    const rolesChanged = !info.roles || ROLES.some((r) => info.roles![r] !== remapped.roles[r]);
    const shouldEmit =
      effectiveSource === 'fallback' ||
      effectiveSource === 'project' ||
      rolesChanged ||
      remapped.lead !== info.leadAgent;

    if (shouldEmit) {
      this.emitEvent(runId, {
        type: 'roles-assigned',
        roles: remapped.roles,
        source: effectiveSource,
        ...(effectiveSource === 'project' && scores ? { scores } : {}),
        ...(note ? { note } : {}),
        ...(hasUnavailable ? { unavailable: remapped.unavailable } : {}),
        lead: remapped.lead,
      });
    }

    return {
      ok: true,
      roles: remapped.roles,
      source: effectiveSource,
      lead: remapped.lead,
      unavailable: remapped.unavailable,
      note,
      soloClaude: remapped.soloClaude,
      staleRolesWarning,
    };
  }

  /**
   * 执行单轮对话：调用方必须已持有 turn 所有权与 wsKey 工作区锁。
   * 所有持锁步骤均位于 try/finally 内；释放锁前中止并等待所有未结束子任务，并在持锁期间原子完成排队交接。
   */
  private async runChatTurn(
    runId: string,
    turn: TurnOwnership,
    text: string,
    attachments: Attachment[] = [],
    opts?: { roleOverride?: Partial<RoleAssignment>; flushedIds?: string[] },
  ): Promise<void> {
    const turnSubtasks = new Set<Promise<unknown>>();
    let turnOk = false;
    let turnCancelled = false;
    let leadAgent: AgentId = 'claude';
    let handedOffToNextTurn = false;

    const trackSubtask = <T>(p: Promise<T>): Promise<T> => {
      turnSubtasks.add(p);
      void p.finally(() => turnSubtasks.delete(p));
      return p;
    };

    let remoteLockHeldWorkspace: string | undefined;

    try {
      const info = this.chatLookup(runId);
      if (!info) return;
      this.assertHostNotUninstalling(info.workspace);
      leadAgent = info.leadAgent;
      const ws = this.resolveWs(info.workspace);
      const isRemote = ws.host !== 'local';

      // contract-w3 #8 / review-w3 #10：远程工作区整轮（含附件、元数据、快照、lead 与子任务）持有 daemon 写锁
      if (isRemote && this.policy.acquireRemoteWorkspaceLock) {
        await this.policy.acquireRemoteWorkspaceLock(info.workspace, runId);
        remoteLockHeldWorkspace = info.workspace;
      }

      // 在写任何事件前先判断是否是从闲置/归档（超过 idleDays）恢复的首轮（§6.2 / 评审 #7）
      const idleDaysThreshold = this.policy.lifecycleSettings?.().idleDays ?? 30;
      const daysSinceUpdate = Math.floor((Date.now() - info.updatedAt) / (24 * 60 * 60 * 1000));
      let staleContextDays: number | undefined;
      if (info.staleNoticePendingDays && info.staleNoticePendingDays > 0) {
        staleContextDays = info.staleNoticePendingDays;
        this.policy.clearStaleNotice?.(runId);
      } else if (info.hasHistory && (info.lifecycle === 'idle' || daysSinceUpdate >= idleDaysThreshold)) {
        staleContextDays = Math.max(daysSinceUpdate, info.lifecycle === 'idle' ? idleDaysThreshold : 1);
      }

      // 每轮开始前（user-message 之前）拍检查点并发 checkpoint 事件（§2 / contract-w2 #1）
      // 兼容 W1 升级旧对话：轮号从已有最大检查点/完成轮/消息数延续，绝不回绕到 1（评审 #12）
      const turnNum = Math.max(info.checkpoints.at(-1)?.turn ?? 0, info.turns, info.userMessageCount) + 1;
      let leadMessageId: string | undefined;
      const claudeSessionAtCheckpoint = info.leadSessions.claude;
      if (!isRemote && claudeSessionAtCheckpoint && this.policy.lastLeadMessageId) {
        try {
          leadMessageId = await this.policy.lastLeadMessageId('claude', claudeSessionAtCheckpoint, info.workspace);
        } catch {
          leadMessageId = undefined;
        }
      }
      const chatContextEntries = this.policy.contextFor(runId).list();
      const contextVersions: Record<string, number> = {};
      for (const entry of chatContextEntries) {
        contextVersions[entry.key] = entry.version;
      }
      const prevManifest = info.headManifest ?? info.checkpoints.at(-1)?.files.manifestId;
      let filesSnap: TurnCheckpoint['files'] = { state: 'none' };
      if (isRemote) {
        // contract-w3 #2：远程工作区暂不支持文件回滚，对话与上下文回滚仍可用
        filesSnap = { state: 'none', reason: '远程工作区暂不支持恢复文件' };
      } else if (this.policy.createCheckpointSnapshot) {
        try {
          filesSnap = this.policy.createCheckpointSnapshot(info.workspace, prevManifest);
        } catch (err) {
          filesSnap = { state: 'none', reason: err instanceof Error ? err.message : String(err) };
        }
      }
      const checkpointEventIndex = (this.policy.eventCount?.(runId) ?? 0) + 1;
      const checkpoint: TurnCheckpoint = {
        turn: turnNum,
        eventIndex: checkpointEventIndex,
        ts: Date.now(),
        leadAgent: info.leadAgent,
        ...(leadMessageId ? { leadMessageId } : {}),
        contextVersions,
        files: filesSnap,
      };
      this.emitEvent(runId, { type: 'checkpoint', checkpoint });
      this.policy.setCheckpointMeta?.(runId, turnNum, {
        ...(claudeSessionAtCheckpoint && leadMessageId ? { leadSessionId: claudeSessionAtCheckpoint } : {}),
        contextSnapshot: chatContextEntries,
      });

      // 先落盘本轮 user-message，再确认消费队列（§1 / 评审 #6：先写新消息再清队列）
      this.emitEvent(runId, {
        type: 'user-message',
        nodeId: 'lead',
        text,
        ...(attachments.length ? { attachments } : {}),
      });
      if (opts?.flushedIds?.length) {
        this.emitEvent(runId, { type: 'queue-flushed', ids: opts.flushedIds });
      }

      const availability = await this.availabilityFor(info.workspace);
      const assigned = this.resolveRoles(runId, info, availability, opts?.roleOverride);
      if (!assigned.ok) {
        this.emitEvent(runId, { type: 'node-event', nodeId: 'lead', event: { kind: 'error', text: assigned.error } });
        this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'failed' });
        this.emitEvent(runId, { type: 'run-finished', ok: false, error: assigned.error });
        return;
      }

      leadAgent = assigned.lead;
      if (leadAgent !== info.leadAgent) {
        this.emitEvent(runId, {
          type: 'node-started',
          nodeId: 'lead',
          title: '统筹',
          nodeType: 'agent',
          agent: leadAgent,
        });
      }

      let roles = assigned.roles;
      this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'running' });

      // contract-w3 #8：远程使用“全部放行”时给出明确安全提示
      if (isRemote && this.policy.permissionMode() === 'full') {
        const hostLabel = this.policy.hostLabel?.(ws.host) ?? ws.host;
        this.emitEvent(runId, {
          type: 'node-event',
          nodeId: 'lead',
          event: { kind: 'status', text: `Agent 将在 ${hostLabel} 上直接执行命令，无需确认。` },
        });
      }

      const before = await ws.snapshot();
      let report: ArtifactReport | undefined;

      // task- 与 review- 各自独立编号，避免方案评审只读节点占用 task 序号（§7.1）
      const maxSeq = (prefix: string): number =>
        Object.keys(info.tasks)
          .map((k) => {
            const m = new RegExp(`^${prefix}(\\d+)$`).exec(k);
            return m ? Number(m[1]) : 0;
          })
          .reduce((a, b) => Math.max(a, b), 0);

      let taskSeq = maxSeq('task-');
      let reviewSeq = maxSeq('review-');
      const nextTaskId = (): string => `task-${++taskSeq}`;
      const nextReviewId = (): string => `review-${++reviewSeq}`;

      const readyCount = AGENTS.filter((a) => availability[a].state === 'ready').length;
      const canReview = assigned.source !== 'manual' && !opts?.roleOverride && readyCount >= 2;

      const teamDeps: TeamDeps = {
        delegate: (tasks) =>
          Promise.all(
            tasks.map((t) =>
              trackSubtask(
                this.runSubtask(runId, nextTaskId(), t, info.workspace, roles, leadAgent, turn.abort.signal, {
                  soloClaude: assigned.soloClaude,
                }),
              ),
            ),
          ),
        continueTask: (taskId, message) =>
          trackSubtask(
            this.handleContinueTask(runId, taskId, message, info.workspace, roles, leadAgent, turn.abort.signal, nextTaskId, {
              soloClaude: assigned.soloClaude,
            }),
          ),
        selectRoles: !canReview
          ? undefined
          : (requirement) =>
              trackSubtask(
                this.reviewPlans(runId, requirement, info.workspace, nextReviewId, turn.abort.signal).then((r) => {
                  if (r.roles) roles = r.roles;
                  return r.text;
                }),
              ),
        reportArtifacts: (r) => {
          report = r;
        },
      };
      this.policy.registerTeam(runId, teamDeps);

      const finishArtifacts = async (): Promise<void> => {
        try {
          const changes = await diffSnapshotsWs(ws, before, await ws.snapshot());
          if (report || changes.length) {
            this.emitEvent(runId, { type: 'artifacts', workspace: info.workspace, report, changes });
          }
        } catch {
          // 统计变更失败不影响对话
        }
        // 每轮结束单独记录结束快照（headManifest）与工作区头指针（workspaceHead）；远程暂不支持文件检查点
        if (!isRemote && this.policy.createCheckpointSnapshot) {
          try {
            const endSnap = this.policy.createCheckpointSnapshot(info.workspace, filesSnap.manifestId);
            if (endSnap.manifestId) {
              this.policy.setHeadManifest?.(runId, endSnap.manifestId);
              this.policy.setWorkspaceHead?.(info.workspace, runId);
            }
          } catch {
            // 结束快照失败不影响对话完成
          }
        }
      };

      // 拼装本轮提示词：
      // 1. 若切换到无历史会话的新统筹且对话已有历史，注入平台生成的交接摘要（评审 #8）
      // 2. 若上一轮被用户取消，注入平台生成的中断状态说明（§7.2）
      // 3. 若有附件，附上附件清单（§3）
      const promptParts: string[] = [];
      const resumeSessionId = info.leadSessions[leadAgent];
      let injectedHandoff = false;
      if (!resumeSessionId && info.hasHistory) {
        const handoff = this.policy.handoffSummary?.(runId);
        if (handoff) {
          promptParts.push(handoff);
          injectedHandoff = true;
        }
      }
      if (info.lastTurnCancelled) {
        promptParts.push(this.buildInterruptSummary(info));
      }
      promptParts.push(text);
      if (attachments.length) {
        promptParts.push(formatAttachmentsSection(attachments));
      }
      const leadPrompt = promptParts.filter(Boolean).join('\n\n');
      const leadExtra = {
        teamMcpUrl: this.policy.teamMcpUrl(runId),
        systemPromptAppend: leadSystemPrompt({
          workspace: info.workspace,
          roles,
          source: assigned.source,
          canReview,
          leadAgent,
          unavailable: assigned.unavailable,
          note: assigned.note,
          soloClaude: assigned.soloClaude,
          staleRolesWarning: assigned.staleRolesWarning,
          staleContextDays,
        }),
        skipPreamble: true,
      };

      try {
        let leadProducedOutput = false;
        try {
          await this.streamAgent(
            runId,
            'lead',
            leadAgent,
            { prompt: leadPrompt, cwd: info.workspace, resumeSessionId },
            turn.abort.signal,
            leadExtra,
            () => {
              leadProducedOutput = true;
            },
          );
        } catch (firstErr) {
          // 仅在明确确认原生会话不存在且本轮尚未产生任何输出/工具调用时才自动新开会话接续（评审 #10）
          if (
            resumeSessionId &&
            !leadProducedOutput &&
            !turn.abort.signal.aborted &&
            isSessionNotFoundError(leadAgent, firstErr)
          ) {
            const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
            this.emitEvent(runId, { type: 'session-recovered', nodeId: 'lead', agent: leadAgent, reason });
            const recoveryParts: string[] = [
              '【原会话无法继续。请根据以下材料接续对话。】',
            ];
            if (!injectedHandoff) {
              const handoff = this.policy.handoffSummary?.(runId);
              if (handoff) recoveryParts.push(handoff);
            }
            recoveryParts.push(leadPrompt);
            await this.streamAgent(
              runId,
              'lead',
              leadAgent,
              { prompt: recoveryParts.filter(Boolean).join('\n\n'), cwd: info.workspace },
              turn.abort.signal,
              leadExtra,
            );
          } else {
            throw firstErr;
          }
        }
        if (turn.abort.signal.aborted) {
          throw new Error('已取消');
        }
        turnOk = true;
        await finishArtifacts();
        this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'done' });
        this.emitEvent(runId, { type: 'run-finished', ok: true });
      } catch (err) {
        turnCancelled = turn.abort.signal.aborted;
        const rawMsg = err instanceof Error ? err.message : String(err);
        const msg = turnCancelled ? '已取消' : rawMsg;
        if (!turnCancelled && classifyTaskFailure(rawMsg, { agent: leadAgent }).reason === 'unavailable') {
          this.policy.invalidateAvailability?.();
          void this.availabilityFor(info.workspace, true).catch(() => undefined);
        }
        await finishArtifacts();
        this.emitEvent(runId, { type: 'node-event', nodeId: 'lead', event: { kind: 'error', text: msg } });
        this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'failed' });
        this.emitEvent(runId, { type: 'run-finished', ok: false, error: msg });
      }
    } catch (err) {
      // 任何持锁阶段初始化异常（如 snapshot 抛错）都不会静默丢失或泄露锁
      const msg = turn.abort.signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err);
      turnCancelled = turn.abort.signal.aborted;
      this.emitEvent(runId, { type: 'node-event', nodeId: 'lead', event: { kind: 'error', text: msg } });
      this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'failed' });
      this.emitEvent(runId, { type: 'run-finished', ok: false, error: msg });
    } finally {
      // 1. 释放工作区锁前必须取消并等待所有未完成子任务，防止孤儿任务继续写工作区（评审 #1）
      if (turnSubtasks.size > 0) {
        turn.abort.abort();
        await Promise.allSettled([...turnSubtasks]);
      }
      this.policy.unregisterTeam(runId);
      this.policy.clearRemoteProgress?.(runId);
      if (remoteLockHeldWorkspace && this.policy.releaseRemoteWorkspaceLock) {
        await this.policy.releaseRemoteWorkspaceLock(remoteLockHeldWorkspace, runId).catch(() => undefined);
      }

      // 2. 在仍然持有轮次所有权与工作区锁的前提下串行完成排队交接（评审 #2）
      try {
        handedOffToNextTurn = await this.handoffPendingQueue(runId, turn, turnOk, turnCancelled, leadAgent);
      } catch {
        handedOffToNextTurn = false;
      }

      if (!handedOffToNextTurn) {
        this.releaseTurn(runId, turn);
      }
    }
  }

  /**
   * 持锁完成排队交接：
   * - 失败/取消：退回当前队列并清空；
   * - 成功：先查额度，再重读最新队列（反映查询期间的编辑/撤回/新增）；额度不可读或 ≥90% 时退回，
   *   否则原地将轮次所有权与工作区锁交接给下一轮（下一轮先写 user-message 再发 queue-flushed）。
   */
  private async handoffPendingQueue(
    runId: string,
    currentTurn: TurnOwnership,
    turnOk: boolean,
    turnCancelled: boolean,
    leadAgent: AgentId,
  ): Promise<boolean> {
    const initialPending = this.chatLookup(runId)?.pending ?? [];
    if (!initialPending.length) return false;

    if (!turnOk) {
      this.emitEvent(runId, {
        type: 'queue-restored',
        items: initialPending,
        reason: turnCancelled
          ? '本轮已停止。排队消息已放回输入框，可重新发送。'
          : '本轮失败。排队消息已放回输入框，可重新发送。',
      });
      return false;
    }

    const wsUri = this.chatLookup(runId)?.workspace ?? '';
    const quotaMap = await this.quotaFor(wsUri).catch(() => undefined);
    // 查完额度后重新读取最新队列，避免重复执行查询期间已被撤回/修改的条目
    const latestPending = this.chatLookup(runId)?.pending ?? [];
    if (!latestPending.length) return false;

    const leadQuota = quotaMap?.[leadAgent];
    if (!leadQuota?.ok) {
      this.emitEvent(runId, {
        type: 'queue-restored',
        items: latestPending,
        reason: `无法确认 ${AGENT_LABELS[leadAgent]} 当前额度，排队消息已放回输入框，请确认后再发送。`,
      });
      return false;
    }

    const leadFiveHour = leadQuota.fiveHour?.usedPercent;
    if (typeof leadFiveHour === 'number' && leadFiveHour >= AUTO_FLUSH_QUOTA_THRESHOLD) {
      this.emitEvent(runId, {
        type: 'queue-restored',
        items: latestPending,
        reason: `${AGENT_LABELS[leadAgent]} 5 小时额度已使用 ${Math.round(leadFiveHour)}%。排队消息已放回输入框，请确认后再发送。`,
      });
      return false;
    }

    const merged = mergeQueuedMessages(latestPending);
    const nextTurn: TurnOwnership = {
      token: Symbol('turn'),
      abort: new AbortController(),
      wsKey: currentTurn.wsKey,
    };
    this.activeTurns.set(runId, nextTurn);
    void this.runChatTurn(runId, nextTurn, merged.text, merged.attachments, {
      roleOverride: merged.roleOverride,
      flushedIds: latestPending.map((i) => i.id),
    });
    return true;
  }

  /**
   * 同步预占任务与返工计数后再进入异步执行，彻底避免并发 continue_task 绕过互斥或超过 3 次返工上限（评审 #7）。
   */
  private handleContinueTask(
    runId: string,
    taskId: string,
    message: string,
    workspace: string,
    roles: RoleAssignment,
    leadAgent: AgentId,
    parentSignal: AbortSignal,
    nextTaskId: () => string,
    opts?: { soloClaude?: boolean },
  ): Promise<SubtaskResult> {
    if (!taskId.startsWith('task-')) {
      return Promise.resolve({
        taskId,
        agent: leadAgent,
        title: taskId,
        ok: false,
        reason: 'error',
        output: `只允许对成员实现任务（task- 开头）调用 continue_task，不能续接 ${taskId}。`,
      });
    }

    const latest = this.chatLookup(runId);
    const task = latest?.tasks[taskId];
    if (!task?.agent) {
      return Promise.resolve({
        taskId,
        agent: leadAgent,
        title: taskId,
        ok: false,
        reason: 'error',
        output: `找不到任务 ${taskId}`,
      });
    }

    const taskMeta = latest?.taskMeta[taskId];
    // 分支继承的成员任务不 resume 父对话原生会话：新开会话 + 附原任务说明与产出摘要，分配新 task_id（§4.3 / contract-w2 #3）
    if (taskMeta?.inherited) {
      const newTaskId = nextTaskId();
      const origSummary = this.policy.taskSummary?.(runId, taskId);
      const inheritedInstructions = [
        `【本会话从原对话的任务 ${taskId} 接续。】`,
        origSummary ?? `原任务：${task.title}`,
        `### 新的修改要求\n${message}`,
      ].join('\n\n');
      const spec: SubtaskSpec = {
        agent: task.agent,
        title: task.title,
        instructions: inheritedInstructions,
        role: taskMeta.role,
        readOnly: taskMeta.readOnly,
      };
      return this.runSubtask(runId, newTaskId, spec, workspace, roles, leadAgent, parentSignal, {
        soloClaude: opts?.soloClaude,
      }).then((res) => ({
        ...res,
        taskId: newTaskId,
        output: `【已在独立会话中接续原任务 ${taskId}。后续请使用本分支的任务 ID ${newTaskId}。】\n\n${res.output}`,
      }));
    }

    const taskKey = `${runId}:${taskId}`;
    if (this.taskControllers.has(taskKey)) {
      return Promise.resolve({
        taskId,
        agent: task.agent,
        title: task.title,
        ok: false,
        reason: 'busy',
        output: `任务 ${taskId} 正在运行中，请等待其完成后再继续调用。`,
      });
    }

    const persistedCount = latest?.reworkCounts[taskId] ?? 0;
    const currentCount = Math.max(persistedCount, this.reworkCounts.get(taskKey) ?? 0);
    if (currentCount >= MAX_REWORK_COUNT) {
      this.emitEvent(runId, { type: 'task-result', nodeId: taskId, ok: false, reason: 'rework-limit' });
      return Promise.resolve({
        taskId,
        agent: task.agent,
        title: task.title,
        ok: false,
        reason: 'rework-limit',
        output: `任务 ${taskId} 已达到返工上限（${MAX_REWORK_COUNT} 次）。请向用户汇报当前进展与问题，由用户决定后续方案。`,
      });
    }

    // 首次 await 前同步递增返工计数并预占任务控制器
    this.reworkCounts.set(taskKey, currentCount + 1);
    const spec: SubtaskSpec = {
      agent: task.agent,
      title: task.title,
      instructions: message,
      role: taskMeta?.role,
      readOnly: taskMeta?.readOnly,
    };

    return this.runSubtask(runId, taskId, spec, workspace, roles, leadAgent, parentSignal, {
      resumeSessionId: task.sessionId,
      soloClaude: opts?.soloClaude,
      onPreflightReject: () => {
        // 成员未实际启动时回退本次预占的返工计数
        const cur = this.reworkCounts.get(taskKey) ?? 1;
        this.reworkCounts.set(taskKey, Math.max(0, cur - 1));
      },
    });
  }

  /** 生成取消后下一轮的中断状态说明（§7.2） */
  private buildInterruptSummary(info: ChatInfo): string {
    const taskLines = Object.entries(info.tasks)
      .filter(([id]) => id.startsWith('task-'))
      .map(([id, t]) => `- ${id}（${t.agent ? AGENT_LABELS[t.agent] : '未知'} · ${t.title}）：${t.state ?? 'unknown'}`);
    if (!taskLines.length) {
      return '【系统提示：上一轮被用户中止，尚未分派成员任务。请结合以下新消息决定下一步。】';
    }
    return ['【系统提示：上一轮被用户中止，以下为已有任务的状态】', ...taskLines].join('\n');
  }

  /**
   * 方案评审：只让当前可用成员各写一份方案（只读、并行），再互相盲评（只读、并行），按得分分工。
   * - 评审节点 ID 使用 review- 前缀；
   * - 仅 2 位成员参与评审时作为临时 fallback，不覆盖原分工基线与项目评审结论（评审 #9）；
   * - 3 位成员完整评审才更新项目基线。
   */
  private async reviewPlans(
    runId: string,
    requirement: string,
    workspace: string,
    nextReviewId: () => string,
    signal: AbortSignal,
  ): Promise<{ text: string; roles?: RoleAssignment }> {
    const availability = await this.availabilityFor(workspace);
    const participants = AGENTS.filter((a) => availability[a].state === 'ready');
    if (participants.length < 2) {
      return { text: '可用成员不足两位，无法进行方案评审，保持当前分工。' };
    }

    const runReadOnly = async (agent: AgentId, title: string, prompt: string): Promise<string | null> => {
      const nodeId = nextReviewId();
      const roScope = readOnlyScope(runId, nodeId);
      this.policy.registerReadOnly?.(roScope);
      this.emitEvent(runId, { type: 'node-started', nodeId, title, nodeType: 'agent', agent, prompt });
      this.emitEvent(runId, { type: 'node-state', nodeId, state: 'running' });
      try {
        const out = await this.streamAgent(runId, nodeId, agent, { prompt, cwd: workspace, readOnly: true }, signal);
        if (signal.aborted) throw new Error('已取消');
        this.emitEvent(runId, { type: 'node-state', nodeId, state: 'done' });
        return out.trim() || null;
      } catch (err) {
        this.emitEvent(runId, {
          type: 'node-event',
          nodeId,
          event: { kind: 'error', text: signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err) },
        });
        this.emitEvent(runId, { type: 'node-state', nodeId, state: 'failed' });
        return null;
      } finally {
        this.policy.unregisterReadOnly?.(roScope);
        this.policy.dropContext(roScope);
      }
    };

    // 第一轮：仅可用成员出方案
    const plans = await Promise.all(
      participants.map((a) => runReadOnly(a, '方案评审 · 出方案', planPrompt(requirement, workspace))),
    );
    const authors = participants.filter((_, i) => plans[i]);
    if (authors.length < 2) {
      return { text: '方案评审未能进行：成功提交方案的成员不足两位，保持当前分工。' };
    }

    // 匿名：随机分配字母，评审者看不出作者
    const letters = ['A', 'B', 'C'];
    const shuffled = [...authors].sort(() => Math.random() - 0.5);
    const labelOf = new Map(shuffled.map((a, i) => [a, letters[i]]));
    const planOf = new Map(authors.map((a) => [a, plans[participants.indexOf(a)]!]));

    // 第二轮：可用成员互评（不评自己的方案）
    const received: Partial<Record<AgentId, { frontend: number; backend: number }[]>> = {};
    await Promise.all(
      participants.map(async (reviewer) => {
        const others = shuffled.filter((a) => a !== reviewer);
        if (!others.length) return;
        const list = others.map((a) => ({ label: labelOf.get(a)!, text: planOf.get(a)! }));
        const out = await runReadOnly(reviewer, '方案评审 · 评审', reviewPrompt(requirement, list));
        if (!out) return;
        const scores = parseScores(out, list.map((l) => l.label));
        for (const a of others) {
          const sc = scores[labelOf.get(a)!];
          if (sc) (received[a] ??= []).push(sc);
        }
      }),
    );
    const scores = averageScores(received);
    if (Object.keys(scores).length < 2) {
      return { text: '方案评审未能得出有效评分，保持当前分工。' };
    }
    const roles = bestAssignment(scores, participants);

    // 胜出方案写入项目层共享上下文（若不超 16k 限额），跨对话可复用（§5.3）
    const ws = this.resolveWs(workspace);
    const projectCtx = this.policy.projectContextForWs
      ? await this.policy.projectContextForWs(ws)
      : this.policy.projectContextFor(workspace);
    for (const role of ['frontend', 'backend'] as const) {
      const plan = planOf.get(roles[role]);
      if (plan) {
        const body = planSection(plan, role);
        if (!projectCtx.wouldExceedBudget(`plan-${role}`, body, 16_000).exceeded) {
          projectCtx.set(`plan-${role}`, body, roles[role]);
        }
      }
    }

    const isPartialReview = participants.length < AGENTS.length;
    if (!isPartialReview) {
      this.policy.setProjectRoles(workspace, { roles, scores, at: Date.now() });
    }

    const unavailable: Partial<Record<AgentId, AvailabilityMap[AgentId]['state']>> = {};
    for (const a of AGENTS) {
      if (availability[a].state !== 'ready') unavailable[a] = availability[a].state;
    }
    const sampleNote = isPartialReview
      ? '仅 2 位可用成员参与评审（评审样本较少），结果仅作本轮临时分工，成员恢复后沿用原基线'
      : undefined;
    this.emitEvent(runId, {
      type: 'roles-assigned',
      roles,
      source: isPartialReview ? 'fallback' : 'review',
      scores,
      ...(sampleNote ? { note: sampleNote } : {}),
      ...(Object.keys(unavailable).length ? { unavailable } : {}),
    });

    const table = participants
      .filter((a) => scores[a])
      .map(
        (a) =>
          `- ${AGENT_LABELS[a]}：前端 ${scores[a]!.frontend} 分，后端 ${scores[a]!.backend} 分（${scores[a]!.reviews} 份评审）`,
      )
      .join('\n');
    const sampleTip = sampleNote ? `\n\n> 注：${sampleNote}。` : '';
    return {
      roles,
      text: `方案评审完成。${sampleTip}\n\n## 各方案得分（同行盲评平均分）\n${table}\n\n## 新分工\n${describeRoles(roles)}\n\n胜出方案已写入项目层共享上下文 plan-frontend / plan-backend。分派实现任务时请让负责人按对应方案实现，并在分派说明中注明要读取的 key。`,
    };
  }

  /**
   * 执行成员任务：
   * - 在首次 await 之前同步预占 taskControllers（防止并行冲突）
   * - 不可用/额度预检失败也发射 node-started/node-state/task-result 供界面展示改派
   * - soloClaude 且 role='review' 时强制新开独立只读会话（不能被 readOnly:false 覆盖）
   * - 完成路径再次核验取消状态，统一归类 cancelled
   */
  private async runSubtask(
    runId: string,
    taskId: string,
    spec: SubtaskSpec,
    workspace: string,
    roles: RoleAssignment,
    leadAgent: AgentId,
    parentSignal: AbortSignal,
    opts?: { resumeSessionId?: string; soloClaude?: boolean; onPreflightReject?: () => void },
  ): Promise<SubtaskResult> {
    const taskKey = `${runId}:${taskId}`;

    // 首次 await 前同步检查并预占任务控制器（评审 #7）
    if (this.taskControllers.has(taskKey)) {
      return {
        taskId,
        agent: spec.agent,
        title: spec.title,
        ok: false,
        reason: 'busy',
        output: `任务 ${taskId} 正在运行中，请等待其完成后再继续调用。`,
      };
    }

    const taskAbort = new AbortController();
    const onParentAbort = (): void => taskAbort.abort();
    if (parentSignal.aborted) taskAbort.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    this.taskControllers.set(taskKey, taskAbort);
    this.cancelledTasks.delete(taskKey);

    try {
      if (taskAbort.signal.aborted) {
        opts?.onPreflightReject?.();
        this.emitEvent(runId, {
          type: 'node-started',
          nodeId: taskId,
          title: spec.title,
          nodeType: 'agent',
          agent: spec.agent,
          prompt: spec.instructions,
        });
        this.emitEvent(runId, { type: 'node-event', nodeId: taskId, event: { kind: 'error', text: '被用户中止' } });
        this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'failed' });
        this.emitEvent(runId, { type: 'task-result', nodeId: taskId, ok: false, reason: 'cancelled' });
        return { taskId, agent: spec.agent, title: spec.title, ok: false, reason: 'cancelled', output: '被用户中止' };
      }

      // 分派前校验被分派成员是否可用（§8.3 / 评审 #9：失败也发 task-result 以便界面提供改派按钮）
      const availability = await this.availabilityFor(workspace);
      if (taskAbort.signal.aborted) {
        opts?.onPreflightReject?.();
        this.emitEvent(runId, {
          type: 'node-started',
          nodeId: taskId,
          title: spec.title,
          nodeType: 'agent',
          agent: spec.agent,
          prompt: spec.instructions,
        });
        this.emitEvent(runId, { type: 'node-event', nodeId: taskId, event: { kind: 'error', text: '被用户中止' } });
        this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'failed' });
        this.emitEvent(runId, { type: 'task-result', nodeId: taskId, ok: false, reason: 'cancelled' });
        return { taskId, agent: spec.agent, title: spec.title, ok: false, reason: 'cancelled', output: '被用户中止' };
      }

      const targetAvail = availability[spec.agent];
      if (targetAvail.state !== 'ready') {
        opts?.onPreflightReject?.();
        const alternatives = AGENTS.filter((a) => a !== spec.agent && availability[a].state === 'ready');
        const altText = alternatives.length
          ? `建议改派给 ${alternatives.map((a) => AGENT_LABELS[a]).join(' 或 ')}，或先询问用户。`
          : '当前无其他可用成员，请告知用户。';
        const reasonText = `${AGENT_LABELS[spec.agent]} 当前不可用（${AVAILABILITY_LABELS[targetAvail.state]}${targetAvail.detail ? `：${targetAvail.detail}` : ''}）。${altText}`;
        const reason: TaskFailReason = targetAvail.state === 'quota-exhausted' ? 'quota' : 'unavailable';

        this.emitEvent(runId, {
          type: 'node-started',
          nodeId: taskId,
          title: spec.title,
          nodeType: 'agent',
          agent: spec.agent,
          prompt: spec.instructions,
        });
        this.emitEvent(runId, { type: 'node-event', nodeId: taskId, event: { kind: 'error', text: reasonText } });
        this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'failed' });
        this.emitEvent(runId, {
          type: 'task-result',
          nodeId: taskId,
          ok: false,
          reason,
          ...(targetAvail.resetsAt !== undefined ? { resetsAt: targetAvail.resetsAt } : {}),
        });
        return {
          taskId,
          agent: spec.agent,
          title: spec.title,
          ok: false,
          reason,
          resetsAt: targetAvail.resetsAt,
          output: reasonText,
        };
      }

      // 仅 Claude 可用且承担 review 职责：由结构化 role 强制独立只读会话，不允许 readOnly:false 覆盖（评审 #9）
      const forceSoloReview = !!opts?.soloClaude && spec.agent === 'claude' && spec.role === 'review';
      const readOnly = forceSoloReview ? true : !!spec.readOnly;
      const resumeSessionId = forceSoloReview ? undefined : opts?.resumeSessionId;

      this.policy.setTaskMeta?.(runId, taskId, { role: spec.role, readOnly });

      this.emitEvent(runId, {
        type: 'node-started',
        nodeId: taskId,
        title: spec.title,
        nodeType: 'agent',
        agent: spec.agent,
        prompt: spec.instructions,
      });
      this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'running' });

      const latestInfo = this.chatLookup(runId);
      const prompt = resumeSessionId
        ? spec.instructions
        : subtaskPrompt(spec, workspace, roles, leadAgent, latestInfo?.attachments ?? []);
      let output: string;
      let subtaskProducedOutput = false;
      try {
        output = await this.streamAgent(
          runId,
          taskId,
          spec.agent,
          { prompt, cwd: workspace, resumeSessionId, readOnly },
          taskAbort.signal,
          {},
          () => {
            subtaskProducedOutput = true;
          },
        );
      } catch (firstErr) {
        // 成员原生会话失效：仅在明确会话不存在且未产生任何输出时自动新开会话接续（评审 #10）
        if (
          resumeSessionId &&
          !subtaskProducedOutput &&
          !this.cancelledTasks.has(taskKey) &&
          !taskAbort.signal.aborted &&
          isSessionNotFoundError(spec.agent, firstErr)
        ) {
          const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
          this.emitEvent(runId, { type: 'session-recovered', nodeId: taskId, agent: spec.agent, reason });
          const summary = this.policy.taskSummary?.(runId, taskId);
          const recoveredSpec: SubtaskSpec = {
            ...spec,
            instructions: [
              '【原会话无法继续。请根据原任务摘要和本轮要求继续。】',
              summary,
              `### 新的修改要求\n${spec.instructions}`,
            ]
              .filter(Boolean)
              .join('\n\n'),
          };
          const recoveredPrompt = subtaskPrompt(
            recoveredSpec,
            workspace,
            roles,
            leadAgent,
            latestInfo?.attachments ?? [],
          );
          output = await this.streamAgent(
            runId,
            taskId,
            spec.agent,
            { prompt: recoveredPrompt, cwd: workspace, readOnly },
            taskAbort.signal,
          );
        } else {
          throw firstErr;
        }
      }

      // 完成路径再次核验取消状态，避免刚完成时已被中止却误报成功（评审 #7）
      if (this.cancelledTasks.has(taskKey) || taskAbort.signal.aborted) {
        this.emitEvent(runId, { type: 'node-event', nodeId: taskId, event: { kind: 'error', text: '被用户中止' } });
        this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'failed' });
        this.emitEvent(runId, { type: 'task-result', nodeId: taskId, ok: false, reason: 'cancelled' });
        return { taskId, agent: spec.agent, title: spec.title, ok: false, reason: 'cancelled', output: '被用户中止' };
      }

      this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'done' });
      this.emitEvent(runId, { type: 'task-result', nodeId: taskId, ok: true });
      return { taskId, agent: spec.agent, title: spec.title, ok: true, output };
    } catch (err) {
      const wasCancelled = this.cancelledTasks.has(taskKey) || taskAbort.signal.aborted;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = wasCancelled ? '被用户中止' : rawMsg;
      const quotaMap = await this.quotaFor(workspace).catch(() => undefined);
      const classified = classifyTaskFailure(rawMsg, { cancelled: wasCancelled, agent: spec.agent, quota: quotaMap });

      if (classified.reason === 'unavailable') {
        this.policy.invalidateAvailability?.();
        void this.availabilityFor(workspace, true).catch(() => undefined);
      }

      this.emitEvent(runId, { type: 'node-event', nodeId: taskId, event: { kind: 'error', text: msg } });
      this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'failed' });
      this.emitEvent(runId, {
        type: 'task-result',
        nodeId: taskId,
        ok: false,
        reason: classified.reason,
        ...(classified.resetsAt !== undefined ? { resetsAt: classified.resetsAt } : {}),
      });
      return {
        taskId,
        agent: spec.agent,
        title: spec.title,
        ok: false,
        reason: classified.reason,
        resetsAt: classified.resetsAt,
        output: wasCancelled ? '被用户中止' : `失败：${msg}`,
      };
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
      this.taskControllers.delete(taskKey);
      this.cancelledTasks.delete(taskKey);
    }
  }

  // ---------- 权限请求 ----------

  respondPermission(requestId: string, allow: boolean): void {
    this.permissions.get(requestId)?.(allow, false);
  }

  /** 同步远端权限过期或远端解决结果，立即收掉本机界面上的审批卡片（review-w3 #8） */
  resolveRemotePermission(requestId: string, allow: boolean, expired = false): void {
    this.permissions.get(requestId)?.(allow, expired);
  }

  /** 启动后恢复的远程任务使用原编排器通道弹出权限审批并响应 run:permission（review-w3 #7） */
  requestRecoveredPermission(
    runId: string,
    nodeId: string,
    workspace: string,
    platform: RemotePlatform,
    tool: string,
    input: Record<string, unknown>,
    meta?: { requestId: string; expiresAt?: number },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const handler = this.permissionHandler(runId, nodeId, signal ?? new AbortController().signal, workspace, false, platform)!;
    return handler(tool, input, meta);
  }

  /** 注册/注销启动后恢复的远程任务取消回调（使用户点击停止能中止远端任务，review-w3 #7） */
  registerRecoveredCancel(runId: string, cancelFn: () => void): () => void {
    this.recoveredCancels.set(runId, cancelFn);
    return () => {
      if (this.recoveredCancels.get(runId) === cancelFn) {
        this.recoveredCancels.delete(runId);
      }
    };
  }

  /**
   * 权限请求：按当前审批模式决定是否需要询问用户（每次请求时读取，中途切换立即生效）。
   * - 远程请求沿用远端 requestId 以便与 daemon 的 15 分钟过期通知精确对齐（review-w3 #8）
   * - 已中止的信号立即拒绝且不发请求事件，结束时移除监听避免泄漏。
   */
  private permissionHandler(
    runId: string,
    nodeId: string,
    signal: AbortSignal,
    workspace: string,
    readOnly?: boolean,
    platform?: RemotePlatform,
  ): RunContext['requestPermission'] {
    const remoteHost = isRemoteWorkspaceUri(workspace) ? hostOfWorkspace(workspace) : undefined;
    return (tool, input, meta) => {
      if (readOnly || signal.aborted) return Promise.resolve(false);
      const mode = this.policy.permissionMode();
      if (mode === 'full' || (mode === 'auto' && !isRisky(tool, input, workspace, platform))) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const requestId = meta?.requestId || randomUUID();
        const onAbort = (): void => settle(false, true);
        const settle = (allow: boolean, expired = false): void => {
          if (!this.permissions.delete(requestId)) return;
          signal.removeEventListener('abort', onAbort);
          this.emitEvent(runId, {
            type: 'permission-result',
            requestId,
            allow,
            ...(expired ? { expired: true } : {}),
          });
          resolve(allow);
        };
        this.permissions.set(requestId, settle);
        signal.addEventListener('abort', onAbort, { once: true });
        const rawDetail = describeTool(tool, input);
        const detail = remoteHost ? `[${this.policy.hostLabel?.(remoteHost) ?? remoteHost}] ${rawDetail}` : rawDetail;
        this.emitEvent(runId, { type: 'permission-request', nodeId, requestId, tool, detail });
      });
    };
  }

  /** 运行一个 Agent 并把事件推送到指定节点，返回最终产出 */
  private async streamAgent(
    runId: string,
    nodeId: string,
    agent: AgentId,
    task: TaskSpec,
    signal: AbortSignal,
    extra: Partial<RunContext> = {},
    onOutput?: () => void,
  ): Promise<string> {
    if (signal.aborted) throw new Error('已取消');
    let output = '';
    const choice = await this.policy.model(agent);
    if (signal.aborted) throw new Error('已取消');
    const withModel: TaskSpec = { ...task, model: task.model ?? choice.model, effort: task.effort ?? choice.effort };

    const isChat = !!this.chatLookup(runId);
    const isReviewNode = task.readOnly && nodeId.startsWith('review-');
    const mcpUrl = isReviewNode
      ? this.policy.readOnlyMcpUrl(readOnlyScope(runId, nodeId))
      : isChat
        ? nodeId === 'lead'
          ? this.policy.leadMcpUrl(runId)
          : this.policy.taskMcpUrl(runId, nodeId)
        : this.getGlobalMcpUrl();

    const ws = this.resolveWs(task.cwd);
    const adapter = this.policy.adapterFor ? this.policy.adapterFor(task.cwd, agent) : adapters[agent];
    const remoteHostId = ws.host !== 'local' ? ws.host : undefined;
    const remoteRunKey = remoteHostId ? `${runId}:${nodeId}:${randomUUID().slice(0, 8)}` : undefined;

    for await (const ev of adapter.run(withModel, {
      mcpUrl,
      signal,
      requestPermission: this.permissionHandler(runId, nodeId, signal, task.cwd, task.readOnly, ws.platform),
      permissionMode: this.policy.permissionMode(),
      ...(remoteRunKey
        ? {
            remoteRunKey,
            remoteLockOwner: runId,
            onRemoteProgress: (rk, seq) => {
              this.policy.onRemoteProgress?.(runId, {
                hostId: remoteHostId!,
                runKey: rk,
                nodeId,
                lastSeq: seq,
                agent,
              });
            },
            onRemoteRunDone: (rk) => {
              this.policy.onRemoteRunDone?.(runId, rk);
            },
            onRemotePermissionResolved: (reqId, allow, expired) => {
              this.resolveRemotePermission(reqId, allow, expired);
            },
          }
        : {}),
      ...extra,
    })) {
      if (ev.kind === 'text' || ev.kind === 'tool' || ev.kind === 'done') {
        onOutput?.();
      }
      this.emitEvent(runId, { type: 'node-event', nodeId, event: ev });
      if (ev.kind === 'done') output = ev.output;
    }
    return output;
  }

  start(wf: Workflow): string {
    assertAcyclic(wf);
    const id = randomUUID();
    const wsKey = this.acquireWorkspaceLock(wf.workspace, id);
    const run: ActiveRun = { id, abort: new AbortController(), wsKey, approvals: new Map() };
    this.runs.set(run.id, run);
    try {
      const req = this.store.get('requirement')?.value.trim().replace(/\s+/g, ' ');
      const title = req ? (req.length > 40 ? req.slice(0, 40) + '…' : req) : wf.name;
      this.emitEvent(run.id, { type: 'run-started', title, workflow: wf, kind: 'workflow' });
    } catch (err) {
      this.runs.delete(run.id);
      this.releaseWorkspaceLock(wsKey, run.id);
      throw err;
    }
    void this.execute(wf, run).finally(() => {
      this.runs.delete(run.id);
      this.releaseWorkspaceLock(wsKey, run.id);
    });
    return run.id;
  }

  cancel(runId: string): void {
    this.runs.get(runId)?.abort.abort();
    this.activeTurns.get(runId)?.abort.abort();
    this.recoveredCancels.get(runId)?.();
  }

  isBusy(runId: string): boolean {
    return this.runs.has(runId) || this.activeTurns.has(runId) || this.activeOps.has(runId) || this.recoveredCancels.has(runId);
  }

  /** 是否存在任意正在运行的工作流或对话轮（退出前确认用） */
  hasActiveRuns(): boolean {
    return this.runs.size > 0 || this.activeTurns.size > 0 || this.activeOps.size > 0 || this.recoveredCancels.size > 0;
  }

  /** 返回指定远程设备上当前所有活跃中的对话 ID（含尚未落盘的 startChat 轮次与恢复中的远程任务） */
  activeRunIdsForHost(hostId: string): string[] {
    const ids = new Set<string>();
    for (const [runId, ws] of this.activeWorkspaces) {
      if (isRemoteWorkspaceUri(ws) && hostOfWorkspace(ws) === hostId) {
        ids.add(runId);
      }
    }
    for (const runId of this.recoveredCancels.keys()) {
      const info = this.chatLookup(runId);
      if (info && isRemoteWorkspaceUri(info.workspace) && hostOfWorkspace(info.workspace) === hostId) {
        ids.add(runId);
      }
    }
    return [...ids];
  }

  /** 是否存在运行中的远程对话轮（退出前提供“让远程任务继续运行”选项） */
  hasActiveRemoteRuns(): boolean {
    if (this.recoveredCancels.size > 0) return true;
    for (const ws of this.activeWorkspaces.values()) {
      if (isRemoteWorkspaceUri(ws)) return true;
    }
    return false;
  }

  /** 仅中止本机运行中的任务，保留远程任务在远端 daemon 继续运行 */
  async cancelLocalRunsOnly(): Promise<void> {
    for (const run of this.runs.values()) run.abort.abort();
    for (const [runId, turn] of this.activeTurns) {
      const ws = this.activeWorkspaces.get(runId);
      if (!ws || !isRemoteWorkspaceUri(ws)) {
        turn.abort.abort();
      }
    }
    await cancelActiveAntigravityConversations();
  }

  /** 退出时中止全部运行中的任务及远端 Antigravity 会话 */
  async cancelAll(): Promise<void> {
    for (const run of this.runs.values()) run.abort.abort();
    for (const turn of this.activeTurns.values()) turn.abort.abort();
    for (const cancelFn of [...this.recoveredCancels.values()]) cancelFn();
    await cancelActiveAntigravityConversations();
  }

  /** 在已有节点会话上继续对话（统一归档门禁 + 继承节点隔离分配独立任务 ID，评审 #6 / #9 / #10） */
  async followUp(
    runId: string,
    nodeId: string,
    info: { agent: AgentId; sessionId?: string; workspace: string; inherited?: boolean; lifecycle?: RunLifecycle; title?: string },
    text: string,
  ): Promise<void> {
    if (info.lifecycle === 'archived') throw new Error('对话已归档。恢复后即可继续发送消息。');
    this.assertHostNotUninstalling(info.workspace);
    if (this.isBusy(runId)) throw new Error('该运行仍在进行中，请等待完成后再追问');
    const wsKey = this.acquireWorkspaceLock(info.workspace, runId);
    const turn: TurnOwnership = { token: Symbol('followUp'), abort: new AbortController(), wsKey };
    this.activeTurns.set(runId, turn);
    this.activeWorkspaces.set(runId, info.workspace);

    // 继承节点不可直接 resume 父会话：分配新 task_id 并在独立会话中携带原任务摘要接续（评审 #6）
    let targetNodeId = nodeId;
    let promptText = text;
    let resumeSessionId = info.sessionId;
    if (info.inherited) {
      resumeSessionId = undefined;
      const chat = this.chatLookup(runId);
      if (chat) {
        const maxSeq = Object.keys(chat.tasks)
          .map((k) => {
            const m = /^task-(\d+)$/.exec(k);
            return m ? Number(m[1]) : 0;
          })
          .reduce((a, b) => Math.max(a, b), 0);
        targetNodeId = `task-${maxSeq + 1}`;
        const summary = this.policy.taskSummary?.(runId, nodeId);
        promptText = [
          `【本会话从原对话的任务 ${nodeId} 接续。】`,
          summary ?? `原任务：${info.title ?? nodeId}`,
          `### 新的修改要求\n${text}`,
        ].join('\n\n');
        this.emitEvent(runId, {
          type: 'node-started',
          nodeId: targetNodeId,
          title: info.title ?? nodeId,
          nodeType: 'agent',
          agent: info.agent,
          prompt: text,
        });
      } else {
        const summary = this.policy.taskSummary?.(runId, nodeId);
        promptText = [`【本会话从原对话的任务 ${nodeId} 接续。】`, summary, text].filter(Boolean).join('\n\n');
      }
    }

    try {
      this.emitEvent(runId, { type: 'user-message', nodeId: targetNodeId, text });
      this.emitEvent(runId, { type: 'node-state', nodeId: targetNodeId, state: 'running' });
      let producedOutput = false;
      try {
        await this.streamAgent(
          runId,
          targetNodeId,
          info.agent,
          { prompt: promptText, cwd: info.workspace, resumeSessionId },
          turn.abort.signal,
          {},
          () => {
            producedOutput = true;
          },
        );
      } catch (firstErr) {
        if (
          resumeSessionId &&
          !producedOutput &&
          !turn.abort.signal.aborted &&
          isSessionNotFoundError(info.agent, firstErr)
        ) {
          const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
          this.emitEvent(runId, { type: 'session-recovered', nodeId: targetNodeId, agent: info.agent, reason });
          const summary = this.policy.taskSummary?.(runId, targetNodeId);
          const recoveredPrompt = [
            '【原会话无法继续。请根据以下材料接续任务。】',
            summary,
            text,
          ]
            .filter(Boolean)
            .join('\n\n');
          await this.streamAgent(
            runId,
            targetNodeId,
            info.agent,
            { prompt: recoveredPrompt, cwd: info.workspace },
            turn.abort.signal,
          );
        } else {
          throw firstErr;
        }
      }
      this.emitEvent(runId, { type: 'node-state', nodeId: targetNodeId, state: 'done' });
    } catch (err) {
      this.emitEvent(runId, {
        type: 'node-event',
        nodeId: targetNodeId,
        event: { kind: 'error', text: turn.abort.signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err) },
      });
      this.emitEvent(runId, { type: 'node-state', nodeId: targetNodeId, state: 'failed' });
    } finally {
      this.releaseTurn(runId, turn);
    }
  }

  approve(runId: string, nodeId: string, approved: boolean): void {
    this.runs.get(runId)?.approvals.get(nodeId)?.(approved);
  }

  private async execute(wf: Workflow, run: ActiveRun): Promise<void> {
    const ws = this.resolveWs(wf.workspace);
    const before = await ws.snapshot();
    const state = new Map<string, NodeRunState>(wf.nodes.map((n) => [n.id, 'pending']));
    const outputs = new Map<string, string>();
    const preds = new Map<string, string[]>(wf.nodes.map((n) => [n.id, []]));
    for (const e of wf.edges) preds.get(e.target)?.push(e.source);

    const setState = (nodeId: string, s: NodeRunState): void => {
      state.set(nodeId, s);
      this.emitEvent(run.id, { type: 'node-state', nodeId, state: s });
    };

    const running = new Map<string, Promise<void>>();
    let failed = false;

    while (true) {
      if (run.abort.signal.aborted) break;
      // 上游失败/跳过 → 跳过
      for (const n of wf.nodes) {
        if (state.get(n.id) !== 'pending') continue;
        const ps = preds.get(n.id)!;
        if (ps.some((p) => state.get(p) === 'failed' || state.get(p) === 'skipped')) setState(n.id, 'skipped');
      }
      const ready = wf.nodes.filter(
        (n) => state.get(n.id) === 'pending' && preds.get(n.id)!.every((p) => state.get(p) === 'done'),
      );
      for (const node of ready) {
        const prompt =
          node.type === 'agent'
            ? this.renderPrompt(node.data.prompt ?? '', node, preds.get(node.id)!, outputs, wf)
            : undefined;
        this.emitEvent(run.id, {
          type: 'node-started',
          nodeId: node.id,
          title: node.data.title,
          nodeType: node.type,
          agent: node.data.agent,
          prompt,
        });
        setState(node.id, node.type === 'human' ? 'waiting' : 'running');
        const p = this.runNode(wf, node, preds.get(node.id)!, outputs, run, prompt ?? '')
          .then((out) => {
            outputs.set(node.id, out);
            setState(node.id, 'done');
          })
          .catch((err: unknown) => {
            failed = true;
            this.emitEvent(run.id, {
              type: 'node-event',
              nodeId: node.id,
              event: { kind: 'error', text: err instanceof Error ? err.message : String(err) },
            });
            setState(node.id, 'failed');
          })
          .finally(() => running.delete(node.id));
        running.set(node.id, p);
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }

    await Promise.allSettled(running.values());
    try {
      const changes = await diffSnapshotsWs(ws, before, await ws.snapshot());
      if (changes.length) this.emitEvent(run.id, { type: 'artifacts', workspace: wf.workspace, changes });
    } catch {
      // 忽略
    }
    const aborted = run.abort.signal.aborted;
    this.emitEvent(run.id, {
      type: 'run-finished',
      ok: !failed && !aborted,
      error: aborted ? '已取消' : failed ? '有节点失败' : undefined,
    });
  }

  private async runNode(
    wf: Workflow,
    node: WorkflowNode,
    predIds: string[],
    outputs: Map<string, string>,
    run: ActiveRun,
    prompt: string,
  ): Promise<string> {
    if (node.type === 'human') {
      const approved = await new Promise<boolean>((resolve, reject) => {
        if (run.abort.signal.aborted) {
          reject(new Error('已取消'));
          return;
        }
        const onAbort = (): void => {
          run.approvals.delete(node.id);
          reject(new Error('已取消'));
        };
        const settle = (ok: boolean): void => {
          run.abort.signal.removeEventListener('abort', onAbort);
          run.approvals.delete(node.id);
          resolve(ok);
        };
        run.approvals.set(node.id, settle);
        run.abort.signal.addEventListener('abort', onAbort, { once: true });
      });
      if (!approved) throw new Error('用户驳回');
      return predIds.map((p) => outputs.get(p) ?? '').join('\n\n');
    }

    const agentId = node.data.agent;
    if (!agentId) throw new Error(`节点 ${node.data.title} 未选择 Agent`);

    const output = await this.streamAgent(run.id, node.id, agentId, { prompt, cwd: wf.workspace }, run.abort.signal);
    this.store.set(`node:${node.data.title || node.id}`, output, agentId);
    return output;
  }

  /** 模板变量：{{context.<key>}}、{{nodes.<nodeId>}}；未显式引用的上游产出会自动附在末尾 */
  private renderPrompt(
    tpl: string,
    node: WorkflowNode,
    predIds: string[],
    outputs: Map<string, string>,
    wf: Workflow,
  ): string {
    const referenced = new Set<string>();
    let text = tpl
      .replace(/\{\{\s*context\.([\w:.-]+)\s*\}\}/g, (_, k: string) => this.store.get(k)?.value ?? '')
      .replace(/\{\{\s*nodes\.([\w-]+)\s*\}\}/g, (_, id: string) => {
        referenced.add(id);
        return outputs.get(id) ?? '';
      });
    const auto = predIds.filter((p) => !referenced.has(p) && outputs.get(p));
    if (auto.length) {
      text +=
        '\n\n## 上游节点产出\n' +
        auto
          .map((p) => `### ${wf.nodes.find((n) => n.id === p)?.data.title ?? p}\n${outputs.get(p)}`)
          .join('\n\n');
    }
    return `## 当前任务：${node.data.title}\n${text}`;
  }

  private emitEvent(runId: string, body: RunEventBody): void {
    const ev = { ...body, runId, ts: Date.now() } as RunEvent;
    this.emit('event', ev);
  }
}

const ROLES: Role[] = ['frontend', 'backend', 'review'];

const readOnlyScope = (runId: string, nodeId: string): string => `${runId}-ro-${nodeId}`;

/** 自动审批模式下仍需询问的高风险命令 */
const RISKY_COMMAND =
  /(\brm\s+-[a-z]*[rf]|\bsudo\b|\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)|\bchmod\s+-R|\bchown\b|\bmkfs|\bdd\s+if=|(curl|wget)[^|;&]*\|\s*(ba|z)?sh\b|\bnpm\s+publish|\bshutdown\b|\breboot\b|\bkillall\b|\blaunchctl\b|>\s*\/(etc|usr|bin|System)\/)/i;
const RISKY_WINDOWS_COMMAND =
  /\b(?:Remove-Item|Clear-Content|Format-Volume|Clear-Disk|Stop-Computer|Restart-Computer|taskkill|diskpart|icacls\b[^|;&]*\/grant|reg\s+delete)(?:\.exe)?\b|(?:^|[\s;&|])(?:del|erase|rd|rmdir|ri)\s|(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)[^|;&]*\|\s*(?:iex|Invoke-Expression)\b/i;

/** 是否为高风险操作：按目标平台判断危险命令，并用目标平台 pathApi 校验工作区外写入（contract-w3 #5） */
export function isRisky(
  tool: string,
  input: Record<string, unknown>,
  workspace: string,
  platform?: RemotePlatform,
): boolean {
  const parsedWs = parseWorkspaceUri(workspace, platform);
  const targetPlatform: RemotePlatform =
    platform ??
    (parsedWs.isRemote
      ? parsedWs.looksWin32
        ? 'win32'
        : 'linux'
      : ((process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux') as RemotePlatform));

  const command =
    typeof input.command === 'string'
      ? input.command
      : /command|terminal|shell|run/i.test(tool)
        ? String(input.file_path ?? '')
        : '';
  if (command && (RISKY_COMMAND.test(command) || (targetPlatform === 'win32' && RISKY_WINDOWS_COMMAND.test(command))))
    return true;
  const candidatePath =
    typeof input.file_path === 'string' && !command
      ? input.file_path
      : typeof input.notebook_path === 'string'
        ? input.notebook_path
        : '';
  if (candidatePath) {
    const pApi = pathApiFor(targetPlatform);
    const isAbs = pApi.isAbsolute(candidatePath) || (targetPlatform === 'win32' && /^[A-Za-z]:/.test(candidatePath));
    if (isAbs && !isPathInsideRoot(parsedWs.nativePath, candidatePath, targetPlatform)) {
      return true;
    }
  }
  return false;
}

/** 权限请求在界面上的简短描述 */
function describeTool(tool: string, input: Record<string, unknown>): string {
  if (typeof input.command === 'string') return input.command;
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.url === 'string') return input.url;
  const s = JSON.stringify(input);
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

function assertAcyclic(wf: Workflow): void {
  const indeg = new Map(wf.nodes.map((n) => [n.id, 0]));
  for (const e of wf.edges) indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
  const queue = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift()!;
    seen++;
    for (const e of wf.edges.filter((x) => x.source === id)) {
      const d = indeg.get(e.target)! - 1;
      indeg.set(e.target, d);
      if (d === 0) queue.push(e.target);
    }
  }
  if (seen !== wf.nodes.length) throw new Error('工作流存在循环依赖');
}
