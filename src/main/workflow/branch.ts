import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { forkSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentId,
  Attachment,
  CheckoutResult,
  ContextEntry,
  FileChange,
  ForkOptions,
  RewindPreview,
  RoleAssignment,
  RunEvent,
  RunNodeRecord,
  TurnCheckpoint,
} from '@shared/types';
import {
  CheckpointStore,
  computeContextChanges,
  computeContextChangesFromSnapshot,
  detectIrreversible,
  rollbackContextEntries,
} from '../checkpoints';
import type { ContextHub } from '../context/store';
import type { RunMeta, RunStore, TaskMeta } from '../runs/store';
import type { SettingsStore } from '../settings';
import { readJsonSafe } from '../util/fsAtomic';
import { LocalWorkspace, type Workspace } from '../workspace';
import { hostOfWorkspace, isRemoteWorkspaceUri } from '../workspace/uri';
import { copyRunAttachmentsWs } from './attachments';
import type { WorkflowEngine } from './engine';

export type ClaudeForkFn = (
  sessionId: string,
  options?: { dir?: string; upToMessageId?: string; title?: string },
) => Promise<{ sessionId: string }>;

/** 查询 Claude 会话当前最后一条链消息 UUID（包含 system 链消息以确保边界准确，评审 #5） */
export async function getLastClaudeMessageId(sessionId: string, workspace: string): Promise<string | undefined> {
  if (!sessionId) return undefined;
  try {
    const msgs = await getSessionMessages(sessionId, { dir: workspace, includeSystemMessages: true });
    const last = msgs.length ? msgs[msgs.length - 1] : undefined;
    return last && typeof last.uuid === 'string' && last.uuid ? last.uuid : undefined;
  } catch {
    return undefined;
  }
}

export interface BranchManagerDeps {
  runs: RunStore;
  contexts: ContextHub;
  checkpoints: CheckpointStore;
  settings: SettingsStore;
  engine: WorkflowEngine;
  /** 可注入用于单测替换 Claude SDK 的 forkSession */
  forkClaudeSession?: ClaudeForkFn;
  /** 可选：解析远程或本机工作区 */
  resolveWorkspace?: (uri: string) => Workspace;
}

/** 严格定位第 turn 轮的 checkpoint 事件下标；找不到可验证的边界时返回 -1（绝不猜测截断位置，评审 #12） */
function findCheckpointEventIndex(events: RunEvent[], cp: TurnCheckpoint): number {
  const approx = cp.eventIndex - 1;
  if (approx >= 0 && approx < events.length) {
    const ev = events[approx];
    if (ev.type === 'checkpoint' && ev.checkpoint.turn === cp.turn) return approx;
  }
  return events.findIndex((ev) => ev.type === 'checkpoint' && ev.checkpoint.turn === cp.turn);
}

/** 构造编辑第 1 条消息时的新标题 */
function titleFromText(text: string, fallback: string): string {
  const oneLine = text.trim().replace(/\s+/g, ' ');
  if (!oneLine) return fallback;
  return oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine;
}

/** 计算某对话的最大轮号（兼容旧无检查点对话升级后的轮号延续，评审 #12） */
function maxTurnOf(meta: RunMeta): number {
  const lastCpTurn = meta.checkpoints?.at(-1)?.turn ?? 0;
  return Math.max(lastCpTurn, meta.summary.turns ?? 0, meta.userMessageCount ?? 0);
}

/**
 * 分支、编辑重来与工作区文件切换管理器（docs/edge-cases.md §2 §4 & contract-w2 #2 #3 #4）：
 * - rewindPreview：计算将被丢弃的轮/消息、上下文变更、文件变更与冲突（按实际 workspaceHead 基线）、不可撤销操作
 * - fork：严格验证检查点边界，复制前 keepTurns 轮事件并重写 runId；按完整上下文快照或归档/历史精确回退；
 *         Claude 仅在源会话匹配且有可靠 upToMessageId 边界时分叉（否则摘要新开）；
 *         清除所有继承成员原生 sessionId 并标记 inherited: true；仅全量恢复成功时更新 workspaceHead。
 * - checkout / checkoutPreview：按 headManifest 切换工作区文件，绝不删除检查点从未见过的文件。
 */
export class BranchManager {
  private readonly forkClaude: ClaudeForkFn;

  constructor(private readonly deps: BranchManagerDeps) {
    this.forkClaude = deps.forkClaudeSession ?? ((sid, opts) => forkSession(sid, opts));
  }

  /** 返回该工作区当前文件状态对应的 runId（最近一次运行或 checkout） */
  workspaceHead(workspace: string): string | null {
    return this.deps.settings.workspaceHead(workspace) ?? null;
  }

  private lastWriteTsOf(meta: RunMeta): number {
    return meta.lastArtifactsTs ?? meta.summary.updatedAt;
  }

  /** 查找当前工作区实际对应的基线 manifest 与最后写入时间（优先使用实际 workspaceHead，评审 #4） */
  private currentWorkspaceBaseline(workspace: string, fallbackMeta?: RunMeta): {
    baselineManifestId?: string;
    lastWriteTs?: number;
  } {
    const headRunId = this.deps.settings.workspaceHead(workspace);
    const headMeta = headRunId ? this.deps.runs.getMeta(headRunId) : undefined;
    const ref = headMeta ?? fallbackMeta;
    if (!ref) return {};
    return {
      baselineManifestId: ref.headManifest ?? ref.checkpoints?.at(-1)?.files.manifestId,
      lastWriteTs: this.lastWriteTsOf(ref),
    };
  }

  /** 若对话层上下文已被闲置压缩为 summary，尝试读取 context/archive/<runId>.json 作为回退基源（评审 #11） */
  private loadContextSourceForRollback(runId: string): ContextEntry[] {
    const current = this.deps.contexts.scope(runId).list();
    if (current.length === 1 && current[0].key === 'summary') {
      const archiveFile = join(this.deps.contexts.contextDir(), 'archive', `${runId}.json`);
      const archived = readJsonSafe<ContextEntry[]>(archiveFile);
      if (Array.isArray(archived) && archived.length > 0) {
        return archived;
      }
    }
    return current;
  }

  /** 预览保留前 keepTurns 轮时会回滚的对话、上下文、文件与不可撤销操作（contract-w2 #2） */
  rewindPreview(runId: string, keepTurns: number): RewindPreview {
    const meta = this.deps.runs.getMeta(runId);
    if (!meta || meta.summary.kind !== 'chat') {
      throw new Error('找不到此对话，请从历史记录重新打开');
    }
    const checkpoints = meta.checkpoints ?? [];
    const totalTurns = maxTurnOf(meta);
    if (!Number.isInteger(keepTurns) || keepTurns < 0 || keepTurns > totalTurns) {
      throw new Error(`请选择要保留的轮数（0 至 ${totalTurns} 轮，当前为 ${keepTurns}）`);
    }

    const totalEvents = this.deps.runs.eventCount(runId);
    const baseline = this.currentWorkspaceBaseline(meta.workspace, meta);

    // 保留全部轮（如在最新一轮点“从这里分支”）：不丢弃对话与上下文，仅对比 headManifest
    if (keepTurns === totalTurns) {
      if (isRemoteWorkspaceUri(meta.workspace)) {
        return {
          droppedTurns: 0,
          droppedMessages: 0,
          contextChanges: [],
          files: [],
          filesRestorable: false,
          filesReason: '远程工作区暂不支持恢复文件',
          conflicts: [],
          irreversible: [],
        };
      }
      const targetManifestId = meta.headManifest ?? checkpoints.at(-1)?.files.manifestId;
      if (!targetManifestId) {
        return {
          droppedTurns: 0,
          droppedMessages: 0,
          contextChanges: [],
          files: [],
          filesRestorable: false,
          filesReason: '此对话暂无可用的文件快照',
          conflicts: [],
          irreversible: [],
        };
      }
      const diff = this.deps.checkpoints.diffWithWorkspace(meta.workspace, targetManifestId, baseline);
      return {
        droppedTurns: 0,
        droppedMessages: 0,
        contextChanges: [],
        files: diff.files,
        filesRestorable: true,
        conflicts: diff.conflicts,
        irreversible: [],
      };
    }

    // 按明确轮号查找第 keepTurns+1 轮的检查点（兼容 W1 升级对话前几轮无检查点的场景，评审 #12）
    const targetCp = checkpoints.find((c) => c.turn === keepTurns + 1);
    if (!targetCp) {
      throw new Error(`第 ${keepTurns + 1} 轮缺少可验证的检查点，无法从此位置安全回滚`);
    }
    const droppedTurns = totalTurns - keepTurns;

    // 仅读取被丢弃范围的事件（无需全量解析整个事件文件），找不到可验证边界时直接报错
    const rangeStart = Math.max(0, targetCp.eventIndex - 1);
    let droppedEvents = this.deps.runs.readEventRange(runId, rangeStart, totalEvents).events;
    if (!droppedEvents.some((e) => e.type === 'checkpoint' && e.checkpoint.turn === targetCp.turn)) {
      const all = this.deps.runs.readAllEvents(runId);
      const cut = findCheckpointEventIndex(all, targetCp);
      if (cut < 0) {
        throw new Error(`找不到第 ${targetCp.turn} 轮的检查点边界，无法预览回滚`);
      }
      droppedEvents = all.slice(cut);
    }

    const droppedMessages = droppedEvents.filter((e) => e.type === 'user-message' && e.nodeId === 'lead').length;
    const irreversible = detectIrreversible(droppedEvents);

    const currentContext = this.deps.contexts.scope(runId).list();
    const savedSnap = meta.checkpointContexts?.[targetCp.turn];
    const contextChanges = savedSnap
      ? computeContextChangesFromSnapshot(currentContext, savedSnap)
      : computeContextChanges(currentContext, targetCp.contextVersions);

    if (isRemoteWorkspaceUri(meta.workspace) || targetCp.files.state === 'none' || !targetCp.files.manifestId) {
      return {
        droppedTurns,
        droppedMessages,
        contextChanges,
        files: [],
        filesRestorable: false,
        filesReason: isRemoteWorkspaceUri(meta.workspace)
          ? '远程工作区暂不支持恢复文件'
          : (targetCp.files.reason ?? '新分支仍可使用对话和上下文记录。此处没有可用的文件快照。'),
        conflicts: [],
        irreversible,
      };
    }

    // 始终以实际 workspaceHead 基线做三方冲突检测，避免对历史分支回退误用父对话旧 head（评审 #4）
    const diff = this.deps.checkpoints.diffWithWorkspace(meta.workspace, targetCp.files.manifestId, baseline);
    const filesReason =
      targetCp.files.state === 'partial'
        ? (targetCp.files.reason ??
            (targetCp.files.skipped?.length
              ? `有 ${targetCp.files.skipped.length} 个文件未纳入此快照`
              : '此快照仅包含部分工作区文件'))
        : undefined;

    return {
      droppedTurns,
      droppedMessages,
      contextChanges,
      files: diff.files,
      filesRestorable: true,
      ...(filesReason ? { filesReason } : {}),
      conflicts: diff.conflicts,
      irreversible,
    };
  }

  /**
   * 创建对话分支（编辑重来 / 重试 / 从这里分支，contract-w2 #3）：
   * - 同工作区运行中直接抛中文错误；使用 withRunLock 同步锁定父 runId 与工作区，防止并发删/迁交错（评审 #7）；
   * - 严格查找第 keepTurns+1 轮的 checkpoint 事件边界，绝不猜测偏移；
   * - 对话层上下文优先按检查点完整快照还原，否则结合压缩归档与历史回退，项目层不动；
   * - Claude 统筹仅在源会话匹配且存在可靠 upToMessageId 时分叉；否则安全留空由摘要接续（评审 #5）；
   * - 所有继承的成员任务清除原生 sessionId 并标记 inherited: true（评审 #6）；
   * - 仅当文件全量恢复无 skipped 时更新 workspaceHead（评审 #4）。
   */
  async fork(runId: string, opts: ForkOptions): Promise<string> {
    const parentMetaInitial = this.deps.runs.getMeta(runId);
    if (!parentMetaInitial || parentMetaInitial.summary.kind !== 'chat') {
      throw new Error('找不到此对话，请从历史记录重新打开');
    }
    if (this.deps.engine.isBusy(runId) || this.deps.engine.isWorkspaceBusy(parentMetaInitial.workspace)) {
      throw new Error('此工作区有任务正在运行。请等待任务结束后再创建分支。');
    }

    const totalTurns = maxTurnOf(parentMetaInitial);
    if (!Number.isInteger(opts.keepTurns) || opts.keepTurns < 0 || opts.keepTurns > totalTurns) {
      throw new Error(`请选择要保留的轮数（0 至 ${totalTurns} 轮，当前为 ${opts.keepTurns}）`);
    }

    const ws = this.deps.resolveWorkspace
      ? this.deps.resolveWorkspace(parentMetaInitial.workspace)
      : new LocalWorkspace(parentMetaInitial.workspace);
    const isRemote = ws.host !== 'local';

    if ((opts.restoreFiles || opts.text !== undefined || opts.attachments?.length) && !(await ws.exists())) {
      throw new Error(`找不到工作区「${parentMetaInitial.workspace}」，请先重新定位项目文件夹`);
    }

    const newRunId = randomUUID();
    const branchLabel = opts.label?.trim() || this.deps.runs.nextBranchLabel(runId);

    await this.deps.engine.withRunLock(runId, parentMetaInitial.workspace, async () => {
      const parentMeta = this.deps.runs.getMeta(runId);
      if (!parentMeta || parentMeta.summary.kind !== 'chat') {
        throw new Error('找不到此对话，请从历史记录重新打开');
      }
      const parentCheckpoints = parentMeta.checkpoints ?? [];
      const parentTotalTurns = maxTurnOf(parentMeta);
      const isDropping = opts.keepTurns < parentTotalTurns;
      const targetCp = isDropping ? parentCheckpoints.find((c) => c.turn === opts.keepTurns + 1) : undefined;
      if (isDropping && !targetCp) {
        throw new Error(`第 ${opts.keepTurns + 1} 轮缺少可验证的检查点，无法从此位置创建分支`);
      }

      const parentEvents = this.deps.runs.readAllEvents(runId);
      let cutIndex = parentEvents.length;
      if (targetCp) {
        cutIndex = findCheckpointEventIndex(parentEvents, targetCp);
        if (cutIndex < 0) {
          throw new Error(`找不到第 ${targetCp.turn} 轮的检查点边界，无法安全截取对话历史`);
        }
      }
      const slice = parentEvents.slice(0, cutIndex);

      // 复制附件到新分支目录，并建立旧路径 -> 新路径映射
      const attachMap = await copyRunAttachmentsWs(ws, runId, newRunId);
      const rewriteAttachment = (a: Attachment): Attachment => ({
        ...a,
        path: attachMap.get(a.path) ?? a.path,
      });

      const copiedEvents: RunEvent[] = slice.map((ev) => {
        if (ev.type === 'user-message' && ev.attachments?.length) {
          return { ...ev, runId: newRunId, attachments: ev.attachments.map(rewriteAttachment) };
        }
        return { ...ev, runId: newRunId };
      });

      // 从复制的事件流重建分支的 nodes、roles、leadAgent、attachments、agents 等元数据
      const nodes: Record<string, RunNodeRecord> = {};
      const taskMeta: Record<string, TaskMeta> = {};
      const agents: AgentId[] = [];
      const attachments: Attachment[] = [];
      const seenAttach = new Set<string>();
      let leadAgent: AgentId = parentMeta.leadAgent ?? 'claude';
      let roles: RoleAssignment | undefined = parentMeta.roles;
      let userMessageCount = 0;
      let lastArtifactsTs: number | undefined;

      for (const ev of copiedEvents) {
        switch (ev.type) {
          case 'node-started': {
            const prev = nodes[ev.nodeId];
            nodes[ev.nodeId] = { ...prev, title: ev.title, nodeType: ev.nodeType, agent: ev.agent };
            if (ev.nodeId === 'lead' && ev.agent) {
              leadAgent = ev.agent;
            }
            if (ev.agent && !agents.includes(ev.agent)) agents.push(ev.agent);
            break;
          }
          case 'node-state':
            if (nodes[ev.nodeId]) nodes[ev.nodeId].state = ev.state;
            break;
          case 'node-event': {
            const sid = ev.event.kind === 'session' || ev.event.kind === 'done' ? ev.event.sessionId : undefined;
            if (sid && nodes[ev.nodeId]) {
              nodes[ev.nodeId].sessionId = sid;
            }
            break;
          }
          case 'roles-assigned':
            if (ev.source !== 'fallback') roles = ev.roles;
            if (ev.lead) leadAgent = ev.lead;
            break;
          case 'user-message':
            if (ev.nodeId === 'lead') userMessageCount++;
            for (const a of ev.attachments ?? []) {
              if (!seenAttach.has(a.path)) {
                seenAttach.add(a.path);
                attachments.push(a);
              }
            }
            break;
          case 'artifacts':
            lastArtifactsTs = ev.ts;
            break;
        }
      }

      // 分支继承的所有成员任务：清除原生 sessionId 并标记 inherited: true，阻断 continue_task 与 followUp 误续父会话（评审 #6）
      for (const id of Object.keys(nodes)) {
        if (id === 'lead') continue;
        nodes[id].sessionId = undefined;
        const prevMeta = parentMeta.taskMeta?.[id];
        taskMeta[id] = {
          ...(prevMeta ?? {}),
          inherited: true,
          inheritedFromRunId: runId,
        };
      }

      // 统筹会话分叉（评审 #5）：
      // - 始终使用父对话自身的 leadSessions.claude（绝不从复制的祖先事件回捡祖先会话）；
      // - 丢弃后续轮时（isDropping）必须同时具备有效的 upToMessageId 且绑定源会话匹配，否则绝不调用无边界 forkSession，
      //   安全留空由已截取事件生成的 handoffSummary 新开会话；
      // - 不丢弃轮时（keepTurns === parentTotalTurns）可完整复制父会话。
      const leadSessions: Partial<Record<AgentId, string>> = {};
      if (nodes.lead) nodes.lead.sessionId = undefined;

      if (!isRemote && opts.keepTurns > 0 && leadAgent === 'claude') {
        const sourceSid = parentMeta.leadSessions?.claude;
        const boundSid = targetCp ? parentMeta.checkpointSessionIds?.[targetCp.turn] : undefined;
        const sessionMatches = !boundSid || boundSid === sourceSid;
        const hasSafeBoundary = !isDropping || (!!targetCp?.leadMessageId && sessionMatches);

        if (sourceSid && hasSafeBoundary) {
          try {
            const forked = await this.forkClaude(sourceSid, {
              dir: parentMeta.workspace,
              ...(isDropping && targetCp?.leadMessageId ? { upToMessageId: targetCp.leadMessageId } : {}),
              title: branchLabel,
            });
            if (forked?.sessionId) {
              leadSessions.claude = forked.sessionId;
              if (nodes.lead) nodes.lead.sessionId = forked.sessionId;
            }
          } catch {
            // 原会话文件已失效或不可分叉时自动降级：留空会话 ID，下一轮由 handoffSummary 接续
          }
        }
      }

      // 对话层上下文回退（项目层不动；优先使用完整检查点快照以复现删除/重建/压缩前条目，评审 #11）
      let forkedEntries: ContextEntry[];
      if (targetCp) {
        const savedSnap = parentMeta.checkpointContexts?.[targetCp.turn];
        if (savedSnap) {
          forkedEntries = savedSnap.map((e) => ({
            ...e,
            ...(e.history ? { history: e.history.map((h) => ({ ...h })) } : {}),
          }));
        } else {
          const sourceEntries = this.loadContextSourceForRollback(runId);
          forkedEntries = rollbackContextEntries(sourceEntries, targetCp.contextVersions);
        }
      } else {
        const parentEntries = this.deps.contexts.scope(runId).list();
        forkedEntries = parentEntries.map((e) => ({
          ...e,
          ...(e.history ? { history: e.history.map((h) => ({ ...h })) } : {}),
        }));
      }
      if (forkedEntries.length > 0) {
        this.deps.contexts.scope(newRunId).replaceAll(forkedEntries);
      }

      // 可选恢复工作区文件（以实际 workspaceHead 为基线，仅在全量恢复无 skipped 时更新 workspaceHead，评审 #4）
      const targetManifestId = targetCp
        ? targetCp.files.manifestId
        : (parentMeta.headManifest ?? parentCheckpoints.at(-1)?.files.manifestId);
      let filesRestored = false;
      if (!isRemote && opts.restoreFiles && targetManifestId) {
        const baseline = this.currentWorkspaceBaseline(parentMeta.workspace, parentMeta);
        const restoreRes = this.deps.checkpoints.restore(parentMeta.workspace, targetManifestId, baseline);
        if (restoreRes.skipped.length === 0) {
          this.deps.settings.setWorkspaceHead(parentMeta.workspace, newRunId);
          filesRestored = true;
        }
      }

      const now = Date.now();
      const branchEvent: RunEvent = {
        type: 'branch-created',
        parentRunId: runId,
        keepTurns: opts.keepTurns,
        filesRestored,
        runId: newRunId,
        ts: now,
      };

      // 编辑第 1 条消息（keepTurns === 0 且有新文本）时同步更新分支标题（§2.4）
      const title =
        opts.keepTurns === 0 && opts.text?.trim()
          ? titleFromText(opts.text, parentMeta.summary.title)
          : parentMeta.summary.title;

      // 保留 <= keepTurns 的检查点及其绑定的上下文快照（不把父会话 ID 绑定误带给分叉后的新会话）
      const retainedCheckpoints = parentCheckpoints.filter((c) => c.turn <= opts.keepTurns);
      const retainedContexts: Record<number, ContextEntry[]> = {};
      if (parentMeta.checkpointContexts) {
        for (const cp of retainedCheckpoints) {
          const snap = parentMeta.checkpointContexts[cp.turn];
          if (snap) {
            retainedContexts[cp.turn] = snap.map((e) => ({
              ...e,
              ...(e.history ? { history: e.history.map((h) => ({ ...h })) } : {}),
            }));
          }
        }
      }

      const newMeta: RunMeta = {
        summary: {
          id: newRunId,
          kind: 'chat',
          title,
          workflowName: parentMeta.summary.workflowName,
          status: 'done',
          startedAt: now,
          updatedAt: now,
          agents: agents.length ? agents : [leadAgent],
          workspace: parentMeta.workspace,
          ...(isRemote ? { host: hostOfWorkspace(parentMeta.workspace) } : {}),
          parentRunId: runId,
          forkedAtTurn: opts.keepTurns,
          branchLabel,
          lifecycle: 'active',
          turns: opts.keepTurns,
        },
        workspace: parentMeta.workspace,
        workflow: parentMeta.workflow,
        nodes,
        taskMeta,
        roles,
        leadAgent,
        leadSessions,
        attachments,
        userMessageCount,
        checkpoints: retainedCheckpoints,
        ...(Object.keys(retainedContexts).length ? { checkpointContexts: retainedContexts } : {}),
        ...(targetManifestId ? { headManifest: targetManifestId } : {}),
        ...(lastArtifactsTs !== undefined ? { lastArtifactsTs } : {}),
        ...(parentMeta.projectId ? { projectId: parentMeta.projectId } : {}),
      };

      this.deps.runs.createForkedRun({
        newRunId,
        parentRunId: runId,
        meta: newMeta,
        events: [...copiedEvents, branchEvent],
        copiedEventCount: copiedEvents.length,
      });
    });

    // 若给了新消息（编辑重来 / 重试），立即以该消息开启新分支的第一轮
    if (opts.text !== undefined || opts.attachments?.length) {
      await this.deps.engine.chatSend(newRunId, opts.text ?? '', { attachments: opts.attachments });
    }

    return newRunId;
  }

  /** 预览把工作区文件切换到某对话最近一轮结束状态会改动的文件与冲突（contract-w2 #4） */
  checkoutPreview(runId: string): { files: FileChange[]; conflicts: string[] } {
    const meta = this.deps.runs.getMeta(runId);
    if (!meta) throw new Error('找不到此对话，请从历史记录重新打开');
    if (isRemoteWorkspaceUri(meta.workspace)) return { files: [], conflicts: [] };
    const targetManifestId = meta.headManifest ?? meta.checkpoints?.at(-1)?.files.manifestId;
    if (!targetManifestId) return { files: [], conflicts: [] };
    const baseline = this.currentWorkspaceBaseline(meta.workspace, meta);
    return this.deps.checkpoints.diffWithWorkspace(meta.workspace, targetManifestId, baseline);
  }

  /** 将工作区文件切换到某对话最近一轮结束时的状态；仅全量恢复无 skipped 时更新 workspaceHead（评审 #4 / #7） */
  async checkout(runId: string): Promise<CheckoutResult> {
    const meta = this.deps.runs.getMeta(runId);
    if (!meta) throw new Error('找不到此对话，请从历史记录重新打开');
    if (isRemoteWorkspaceUri(meta.workspace)) {
      throw new Error('远程工作区暂不支持恢复文件');
    }
    if (this.deps.engine.isBusy(runId) || this.deps.engine.isWorkspaceBusy(meta.workspace)) {
      throw new Error('此工作区有任务正在运行。请等待任务结束后再切换文件。');
    }
    const targetManifestId = meta.headManifest ?? meta.checkpoints?.at(-1)?.files.manifestId;
    if (!targetManifestId) {
      throw new Error('此对话没有可用的文件快照');
    }
    if (!existsSync(meta.workspace)) {
      throw new Error(`找不到工作区「${meta.workspace}」，请先重新定位项目文件夹`);
    }

    return this.deps.engine.withRunLock(runId, meta.workspace, async () => {
      const baseline = this.currentWorkspaceBaseline(meta.workspace, meta);
      const result = this.deps.checkpoints.restore(meta.workspace, targetManifestId, baseline);
      if (result.skipped.length === 0) {
        this.deps.settings.setWorkspaceHead(meta.workspace, runId);
      }
      return result;
    });
  }
}
