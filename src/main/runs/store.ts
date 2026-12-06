import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  AGENT_LABELS,
  type AgentId,
  type Attachment,
  type ContextEntry,
  type QueuedMessage,
  type Role,
  type RoleAssignment,
  type RunDetail,
  type RunEvent,
  type RunLifecycle,
  type RunNodeRecord,
  type RunsGetOptions,
  type RunSummary,
  type TurnCheckpoint,
  type Workflow,
} from '@shared/types';
import { readJsonSafe, writeJsonAtomic } from '../util/fsAtomic';
import { readProjectId } from '../util/project';
import { hostOfWorkspace, isRemoteWorkspaceUri } from '../workspace/uri';

export const DEFAULT_PAGE_LIMIT = 500;
export const MAX_TEXT_EVENT_BYTES = 64 * 1024;
const TRUNCATED_TEXT_TARGET_BYTES = 60 * 1024;
const GZ_CACHE_MAX = 8;

export interface TaskMeta {
  role?: Role;
  readOnly?: boolean;
  /** 从父对话分支继承而来；对其调用 continue_task 时必须新开会话并分配新 task_id */
  inherited?: boolean;
  inheritedFromRunId?: string;
}

export interface ChatInfo {
  workspace: string;
  leadAgent: AgentId;
  leadSessionId?: string;
  /** 按统筹 Agent 分别保存会话 ID（Claude/Codex 切换时不混用） */
  leadSessions: Partial<Record<AgentId, string>>;
  /** 已分派的子任务：nodeId -> 记录（含原生会话 ID，用于 continue_task） */
  tasks: Record<string, RunNodeRecord>;
  /** 各子任务的结构化职责、只读标记与继承状态 */
  taskMeta: Record<string, TaskMeta>;
  /** 本对话已确定的分工基线（不含 fallback 临时重映射） */
  roles?: RoleAssignment;
  /** 排队中尚未发送给统筹的消息 */
  pending: QueuedMessage[];
  /** 本对话已上传的附件清单 */
  attachments: Attachment[];
  /** 上一轮是否因用户取消结束 */
  lastTurnCancelled?: boolean;
  /** 各子任务已返工次数（continue_task 次数） */
  reworkCounts: Record<string, number>;
  /** 对话是否已有历史消息（用于切换统筹时判断是否需要注入交接摘要） */
  hasHistory: boolean;
  /** 每轮开始时的检查点（§2） */
  checkpoints: TurnCheckpoint[];
  /** 最近一轮结束时的工作区快照 ID */
  headManifest?: string;
  /** 当前生命周期状态（§6） */
  lifecycle?: RunLifecycle;
  /** 最后更新时间 */
  updatedAt: number;
  /** 本对话最后一次写入工作区产物事件的时间戳 */
  lastArtifactsTs?: number;
  /** 已完成轮数 */
  turns: number;
  /** 已记录的 lead user-message 数量（用于无检查点旧对话升级时的轮号延续） */
  userMessageCount: number;
  /** 从归档/闲置恢复时保留的原闲置天数（供首轮核对提示使用，首轮消费后清除） */
  staleNoticePendingDays?: number;
  parentRunId?: string;
  branchLabel?: string;
}

export interface RunMeta {
  summary: RunSummary;
  workspace: string;
  workflow: Workflow;
  nodes: Record<string, RunNodeRecord>;
  taskMeta?: Record<string, TaskMeta>;
  roles?: RoleAssignment;
  leadAgent?: AgentId;
  leadSessions?: Partial<Record<AgentId, string>>;
  pending?: QueuedMessage[];
  attachments?: Attachment[];
  lastTurnCancelled?: boolean;
  reworkCounts?: Record<string, number>;
  userMessageCount?: number;
  checkpoints?: TurnCheckpoint[];
  /** 每个检查点轮次对应的统筹源会话 ID（用于 Claude forkSession 边界绑定校验，评审 #5） */
  checkpointSessionIds?: Record<number, string>;
  /** 每个检查点轮次开始时的完整对话层上下文快照（支持删除/重建/压缩后的精确回退，评审 #11） */
  checkpointContexts?: Record<number, ContextEntry[]>;
  headManifest?: string;
  lastArtifactsTs?: number;
  projectId?: string;
  blobSeq?: number;
  /** 事件下标 -> 外置大文本 blob 文件名（供分支按需复制与全文读取，评审 #14） */
  blobRefs?: Record<number, string>;
  compressedContext?: boolean;
  /** 归档恢复后保留的原闲置天数，供首轮提示核对上下文（评审 #7） */
  staleNoticePendingDays?: number;
  /** 本机退出时选择“让远程任务继续运行”的多任务续接状态（按 runKey 独立保存已落盘序号，review-w3 #7/#9） */
  remoteDetached?: {
    hostId: string;
    hostVersion?: string;
    endpoint?: string;
    runs?: Record<string, { runKey: string; nodeId: string; lastSeq: number; agent?: AgentId }>;
    /** 兼容旧单游标格式 */
    runKey?: string;
    nodeId?: string;
    lastSeq?: number;
  };
}

interface LineIndex {
  fileSize: number;
  offsets: number[];
  lengths: number[];
}

interface GzCacheEntry {
  mtimeMs: number;
  raw: Buffer;
  offsets: number[];
  lengths: number[];
}

/** 按 UTF-8 字节上限截断文本（不劈开多字节字符） */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

/** 扫描 Buffer 中可成功解析的完整 JSONL 行字节偏移与长度（确保 totalEvents 与有效事件完全一致，评审 #13） */
function indexBufferLines(buf: Buffer, baseOffset = 0): { offsets: number[]; lengths: number[]; lastGoodEnd: number } {
  const offsets: number[] = [];
  const lengths: number[] = [];
  let lineStart = 0;
  let lastGoodEnd = baseOffset;
  const checkAndPush = (start: number, end: number): void => {
    const len = end - start;
    if (len <= 0) return;
    const text = buf.toString('utf8', start, end).trim();
    if (!text) return;
    try {
      JSON.parse(text);
      offsets.push(baseOffset + start);
      lengths.push(len);
      lastGoodEnd = baseOffset + Math.min(buf.length, end + 1);
    } catch {
      // 忽略损坏行，不计入有效分页索引
    }
  };

  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      checkAndPush(lineStart, i);
      lineStart = i + 1;
    }
  }
  if (lineStart < buf.length) {
    checkAndPush(lineStart, buf.length);
  }
  return { offsets, lengths, lastGoodEnd };
}

/** 恢复/隔离崩溃导致的不完整尾部：缺失换行符或半条损坏 JSON 在追加前先修正，防止下次 append 拼接污染（评审 #13） */
export function repairJsonlTail(file: string): void {
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  if (size === 0) return;

  const tailWindow = Math.min(size, 256 * 1024);
  const fd = openSync(file, 'r');
  let tailBuf: Buffer;
  try {
    tailBuf = Buffer.allocUnsafe(tailWindow);
    let readTotal = 0;
    while (readTotal < tailWindow) {
      const n = readSync(fd, tailBuf, readTotal, tailWindow - readTotal, size - tailWindow + readTotal);
      if (n === 0) break;
      readTotal += n;
    }
    tailBuf = tailBuf.subarray(0, readTotal);
  } finally {
    closeSync(fd);
  }

  if (tailBuf.length === 0 || tailBuf[tailBuf.length - 1] === 0x0a) return;

  // 找到最后一个换行符，检验其后残留的半行内容
  let lastNl = -1;
  for (let i = tailBuf.length - 1; i >= 0; i--) {
    if (tailBuf[i] === 0x0a) {
      lastNl = i;
      break;
    }
  }
  const trailing = tailBuf.subarray(lastNl + 1).toString('utf8');
  try {
    JSON.parse(trailing);
    // 尾部是合法 JSON 但缺换行符：补一个换行符即可
    appendFileSync(file, '\n');
  } catch {
    // 尾部是崩溃截断的半条记录：隔离保存到 .corrupt-tail 后截断到最后完整行末尾
    const truncateTo = size - tailBuf.length + (lastNl + 1);
    try {
      appendFileSync(`${file}.corrupt-tail`, trailing + '\n');
    } catch {
      // 忽略备份失败
    }
    truncateSync(file, truncateTo);
  }
}

function normalizePathForCompare(p: string): string {
  if (isRemoteWorkspaceUri(p)) return p;
  let canonical: string;
  try {
    canonical = realpathSync(p);
  } catch {
    canonical = resolve(p);
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? canonical.toLowerCase() : canonical;
}

/**
 * 运行历史：平台自己的统一记录，不依赖三家原生记录的保留策略。
 *   runs/<runId>/run.json          摘要、工作流快照、节点映射、排队消息、检查点、headManifest
 *   runs/<runId>/events.jsonl(.gz) 完整事件流（维护行偏移索引分页读取，归档时 gzip 透明解压）
 *   runs/<runId>/blobs/<n>.txt     超 64KB 文本事件的完整全文外置存储
 */
export class RunStore extends EventEmitter {
  private metas = new Map<string, RunMeta>();
  private lineIndexes = new Map<string, LineIndex>();
  private gzCache = new Map<string, GzCacheEntry>();

  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
    for (const id of readdirSync(dir)) {
      this.loadRunOnStartup(id);
    }
  }

  private loadRunOnStartup(id: string): void {
    const file = join(this.dir, id, 'run.json');
    if (!existsSync(file) && !existsSync(`${file}.bak`)) return;
    const meta = readJsonSafe<RunMeta>(file);
    if (!meta?.summary) return;

    let dirty = false;
    meta.summary.kind ??= 'workflow'; // 兼容旧记录
    meta.summary.workspace ??= meta.workspace;
    if (!meta.projectId && meta.workspace && !isRemoteWorkspaceUri(meta.workspace) && existsSync(meta.workspace)) {
      const pid = readProjectId(meta.workspace);
      if (pid) {
        meta.projectId = pid;
        dirty = true;
      }
    }
    if (!meta.summary.host && isRemoteWorkspaceUri(meta.workspace)) {
      meta.summary.host = hostOfWorkspace(meta.workspace);
      dirty = true;
    }

    // 仅对旧格式（尚未建立 leadSessions）做一次性迁移，避免新负责人切换后误认旧 sessionId
    if (meta.leadSessions === undefined) {
      meta.leadSessions = {};
      if (meta.nodes.lead?.sessionId) {
        const oldAgent = meta.leadAgent ?? meta.nodes.lead.agent ?? 'claude';
        meta.leadSessions[oldAgent] = meta.nodes.lead.sessionId;
      }
      dirty = true;
    }

    // 上次 App 退出时仍在运行的任务：
    // 若用户选择了“让远程任务继续运行”（remoteDetached），保留 running 状态等待启动后自动重连补拉事件
    const keepDetachedRemote =
      meta.summary.status === 'running' && !!meta.remoteDetached && isRemoteWorkspaceUri(meta.workspace);
    if (meta.summary.status === 'running' && !keepDetachedRemote) {
      meta.summary.status = 'interrupted';
      meta.remoteDetached = undefined;
      dirty = true;
    }

    // 解决归档/解压中断可能残留的双文件（events.jsonl 与 events.jsonl.gz 并存，评审 #9）
    this.reconcileDualEventFiles(id, meta);

    // 恢复崩溃导致的不完整 JSONL 尾部（评审 #13）
    const plainEvFile = this.eventsPath(id);
    if (existsSync(plainEvFile)) {
      try {
        repairJsonlTail(plainEvFile);
      } catch {
        // 忽略尾修复失败
      }
    }

    // 重启时把残留 pending 队列显式退回输入框并清空（写 queue-restored 事件）
    if (meta.pending?.length && meta.summary.lifecycle !== 'archived') {
      const ts = Date.now();
      const ev: RunEvent = {
        type: 'queue-restored',
        items: meta.pending,
        reason: 'App 重启，排队内容已退回输入框',
        runId: id,
        ts,
      };
      const evFile = join(this.dir, id, 'events.jsonl');
      mkdirSync(join(this.dir, id), { recursive: true });
      appendFileSync(evFile, JSON.stringify(ev) + '\n');
      meta.pending = [];
      meta.summary.queued = undefined;
      dirty = true;
    } else if (meta.summary.queued !== undefined) {
      meta.summary.queued = undefined;
      dirty = true;
    }

    if (dirty) this.writeMeta(meta);

    // 中断时仍在运行/待确认的节点以及未决权限请求：补写终态事件（归档记录与已分离待续接的远程记录除外）
    if (meta.summary.lifecycle !== 'archived' && !keepDetachedRemote) {
      this.closeDangling(id);
    }
    this.metas.set(id, meta);
  }

  /** 处理归档/解压中断残留的双文件状态，保证同一运行只有一个权威事件流（评审 #9） */
  private reconcileDualEventFiles(id: string, meta: RunMeta): void {
    const plain = this.eventsPath(id);
    const gz = this.eventsGzPath(id);
    if (!existsSync(plain) || !existsSync(gz)) return;

    let gzValid = false;
    try {
      gunzipSync(readFileSync(gz));
      gzValid = true;
    } catch {
      gzValid = false;
    }

    if (meta.summary.lifecycle === 'archived') {
      if (gzValid) {
        rmSync(plain, { force: true });
      } else {
        rmSync(gz, { force: true });
      }
    } else {
      // 活跃/闲置状态：优先保留非空明文，删除残留的旧 .gz
      if (statSync(plain).size > 0 || !gzValid) {
        rmSync(gz, { force: true });
      } else {
        rmSync(plain, { force: true });
      }
    }
  }

  private closeDangling(id: string): void {
    const file = join(this.dir, id, 'events.jsonl');
    if (!existsSync(file)) return;
    const last = new Map<string, string>();
    const pendingPermissions = new Set<string>();
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as RunEvent;
        if (ev.type === 'node-state') last.set(ev.nodeId, ev.state);
        else if (ev.type === 'permission-request') pendingPermissions.add(ev.requestId);
        else if (ev.type === 'permission-result') pendingPermissions.delete(ev.requestId);
      } catch {
        // 跳过损坏的行
      }
    }
    const ts = Date.now();
    const fix: string[] = [];
    for (const [nodeId, st] of last) {
      if (st === 'running' || st === 'waiting') {
        fix.push(JSON.stringify({ type: 'node-state', nodeId, state: 'interrupted', runId: id, ts }) + '\n');
      }
    }
    for (const requestId of pendingPermissions) {
      fix.push(
        JSON.stringify({ type: 'permission-result', requestId, allow: false, expired: true, runId: id, ts }) + '\n',
      );
    }
    if (fix.length) appendFileSync(file, fix.join(''));
  }

  runDir(id: string): string {
    return join(this.dir, id);
  }

  eventsPath(id: string): string {
    return join(this.dir, id, 'events.jsonl');
  }

  eventsGzPath(id: string): string {
    return join(this.dir, id, 'events.jsonl.gz');
  }

  invalidateEventCache(id: string): void {
    this.lineIndexes.delete(id);
    this.gzCache.delete(id);
  }

  /** 为未压缩的 events.jsonl 维护增量有效行偏移索引（仅扫描新增字节，明文/gzip 分页语义一致，评审 #13） */
  private ensurePlainIndex(id: string, file: string): LineIndex {
    const size = statSync(file).size;
    const cached = this.lineIndexes.get(id);
    if (cached && cached.fileSize === size) return cached;

    if (cached && size > cached.fileSize) {
      const deltaLen = size - cached.fileSize;
      const fd = openSync(file, 'r');
      try {
        const buf = Buffer.allocUnsafe(deltaLen);
        let readTotal = 0;
        while (readTotal < deltaLen) {
          const n = readSync(fd, buf, readTotal, deltaLen - readTotal, cached.fileSize + readTotal);
          if (n === 0) break;
          readTotal += n;
        }
        const { offsets, lengths } = indexBufferLines(buf.subarray(0, readTotal), cached.fileSize);
        for (let i = 0; i < offsets.length; i++) {
          cached.offsets.push(offsets[i]);
          cached.lengths.push(lengths[i]);
        }
        cached.fileSize = cached.fileSize + readTotal;
        return cached;
      } finally {
        closeSync(fd);
      }
    }

    // 首次建索引或文件被重写：校验每行有效 JSON 并记录偏移
    const raw = readFileSync(file);
    const { offsets, lengths } = indexBufferLines(raw, 0);
    const index: LineIndex = { fileSize: raw.length, offsets, lengths };
    this.lineIndexes.set(id, index);
    return index;
  }

  /** 为归档压缩的 events.jsonl.gz 透明解压并维护有界 LRU 行索引缓存（损坏时安全降级不抛未捕获异常，评审 #13） */
  private ensureGzEntry(id: string, gzFile: string): GzCacheEntry {
    const mtimeMs = statSync(gzFile).mtimeMs;
    const cached = this.gzCache.get(id);
    if (cached && cached.mtimeMs === mtimeMs) {
      // LRU refresh
      this.gzCache.delete(id);
      this.gzCache.set(id, cached);
      return cached;
    }
    let raw: Buffer;
    try {
      raw = gunzipSync(readFileSync(gzFile));
    } catch {
      raw = Buffer.alloc(0);
    }
    const { offsets, lengths } = indexBufferLines(raw, 0);
    const entry: GzCacheEntry = { mtimeMs, raw, offsets, lengths };
    this.gzCache.set(id, entry);
    if (this.gzCache.size > GZ_CACHE_MAX) {
      const oldestKey = this.gzCache.keys().next().value;
      if (oldestKey !== undefined) this.gzCache.delete(oldestKey);
    }
    return entry;
  }

  /** 获取某个 run 当前已落盘的事件总数（O(1) 命中行索引） */
  eventCount(id: string): number {
    const plain = this.eventsPath(id);
    if (existsSync(plain)) return this.ensurePlainIndex(id, plain).offsets.length;
    const gz = this.eventsGzPath(id);
    if (existsSync(gz)) return this.ensureGzEntry(id, gz).offsets.length;
    return 0;
  }

  /** 按 [start, end) 范围读取并解析事件（支持未压缩与 .gz 透明读取，不解析范围外的行） */
  readEventRange(id: string, start: number, end: number): { events: RunEvent[]; totalEvents: number; startIndex: number } {
    const plain = this.eventsPath(id);
    if (existsSync(plain)) {
      const idx = this.ensurePlainIndex(id, plain);
      const total = idx.offsets.length;
      const safeEnd = Math.max(0, Math.min(end, total));
      const safeStart = Math.max(0, Math.min(start, safeEnd));
      if (safeStart >= safeEnd) {
        return { events: [], totalEvents: total, startIndex: safeStart };
      }
      const byteStart = idx.offsets[safeStart];
      const byteEnd = idx.offsets[safeEnd - 1] + idx.lengths[safeEnd - 1];
      const sliceLen = byteEnd - byteStart;
      const buf = Buffer.allocUnsafe(sliceLen);
      const fd = openSync(plain, 'r');
      try {
        let readTotal = 0;
        while (readTotal < sliceLen) {
          const n = readSync(fd, buf, readTotal, sliceLen - readTotal, byteStart + readTotal);
          if (n === 0) break;
          readTotal += n;
        }
      } finally {
        closeSync(fd);
      }
      const events: RunEvent[] = [];
      for (let i = safeStart; i < safeEnd; i++) {
        const relStart = idx.offsets[i] - byteStart;
        const line = buf.toString('utf8', relStart, relStart + idx.lengths[i]);
        try {
          events.push(JSON.parse(line) as RunEvent);
        } catch {
          // 跳过损坏的行
        }
      }
      return { events, totalEvents: total, startIndex: safeStart };
    }

    const gz = this.eventsGzPath(id);
    if (existsSync(gz)) {
      const entry = this.ensureGzEntry(id, gz);
      const total = entry.offsets.length;
      const safeEnd = Math.max(0, Math.min(end, total));
      const safeStart = Math.max(0, Math.min(start, safeEnd));
      const events: RunEvent[] = [];
      for (let i = safeStart; i < safeEnd; i++) {
        const line = entry.raw.toString('utf8', entry.offsets[i], entry.offsets[i] + entry.lengths[i]);
        try {
          events.push(JSON.parse(line) as RunEvent);
        } catch {
          // 跳过损坏的行
        }
      }
      return { events, totalEvents: total, startIndex: safeStart };
    }

    return { events: [], totalEvents: 0, startIndex: 0 };
  }

  /** 读取某个 run 的全部事件（用于 fork / 摘要提取等内部场景） */
  readAllEvents(id: string): RunEvent[] {
    const total = this.eventCount(id);
    if (total === 0) return [];
    return this.readEventRange(id, 0, total).events;
  }

  list(): RunSummary[] {
    return [...this.metas.values()].map((m) => m.summary).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 所有内部元数据快照（供生命周期扫描使用） */
  allMetas(): RunMeta[] {
    return [...this.metas.values()];
  }

  getMeta(id: string): RunMeta | undefined {
    return this.metas.get(id);
  }

  /** 分页读取运行详情：默认返回最后 500 条事件；opts.before 加载更早的事件 */
  get(id: string, opts?: RunsGetOptions): RunDetail | null {
    const meta = this.metas.get(id);
    if (!meta) return null;
    const total = this.eventCount(id);
    const limit = Math.max(1, Math.floor(opts?.limit ?? DEFAULT_PAGE_LIMIT));
    const endIndex = opts?.before !== undefined ? Math.max(0, Math.min(Math.floor(opts.before), total)) : total;
    const startIndex = Math.max(0, endIndex - limit);
    const { events } = this.readEventRange(id, startIndex, endIndex);
    return {
      summary: meta.summary,
      nodes: meta.nodes,
      events,
      startIndex,
      totalEvents: total,
    };
  }

  /** 返回某次运行的工作区路径（用于删除时清理附件等） */
  workspaceOf(id: string): string | undefined {
    return this.metas.get(id)?.workspace;
  }

  /** 记录成员任务的结构化职责、只读标记或继承状态 */
  setTaskMeta(runId: string, taskId: string, taskMeta: TaskMeta): void {
    const meta = this.metas.get(runId);
    if (!meta) return;
    meta.taskMeta ??= {};
    meta.taskMeta[taskId] = { ...meta.taskMeta[taskId], ...taskMeta };
    this.writeMeta(meta);
  }

  /** 更新最近一轮结束时的工作区文件快照 manifest ID */
  setHeadManifest(runId: string, manifestId: string): void {
    const meta = this.metas.get(runId);
    if (!meta) return;
    meta.headManifest = manifestId;
    this.writeMeta(meta);
  }

  /** 更新某个运行的生命周期状态并落盘 */
  setLifecycle(
    runId: string,
    lifecycle: RunLifecycle,
    opts?: { touchUpdatedAt?: boolean; compressedContext?: boolean; staleNoticePendingDays?: number | null },
  ): boolean {
    const meta = this.metas.get(runId);
    if (!meta) return false;
    let changed = meta.summary.lifecycle !== lifecycle;
    meta.summary.lifecycle = lifecycle;
    if (opts?.touchUpdatedAt) {
      meta.summary.updatedAt = Date.now();
      changed = true;
    }
    if (opts?.compressedContext !== undefined && meta.compressedContext !== opts.compressedContext) {
      meta.compressedContext = opts.compressedContext;
      changed = true;
    }
    if (opts?.staleNoticePendingDays !== undefined) {
      meta.staleNoticePendingDays = opts.staleNoticePendingDays ?? undefined;
      changed = true;
    }
    if (changed) {
      this.writeMeta(meta);
      this.changed();
    }
    return changed;
  }

  /** 绑定检查点轮次的源会话 ID 与完整上下文快照（评审 #5 / #11） */
  setCheckpointMeta(
    runId: string,
    turn: number,
    data: { leadSessionId?: string; contextSnapshot?: ContextEntry[] },
  ): void {
    const meta = this.metas.get(runId);
    if (!meta) return;
    let dirty = false;
    if (data.leadSessionId) {
      meta.checkpointSessionIds ??= {};
      meta.checkpointSessionIds[turn] = data.leadSessionId;
      dirty = true;
    }
    if (data.contextSnapshot) {
      meta.checkpointContexts ??= {};
      meta.checkpointContexts[turn] = data.contextSnapshot.map((e) => ({
        ...e,
        ...(e.history ? { history: e.history.map((h) => ({ ...h })) } : {}),
      }));
      dirty = true;
    }
    if (dirty) this.writeMeta(meta);
  }

  /** 消费归档恢复后的一次性闲置上下文核对提示标记 */
  clearStaleNotice(runId: string): void {
    const meta = this.metas.get(runId);
    if (!meta || meta.staleNoticePendingDays === undefined) return;
    meta.staleNoticePendingDays = undefined;
    this.writeMeta(meta);
  }

  /** 记录或更新单个远程任务的已落盘续接游标（支持 lead 与并行成员任务独立保存，review-w3 #7） */
  upsertRemoteCursor(
    runId: string,
    cursor: {
      hostId: string;
      hostVersion?: string;
      endpoint?: string;
      runKey: string;
      nodeId: string;
      lastSeq: number;
      agent?: AgentId;
    },
  ): void {
    const meta = this.metas.get(runId);
    if (!meta) return;
    const prev = meta.remoteDetached;
    const runsMap: Record<string, { runKey: string; nodeId: string; lastSeq: number; agent?: AgentId }> = {
      ...(prev?.runs ?? {}),
    };
    const existing = runsMap[cursor.runKey];
    runsMap[cursor.runKey] = {
      runKey: cursor.runKey,
      nodeId: cursor.nodeId,
      lastSeq: Math.max(existing?.lastSeq ?? 0, cursor.lastSeq),
      ...(cursor.agent ? { agent: cursor.agent } : existing?.agent ? { agent: existing.agent } : {}),
    };
    meta.remoteDetached = {
      hostId: cursor.hostId,
      ...(cursor.hostVersion ?? prev?.hostVersion ? { hostVersion: cursor.hostVersion ?? prev?.hostVersion } : {}),
      ...(cursor.endpoint ?? prev?.endpoint ? { endpoint: cursor.endpoint ?? prev?.endpoint } : {}),
      runs: runsMap,
    };
    this.writeMeta(meta);
  }

  /** 移除已完成的单个远程任务游标 */
  removeRemoteCursor(runId: string, runKey: string): void {
    const meta = this.metas.get(runId);
    if (!meta?.remoteDetached?.runs) return;
    if (!(runKey in meta.remoteDetached.runs)) return;
    delete meta.remoteDetached.runs[runKey];
    if (Object.keys(meta.remoteDetached.runs).length === 0) {
      meta.remoteDetached = undefined;
    }
    this.writeMeta(meta);
  }

  /** 清除该对话的全部远程续接游标 */
  setRemoteDetached(
    runId: string,
    detached: RunMeta['remoteDetached'],
  ): void {
    const meta = this.metas.get(runId);
    if (!meta) return;
    meta.remoteDetached = detached;
    this.writeMeta(meta);
  }

  /** 返回上次退出时保留继续运行、待启动后自动重连补拉事件的远程运行记录（包含全部并行任务游标） */
  detachedRemoteRuns(): Array<{
    runId: string;
    workspace: string;
    hostId: string;
    hostVersion?: string;
    endpoint?: string;
    cursors: Array<{ runKey: string; nodeId: string; lastSeq: number; agent?: AgentId }>;
  }> {
    const out: Array<{
      runId: string;
      workspace: string;
      hostId: string;
      hostVersion?: string;
      endpoint?: string;
      cursors: Array<{ runKey: string; nodeId: string; lastSeq: number; agent?: AgentId }>;
    }> = [];
    for (const meta of this.metas.values()) {
      const rd = meta.remoteDetached;
      if (meta.summary.status !== 'running' || !rd) continue;
      let cursors: Array<{ runKey: string; nodeId: string; lastSeq: number; agent?: AgentId }> = [];
      if (rd.runs && Object.keys(rd.runs).length > 0) {
        cursors = Object.values(rd.runs);
      } else if (rd.runKey && rd.nodeId) {
        cursors = [{ runKey: rd.runKey, nodeId: rd.nodeId, lastSeq: rd.lastSeq ?? 0 }];
      }
      if (!cursors.length) continue;
      out.push({
        runId: meta.summary.id,
        workspace: meta.workspace,
        hostId: rd.hostId,
        ...(rd.hostVersion ? { hostVersion: rd.hostVersion } : {}),
        ...(rd.endpoint ? { endpoint: rd.endpoint } : {}),
        cursors,
      });
    }
    return out;
  }

  /** 将无法恢复的远程 running 记录标记为 interrupted 并补齐未决节点/权限终态 */
  markInterrupted(runId: string): void {
    const meta = this.metas.get(runId);
    if (!meta) return;
    meta.summary.status = 'interrupted';
    meta.remoteDetached = undefined;
    if (meta.summary.lifecycle !== 'archived') {
      this.closeDangling(runId);
    }
    this.writeMeta(meta);
    this.changed();
  }

  /** 收集当前所有运行记录引用的检查点 manifest ID（供检查点垃圾回收，评审 #15） */
  referencedManifestIds(): Set<string> {
    const ids = new Set<string>();
    for (const meta of this.metas.values()) {
      if (meta.headManifest) ids.add(meta.headManifest);
      for (const cp of meta.checkpoints ?? []) {
        if (cp.files.manifestId) ids.add(cp.files.manifestId);
      }
    }
    return ids;
  }

  /** 按事件下标读取外置保存的完整大文本内容（评审 #14） */
  readEventBlob(runId: string, eventIndex: number): string | null {
    const meta = this.metas.get(runId);
    const blobName = meta?.blobRefs?.[eventIndex];
    if (!blobName || !/^[\w.-]+$/.test(blobName)) return null;
    const file = join(this.dir, runId, 'blobs', blobName);
    if (!existsSync(file)) return null;
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  /** 根据事件流生成切换统筹或会话失效恢复时的对话交接摘要 */
  handoffSummary(runId: string): string | undefined {
    const meta = this.metas.get(runId);
    if (!meta) return undefined;
    const events = this.readAllEvents(runId);

    const userMsgs: string[] = [];
    const leadReplies: string[] = [];
    const taskLines: string[] = [];

    for (const ev of events) {
      if (ev.type === 'user-message' && ev.nodeId === 'lead') {
        const clean = ev.text.trim().replace(/\s+/g, ' ');
        if (clean) userMsgs.push(clean.length > 200 ? clean.slice(0, 200) + '…' : clean);
      } else if (ev.type === 'node-event' && ev.nodeId === 'lead' && ev.event.kind === 'done' && ev.event.output.trim()) {
        const clean = ev.event.output.trim().replace(/\s+/g, ' ');
        leadReplies.push(clean.length > 300 ? clean.slice(0, 300) + '…' : clean);
      }
    }

    for (const [id, node] of Object.entries(meta.nodes)) {
      if (!id.startsWith('task-')) continue;
      taskLines.push(`- ${id}（${node.agent ? AGENT_LABELS[node.agent] : '未知'} · ${node.title}）：${node.state ?? 'unknown'}`);
    }

    if (!userMsgs.length && !taskLines.length) return undefined;

    const parts: string[] = [
      '【本会话从以下对话摘要接续。开始前，请用 context_list 和 context_read 核对共享上下文。】',
    ];
    if (userMsgs.length) {
      parts.push('### 此前用户需求（最近 5 条）');
      for (const m of userMsgs.slice(-5)) parts.push(`- ${m}`);
    }
    if (leadReplies.length) {
      parts.push('### 上一任统筹最近汇报');
      parts.push(leadReplies[leadReplies.length - 1]);
    }
    if (taskLines.length) {
      parts.push('### 已有成员任务状态');
      parts.push(...taskLines);
    }
    return parts.join('\n');
  }

  /** 根据事件流提取某个成员任务的原始任务说明与产出摘要（供继承任务续接或会话失效恢复使用） */
  taskSummary(runId: string, taskId: string): string | undefined {
    const meta = this.metas.get(runId);
    const node = meta?.nodes[taskId];
    if (!meta || !node) return undefined;
    const events = this.readAllEvents(runId);

    const prompts: string[] = [];
    let lastOutput = '';
    const texts: string[] = [];
    for (const ev of events) {
      if (ev.type === 'node-started' && ev.nodeId === taskId && ev.prompt?.trim()) {
        prompts.push(ev.prompt.trim());
      } else if (ev.type === 'node-event' && ev.nodeId === taskId) {
        if (ev.event.kind === 'done' && ev.event.output.trim()) {
          lastOutput = ev.event.output.trim();
        } else if (ev.event.kind === 'text' && ev.event.text.trim()) {
          texts.push(ev.event.text.trim());
        }
      }
    }

    const parts: string[] = [`原任务 ${taskId}（${node.title}，负责成员：${node.agent ? AGENT_LABELS[node.agent] : '未知'}）`];
    if (prompts.length) {
      const firstPrompt = prompts[0].length > 1500 ? prompts[0].slice(0, 1500) + '…' : prompts[0];
      parts.push(`### 原任务说明\n${firstPrompt}`);
    }
    const output = lastOutput || texts.slice(-2).join('\n');
    if (output) {
      const clipped = output.length > 2000 ? output.slice(0, 1200) + '\n…\n' + output.slice(-800) : output;
      parts.push(`### 原任务产出摘要\n${clipped}`);
    }
    return parts.join('\n\n');
  }

  /** 追问时需要：节点用的是哪个 Agent、原生会话 ID、工作目录、继承状态与生命周期（评审 #6 / #9） */
  nodeSession(runId: string, nodeId: string): {
    agent: AgentId;
    sessionId?: string;
    workspace: string;
    inherited?: boolean;
    lifecycle?: RunLifecycle;
    title: string;
  } | null {
    const meta = this.metas.get(runId);
    const node = meta?.nodes[nodeId];
    if (!meta || !node?.agent) return null;
    const inherited = !!meta.taskMeta?.[nodeId]?.inherited;
    return {
      agent: node.agent,
      // 继承节点绝不暴露父会话 ID，强制新开会话隔离（评审 #6）
      sessionId: inherited ? undefined : node.sessionId,
      workspace: meta.workspace,
      inherited,
      lifecycle: meta.summary.lifecycle,
      title: node.title,
    };
  }

  /** 对话任务的状态：工作区、统筹会话、已分派子任务、排队消息、检查点与生命周期 */
  chatInfo(runId: string): ChatInfo | null {
    const meta = this.metas.get(runId);
    if (!meta || meta.summary.kind !== 'chat') return null;
    const tasks: Record<string, RunNodeRecord> = {};
    for (const [id, n] of Object.entries(meta.nodes)) if (id !== 'lead') tasks[id] = n;
    const leadAgent: AgentId = meta.leadAgent ?? meta.nodes.lead?.agent ?? 'claude';
    const leadSessions: Partial<Record<AgentId, string>> = { ...(meta.leadSessions ?? {}) };
    const hasHistory =
      (meta.userMessageCount ?? 0) > 0 || Object.keys(tasks).length > 0 || Object.keys(leadSessions).length > 0;
    return {
      workspace: meta.workspace,
      leadAgent,
      leadSessionId: leadSessions[leadAgent],
      leadSessions,
      tasks,
      taskMeta: { ...(meta.taskMeta ?? {}) },
      roles: meta.roles,
      pending: [...(meta.pending ?? [])],
      attachments: [...(meta.attachments ?? [])],
      lastTurnCancelled: meta.lastTurnCancelled,
      reworkCounts: { ...(meta.reworkCounts ?? {}) },
      hasHistory,
      checkpoints: [...(meta.checkpoints ?? [])],
      headManifest: meta.headManifest,
      lifecycle: meta.summary.lifecycle,
      updatedAt: meta.summary.updatedAt,
      lastArtifactsTs: meta.lastArtifactsTs,
      turns: meta.summary.turns ?? meta.checkpoints?.length ?? meta.userMessageCount ?? 0,
      userMessageCount: meta.userMessageCount ?? 0,
      staleNoticePendingDays: meta.staleNoticePendingDays,
      parentRunId: meta.summary.parentRunId,
      branchLabel: meta.summary.branchLabel,
    };
  }

  /** 计算某对话新分支的默认名称（"分支 2", "分支 3", ...） */
  nextBranchLabel(parentRunId: string): string {
    let siblings = 0;
    for (const meta of this.metas.values()) {
      if (meta.summary.parentRunId === parentRunId) siblings++;
    }
    return `分支 ${siblings + 2}`;
  }

  /** 返回某对话的所有后代分支 ID（BFS 顺序，不含自身） */
  descendantIds(runId: string): string[] {
    const result: string[] = [];
    const queue = [runId];
    const visited = new Set<string>([runId]);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const [id, meta] of this.metas) {
        if (meta.summary.parentRunId === cur && !visited.has(id)) {
          visited.add(id);
          result.push(id);
          queue.push(id);
        }
      }
    }
    return result;
  }

  /** 删除父对话但不删除分支时，将直接子分支的 parentRunId 置空并返回被解绑的子分支 ID 列表（供回收站恢复重连，评审 #8） */
  orphanChildren(parentRunId: string): string[] {
    const detached: string[] = [];
    for (const meta of this.metas.values()) {
      if (meta.summary.parentRunId === parentRunId) {
        meta.summary.parentRunId = undefined;
        this.writeMeta(meta);
        detached.push(meta.summary.id);
      }
    }
    if (detached.length > 0) this.changed();
    return detached;
  }

  /** 恢复父对话时，仅重连仍保持独立（parentRunId 为空）的原直接子分支（评审 #8） */
  reconnectChildren(parentRunId: string, childIds: string[]): void {
    if (!childIds.length || !this.metas.has(parentRunId)) return;
    let changed = false;
    for (const cid of childIds) {
      const child = this.metas.get(cid);
      if (child && !child.summary.parentRunId) {
        child.summary.parentRunId = parentRunId;
        this.writeMeta(child);
        changed = true;
      }
    }
    if (changed) this.changed();
  }

  /** 创建分支运行记录：仅复制分支点之前引用的外置 blobs 并继承 blobSeq 高水位，防止覆盖（评审 #14） */
  createForkedRun(params: {
    newRunId: string;
    parentRunId: string;
    meta: RunMeta;
    events: RunEvent[];
    copiedEventCount?: number;
  }): void {
    const { newRunId, parentRunId, meta, events, copiedEventCount } = params;
    const newDir = join(this.dir, newRunId);
    mkdirSync(newDir, { recursive: true });

    const parentMeta = this.metas.get(parentRunId);
    const parentBlobsDir = join(this.dir, parentRunId, 'blobs');
    const limitIdx = copiedEventCount ?? events.length;
    const newBlobRefs: Record<number, string> = {};
    let maxSeq = parentMeta?.blobSeq ?? 0;

    if (parentMeta?.blobRefs && existsSync(parentBlobsDir)) {
      const targetBlobsDir = join(newDir, 'blobs');
      for (const [idxStr, fileName] of Object.entries(parentMeta.blobRefs)) {
        const idx = Number(idxStr);
        if (!Number.isInteger(idx) || idx < 0 || idx >= limitIdx) continue;
        if (!/^[\w.-]+$/.test(fileName)) continue;
        const src = join(parentBlobsDir, fileName);
        if (!existsSync(src)) continue;
        try {
          mkdirSync(targetBlobsDir, { recursive: true });
          copyFileSync(src, join(targetBlobsDir, fileName));
          newBlobRefs[idx] = fileName;
          const m = /^(\d+)\.txt$/.exec(fileName);
          if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
        } catch {
          // 忽略单个 blob 复制失败
        }
      }
    }
    if (Object.keys(newBlobRefs).length > 0) {
      meta.blobRefs = newBlobRefs;
    }
    if (maxSeq > 0) {
      meta.blobSeq = maxSeq;
    }

    const evFile = join(newDir, 'events.jsonl');
    const content = events.map((ev) => JSON.stringify(ev) + '\n').join('');
    writeFileSync(evFile, content, 'utf8');
    this.invalidateEventCache(newRunId);

    this.metas.set(newRunId, meta);
    this.writeMeta(meta);
    this.changed();
  }

  /**
   * 按工作区路径或 .triumvir/project.json 的项目 UUID 重新定位关联运行记录（评审 #16）：
   * - 若原工作区的记录已绑定 projectId，必须要求新文件夹提供相同的 projectId（缺失或不匹配一律拒绝）；
   * - 仅当旧记录无 projectId 时才允许按路径回退迁移。
   */
  relocateRuns(oldWorkspace: string, newWorkspace: string, newProjectId?: string): number {
    const oldNorm = normalizePathForCompare(oldWorkspace);
    const oldPathMetas = [...this.metas.values()].filter((m) => normalizePathForCompare(m.workspace) === oldNorm);
    const expectedIds = new Set(oldPathMetas.map((m) => m.projectId).filter((x): x is string => !!x));

    if (expectedIds.size > 0) {
      if (!newProjectId || !expectedIds.has(newProjectId)) {
        throw new Error('所选文件夹的项目 ID 与原记录不匹配，请选择项目现在所在的文件夹');
      }
    }

    let count = 0;
    for (const meta of this.metas.values()) {
      const matchById = !!newProjectId && meta.projectId === newProjectId;
      const matchByLegacyPath = !meta.projectId && normalizePathForCompare(meta.workspace) === oldNorm;
      if (!matchById && !matchByLegacyPath) continue;

      meta.workspace = newWorkspace;
      meta.summary.workspace = newWorkspace;
      if (meta.workflow) meta.workflow = { ...meta.workflow, workspace: newWorkspace };
      if (newProjectId) meta.projectId = newProjectId;
      if (meta.summary.lifecycle === 'missing') {
        meta.summary.lifecycle = existsSync(this.eventsGzPath(meta.summary.id)) ? 'archived' : 'active';
      }
      this.writeMeta(meta);
      count++;
    }
    if (count > 0) this.changed();
    return count;
  }

  rename(id: string, title: string): void {
    const meta = this.metas.get(id);
    if (!meta) return;
    meta.summary.title = title.trim() || meta.summary.title;
    this.writeMeta(meta);
    this.changed();
  }

  /** 仅从内存卸载（供回收站移走目录后调用） */
  unload(id: string): boolean {
    const existed = this.metas.delete(id);
    this.invalidateEventCache(id);
    if (existed) this.changed();
    return existed;
  }

  /** 从磁盘重新加载单个已恢复的运行目录（供回收站恢复后调用） */
  reloadOne(id: string): RunSummary | null {
    const file = join(this.dir, id, 'run.json');
    const meta = readJsonSafe<RunMeta>(file);
    if (!meta?.summary) return null;
    this.invalidateEventCache(id);
    this.metas.set(id, meta);
    this.changed();
    return meta.summary;
  }

  delete(id: string): void {
    if (!this.metas.delete(id)) return;
    this.invalidateEventCache(id);
    rmSync(join(this.dir, id), { recursive: true, force: true });
    this.changed();
  }

  /** 若 text 事件超过 64KB，外置保存全文到 runs/<id>/blobs/<n>.txt 并记录 blobRefs 引用（评审 #14） */
  private maybeTruncateEvent(meta: RunMeta, ev: RunEvent, eventIndex: number): RunEvent {
    if (ev.type !== 'node-event' || ev.event.kind !== 'text') return ev;
    const fullText = ev.event.text;
    if (Buffer.byteLength(fullText, 'utf8') <= MAX_TEXT_EVENT_BYTES) return ev;

    meta.blobSeq = (meta.blobSeq ?? 0) + 1;
    const blobName = `${meta.blobSeq}.txt`;
    const blobDir = join(this.dir, ev.runId, 'blobs');
    mkdirSync(blobDir, { recursive: true });
    writeFileSync(join(blobDir, blobName), fullText, 'utf8');
    meta.blobRefs ??= {};
    meta.blobRefs[eventIndex] = blobName;

    const clipped = truncateUtf8Bytes(fullText, TRUNCATED_TEXT_TARGET_BYTES);
    const truncatedText = `${clipped}\n…（仅显示开头，原文共 ${fullText.length} 字）`;
    return {
      ...ev,
      event: {
        kind: 'text',
        text: truncatedText,
      },
    };
  }

  record(ev: RunEvent): RunEvent {
    let meta = this.metas.get(ev.runId);
    if (ev.type === 'run-started') {
      const remote = isRemoteWorkspaceUri(ev.workflow.workspace);
      const pid = !remote && existsSync(ev.workflow.workspace) ? readProjectId(ev.workflow.workspace) : readProjectId(ev.workflow.workspace);
      const host = remote ? hostOfWorkspace(ev.workflow.workspace) : undefined;
      meta = {
        summary: {
          id: ev.runId,
          kind: ev.kind,
          title: ev.title,
          workflowName: ev.workflow.name,
          status: 'running',
          startedAt: ev.ts,
          updatedAt: ev.ts,
          agents: [],
          workspace: ev.workflow.workspace,
          ...(host ? { host } : {}),
          lifecycle: 'active',
          turns: 0,
        },
        workspace: ev.workflow.workspace,
        workflow: ev.workflow,
        nodes: {},
        leadSessions: {},
        checkpoints: [],
        ...(pid ? { projectId: pid } : {}),
      };
      this.metas.set(ev.runId, meta);
      mkdirSync(join(this.dir, ev.runId), { recursive: true });
    }
    if (!meta) return ev;
    const m = meta;

    // 统一归档只读门禁：拒绝向已归档运行追加明文事件导致事件流分裂（评审 #9）
    if (m.summary.lifecycle === 'archived') {
      throw new Error('对话已归档。恢复后即可继续发送消息。');
    }

    const evFile = this.eventsPath(ev.runId);
    // 若尚未建立热索引且文件已存在，先修复可能的不完整尾部再写入（评审 #13）
    if (!this.lineIndexes.has(ev.runId) && existsSync(evFile)) {
      repairJsonlTail(evFile);
    }
    const nextEventIdx = this.eventCount(ev.runId);
    const persistedEv = this.maybeTruncateEvent(m, ev, nextEventIdx);
    const lineBuf = Buffer.from(JSON.stringify(persistedEv) + '\n', 'utf8');
    appendFileSync(evFile, lineBuf);

    // 增量更新行偏移索引（若已建立）
    const cachedIdx = this.lineIndexes.get(ev.runId);
    if (cachedIdx) {
      cachedIdx.offsets.push(cachedIdx.fileSize);
      cachedIdx.lengths.push(lineBuf.length - 1); // 不含末尾 \n
      cachedIdx.fileSize += lineBuf.length;
    }

    const s = meta.summary;
    s.updatedAt = persistedEv.ts;
    let summaryChanged = persistedEv.type === 'run-started';
    switch (persistedEv.type) {
      case 'checkpoint':
        m.checkpoints ??= [];
        m.checkpoints.push(persistedEv.checkpoint);
        if (s.lifecycle && s.lifecycle !== 'active') {
          s.lifecycle = 'active';
          summaryChanged = true;
        }
        break;
      case 'branch-created':
        s.parentRunId = persistedEv.parentRunId;
        s.forkedAtTurn = persistedEv.keepTurns;
        summaryChanged = true;
        break;
      case 'session-recovered':
        // 不提前清除旧映射，等待新会话真正建立（收到新的 session/done 事件）后再替换（评审 #10）
        break;
      case 'artifacts':
        m.lastArtifactsTs = persistedEv.ts;
        break;
      case 'node-started': {
        const prev = m.nodes[persistedEv.nodeId];
        const existed = !!prev;
        if (persistedEv.nodeId === 'lead') {
          const agent = persistedEv.agent ?? m.leadAgent ?? 'claude';
          const switched = prev?.agent !== undefined && prev.agent !== agent;
          m.leadSessions ??= {};
          m.leadAgent = agent;
          // 切换统筹时清除旧负责人的 sessionId 映射，改为新负责人的独立会话（可能为 undefined）
          m.nodes.lead = {
            title: persistedEv.title,
            nodeType: persistedEv.nodeType,
            agent,
            state: prev?.state,
            sessionId: switched ? m.leadSessions[agent] : (prev?.sessionId ?? m.leadSessions[agent]),
          };
        } else {
          // 同一子任务可能多次开始（追问 / continue_task），保留已有的会话 ID
          m.nodes[persistedEv.nodeId] = {
            ...prev,
            title: persistedEv.title,
            nodeType: persistedEv.nodeType,
            agent: persistedEv.agent,
          };
          if (existed && persistedEv.nodeId.startsWith('task-')) {
            m.reworkCounts ??= {};
            m.reworkCounts[persistedEv.nodeId] = (m.reworkCounts[persistedEv.nodeId] ?? 0) + 1;
          }
        }
        if (persistedEv.agent && !s.agents.includes(persistedEv.agent)) {
          s.agents.push(persistedEv.agent);
          summaryChanged = true;
        }
        break;
      }
      case 'node-state':
        if (m.nodes[persistedEv.nodeId]) m.nodes[persistedEv.nodeId].state = persistedEv.state;
        if (persistedEv.state === 'running' && s.status !== 'running') {
          s.status = 'running';
          summaryChanged = true;
        }
        break;
      case 'node-event': {
        const sid =
          persistedEv.event.kind === 'session' || persistedEv.event.kind === 'done'
            ? persistedEv.event.sessionId
            : undefined;
        if (sid && m.nodes[persistedEv.nodeId]) {
          m.nodes[persistedEv.nodeId].sessionId = sid;
          if (persistedEv.nodeId === 'lead') {
            const leadAgent = m.leadAgent ?? m.nodes.lead.agent ?? 'claude';
            m.leadSessions ??= {};
            m.leadSessions[leadAgent] = sid;
          }
        }
        break;
      }
      case 'roles-assigned':
        // fallback 为临时降级分工（含 2 人评审与 roleOverride），不覆盖对话基线，成员恢复后下一轮可自动还原
        if (persistedEv.source !== 'fallback') m.roles = persistedEv.roles;
        if (persistedEv.lead && persistedEv.lead !== m.leadAgent) {
          m.leadAgent = persistedEv.lead;
          if (m.nodes.lead) {
            m.nodes.lead.agent = persistedEv.lead;
            m.nodes.lead.sessionId = m.leadSessions?.[persistedEv.lead];
          }
        }
        break;
      case 'user-message':
        if (persistedEv.nodeId === 'lead') {
          m.userMessageCount = (m.userMessageCount ?? 0) + 1;
          if (s.lifecycle && s.lifecycle !== 'active') {
            s.lifecycle = 'active';
          }
        }
        if (persistedEv.attachments?.length) {
          m.attachments ??= [];
          const seen = new Set(m.attachments.map((a) => a.path));
          for (const a of persistedEv.attachments) {
            if (!seen.has(a.path)) {
              m.attachments.push(a);
              seen.add(a.path);
            }
          }
        }
        summaryChanged = true; // 追问会把这条记录顶到列表最前
        break;
      case 'queue-added':
        m.pending ??= [];
        m.pending.push(persistedEv.item);
        s.queued = m.pending.length;
        summaryChanged = true;
        break;
      case 'queue-updated':
        if (m.pending) {
          const idx = m.pending.findIndex((i) => i.id === persistedEv.item.id);
          if (idx >= 0) m.pending[idx] = persistedEv.item;
        }
        break;
      case 'queue-removed':
        if (m.pending) {
          m.pending = m.pending.filter((i) => i.id !== persistedEv.id);
          s.queued = m.pending.length || undefined;
          summaryChanged = true;
        }
        break;
      case 'queue-flushed':
        if (m.pending) {
          const removed = new Set(persistedEv.ids);
          m.pending = m.pending.filter((i) => !removed.has(i.id));
          s.queued = m.pending.length || undefined;
          summaryChanged = true;
        }
        break;
      case 'queue-restored':
        m.pending = [];
        s.queued = undefined;
        summaryChanged = true;
        break;
      case 'run-finished':
        s.status = persistedEv.ok ? 'done' : persistedEv.error === '已取消' ? 'cancelled' : 'failed';
        m.lastTurnCancelled = !persistedEv.ok && persistedEv.error === '已取消';
        m.remoteDetached = undefined;
        if (s.kind === 'chat') {
          s.turns = Math.max(s.turns ?? 0, m.checkpoints?.length ?? 0, m.userMessageCount ?? 0);
        }
        summaryChanged = true;
        break;
    }
    this.writeMeta(m);
    if (summaryChanged) this.changed();
    return persistedEv;
  }

  private writeMeta(meta: RunMeta): void {
    writeJsonAtomic(join(this.dir, meta.summary.id, 'run.json'), meta);
  }

  private changed(): void {
    this.emit('change', this.list());
  }
}
