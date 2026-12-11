/**
 * 设计项目的前端状态（external store，写法同 quotaStore）。
 *
 * 本地修改（移动卡片、批注、本地调整、混搭）：
 *   生成补丁 → 立即在内存应用 → 记入撤销栈 → 防抖后用 save(id, baseRev, patch) 持久化。
 * CONFLICT：重新 open，把未确认的补丁重放到最新项目上再提交；重放失败则以服务端为准并提示。
 * 生成（generate）的结果由主进程写入项目，经 onProgress 推送到这里。
 */
import { useSyncExternalStore } from 'react';
import { AGENT_LABELS } from '@shared/types';
import { applyPatch, invertPatch } from '@shared/design/patch';
import type {
  AssetRef,
  DesignError,
  DesignOperation,
  DesignProgress,
  DesignProject,
  DesignProjectSummary,
  DesignRoute,
  Patch,
  VideoProgressPhase,
  WorkflowRun,
} from '@shared/design/types';
import { designApi } from './api';
import { hideStaleReviews, isReviewable } from './p4Ops';
import { rebasedVideoArtifactRemovals } from './videoOps';

export interface UndoEntry {
  forward: Patch;
  inverse: Patch;
  label: string;
  /** 连续的同类调整（如拖动取色器）合并为一步 */
  mergeKey?: string;
  at: number;
}

export interface TaskInfo {
  taskId: string;
  kind: DesignOperation['kind'];
  projectId?: string;
  operation?: DesignOperation;
  cardIds?: string[];
  status: 'running' | 'done' | 'error';
  started: DesignRoute[];
  cards: number;
  errors: string[];
  /** 视频任务的目标卡片 / 镜头（渲染、重做、合成） */
  target?: { cardId: string; shotId?: string };
  /** 最近一次 video-progress */
  video?: { phase: VideoProgressPhase; cardId?: string; shotId?: string; progress?: { completed: number; total: number; unit: 'frame' | 'shot' } };
}

export interface DesignState {
  list: DesignProjectSummary[] | null;
  project: DesignProject | null;
  /** 正在打开的项目 id */
  opening: string | null;
  error: string | null;
  undo: UndoEntry[];
  redo: UndoEntry[];
  /** 有未提交或提交中的本地修改 */
  dirty: boolean;
  tasks: Record<string, TaskInfo>;
  workflowRuns: Record<string, WorkflowRun>;
  /** 当前项目的资产库（listAssets）；null 表示尚未加载 */
  library: AssetRef[] | null;
}

const INITIAL: DesignState = { list: null, project: null, opening: null, error: null, undo: [], redo: [], dirty: false, tasks: {}, workflowRuns: {}, library: null };
let state: DesignState = INITIAL;
const listeners = new Set<() => void>();

/** 已在本地应用、尚未提交的补丁 */
let pending: Patch = [];
let inflight: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeProgress: (() => void) | null = null;

export const SAVE_DELAY = 400;
const UNDO_LIMIT = 100;
const MERGE_WINDOW = 1200;

function set(patch: Partial<DesignState>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function getDesignState(): DesignState {
  return state;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useDesign(): DesignState {
  return useSyncExternalStore(subscribe, () => state);
}

/** 测试用：重置模块状态 */
export function resetDesignStore(): void {
  if (timer) clearTimeout(timer);
  unsubscribeProgress?.();
  unsubscribeProgress = null;
  timer = null;
  pending = [];
  inflight = null;
  state = INITIAL;
  listeners.forEach((l) => l());
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function setDesignError(error: string | null): void {
  set({ error });
}

// ───────────────────────── 项目列表 ─────────────────────────

function listenProgress(): void {
  if (unsubscribeProgress) return;
  unsubscribeProgress = designApi().onProgress(onProgress);
}

export async function loadProjects(): Promise<void> {
  listenProgress();
  const r = await designApi().list();
  if (r.ok) set({ list: [...r.value].sort((a, b) => b.updatedAt - a.updatedAt) });
  else set({ error: r.error.message, list: state.list ?? [] });
}

export async function createProject(name: string): Promise<boolean> {
  await flush();
  const r = await designApi().create(name.trim() || '未命名设计');
  if (!r.ok) return set({ error: r.error.message }), false;
  setProject(r.value);
  void loadProjects();
  return true;
}

function setProject(p: DesignProject | null): void {
  pending = [];
  set({ project: p, undo: [], redo: [], dirty: false, opening: null, error: null, library: null });
  if (p) void loadLibrary();
}

// ───────────────────────── 资产库 ─────────────────────────

/** 读取当前项目的资产库；失败时退回项目文档里的 assets（例如后端尚未实现 listAssets） */
export async function loadLibrary(): Promise<void> {
  const p = state.project;
  if (!p) return;
  let list: AssetRef[] = p.assets;
  try {
    const r = await designApi().listAssets(p.id);
    if (r.ok) list = r.value;
  } catch {
    /* 退回项目文档里的 assets */
  }
  if (state.project?.id === p.id) set({ library: mergeAssets(list, state.project.assets) });
}

function mergeAssets(...lists: AssetRef[][]): AssetRef[] {
  const seen = new Map<string, AssetRef>();
  for (const l of lists) for (const a of l) if (a && typeof a.id === 'string' && !seen.has(a.id)) seen.set(a.id, a);
  return [...seen.values()];
}

/** 资产库与项目文档里登记的资产的并集（拖放校验、图层引用都用它） */
export function knownAssets(): AssetRef[] {
  return mergeAssets(state.library ?? [], state.project?.assets ?? []);
}

export async function openProject(id: string): Promise<boolean> {
  if (state.project?.id === id) return true;
  await flush();
  listenProgress();
  set({ opening: id });
  const r = await designApi().open(id);
  if (!r.ok) return set({ opening: null, error: r.error.message }), false;
  setProject(r.value);
  return true;
}

export async function removeProject(id: string): Promise<void> {
  if (state.project?.id === id) {
    if (timer) clearTimeout(timer);
    pending = [];
    setProject(null);
  }
  const r = await designApi().remove(id);
  if (!r.ok) set({ error: r.error.message });
  await loadProjects();
}

export async function renameProject(name: string): Promise<void> {
  const p = state.project;
  const n = name.trim();
  if (!p || !n || n === p.name) return;
  commit([{ op: 'replace', path: '/name', value: n }], '重命名');
}

// ───────────────────────── 本地修改 ─────────────────────────

/**
 * 应用一个本地补丁（项目根路径）。返回 false 表示补丁无效（未应用）。
 * undoable=false 用于不进入撤销栈的修改。
 */
export function commit(patch: Patch, label: string, opts: { mergeKey?: string; undoable?: boolean } = {}): boolean {
  const p = state.project;
  if (!p || !patch.length) return false;
  let next: DesignProject;
  let inverse: Patch;
  try {
    inverse = invertPatch(p, patch);
    next = hideStaleReviews(p, applyPatch(p, patch));
  } catch (e) {
    set({ error: message(e) });
    return false;
  }
  pending.push(...patch);
  let undo = state.undo;
  if (opts.undoable !== false) {
    const last = undo[undo.length - 1];
    const now = Date.now();
    if (opts.mergeKey && last?.mergeKey === opts.mergeKey && now - last.at < MERGE_WINDOW) {
      // 合并：保留第一步的逆补丁，正向补丁取最新
      undo = [...undo.slice(0, -1), { ...last, forward: [...last.forward, ...patch], inverse: [...inverse, ...last.inverse], at: now }];
    } else {
      undo = [...undo, { forward: patch, inverse, label, mergeKey: opts.mergeKey, at: now }].slice(-UNDO_LIMIT);
    }
  }
  set({ project: next, undo, redo: opts.undoable === false ? state.redo : [], dirty: true, error: null });
  scheduleSave();
  return true;
}

function replay(entry: UndoEntry, dir: 'undo' | 'redo'): boolean {
  const p = state.project;
  if (!p) return false;
  const patch = dir === 'undo' ? entry.inverse : entry.forward;
  try {
    const next = hideStaleReviews(p, applyPatch(p, patch));
    pending.push(...patch);
    set({ project: next, dirty: true });
    scheduleSave();
    return true;
  } catch (e) {
    // 项目已被生成结果等改动，无法再撤销到这一步
    set({ error: `无法${dir === 'undo' ? '撤销' : '重做'}「${entry.label}」：${message(e)}`, undo: [], redo: [] });
    return false;
  }
}

export function undo(): void {
  const entry = state.undo[state.undo.length - 1];
  if (!entry) return;
  set({ undo: state.undo.slice(0, -1) });
  if (replay(entry, 'undo')) set({ redo: [...state.redo, entry] });
}

export function redo(): void {
  const entry = state.redo[state.redo.length - 1];
  if (!entry) return;
  set({ redo: state.redo.slice(0, -1) });
  if (replay(entry, 'redo')) set({ undo: [...state.undo, entry] });
}

function scheduleSave(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void flush(), SAVE_DELAY);
}

/** 立即提交所有未提交的补丁（生成前、切换项目前调用） */
export async function flush(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  while (inflight) await inflight;
  const p = state.project;
  if (!p || !pending.length) {
    if (state.dirty && !pending.length) set({ dirty: false });
    return;
  }
  const ops = pending;
  pending = [];
  inflight = send(p.id, p.rev, ops, 0).finally(() => {
    inflight = null;
  });
  await inflight;
  if (pending.length) await flush();
  else set({ dirty: false });
}

async function send(id: string, baseRev: number, ops: Patch, attempt: number): Promise<void> {
  const r = await designApi().save(id, baseRev, ops);
  if (state.project?.id !== id) return;
  if (r.ok) {
    set({ project: { ...state.project, rev: r.value.rev } });
    return;
  }
  if (r.error.code === 'CONFLICT' && attempt < 3) return merge(id, ops, attempt);
  // 其他错误：以服务端为准
  await reload(id, `保存失败：${r.error.message}`);
}

/** CONFLICT：取最新项目，把本地未确认的修改重放上去再提交 */
async function merge(id: string, ops: Patch, attempt: number): Promise<void> {
  const r = await designApi().open(id);
  if (state.project?.id !== id) return;
  if (!r.ok) return set({ error: r.error.message });
  const server = r.value;
  try {
    const combined = [...ops, ...pending];
    const local = applyPatch(server, combined);
    const cleanup = rebasedVideoArtifactRemovals(server, local);
    // Send replayed and queued edits together so a later explicit removal or restore keeps its order.
    ops = [...combined, ...cleanup];
    pending = [];
    set({ project: hideStaleReviews(server, applyPatch(local, cleanup)) });
  } catch {
    pending = [];
    set({ project: server, undo: [], redo: [], error: '项目已在别处更新，部分本地修改无法合并，已同步为最新版本' });
    return;
  }
  await send(id, server.rev, ops, attempt + 1);
}

async function reload(id: string, error: string): Promise<void> {
  pending = [];
  const r = await designApi().open(id);
  if (state.project?.id !== id) return;
  set({ project: r.ok ? r.value : state.project, undo: [], redo: [], error });
}

// ───────────────────────── 生成 ─────────────────────────

export type GenerateOutcome = { ok: true; taskId: string } | { ok: false; error: DesignError };

/** 需要重新报价、由价格确认弹窗处理的错误码（不显示在顶部横幅） */
export const PRICE_CONFIRMATION_REQUIRED = 'PRICE_CONFIRMATION_REQUIRED';

/**
 * 发起生成。confirmedToken：按量付费路线经用户确认后的报价凭据（estimate 返回的 confirmation.token）。
 * 调用前先 flush，确保 baseRev 是最新的。
 */
export async function generate(op: DesignOperation, confirmedToken?: string, expectedProjectId = state.project?.id, expectedRev?: number): Promise<GenerateOutcome> {
  await flush();
  const p = state.project;
  if (!p || p.id !== expectedProjectId || state.opening) return { ok: false, error: { code: 'NO_PROJECT', message: '设计项目已切换', retryable: false } };
  if (expectedRev !== undefined && expectedRev !== p.rev) {
    const error = { code: 'CONFLICT', message: '项目内容已变更，请重新预估', retryable: true };
    set({ error: error.message });
    return { ok: false, error };
  }
  const r = confirmedToken === undefined ? await designApi().generate(p.id, op, p.rev) : await designApi().generate(p.id, op, p.rev, confirmedToken);
  if (!r.ok) {
    if (r.error.code !== PRICE_CONFIRMATION_REQUIRED) set({ error: r.error.message });
    return { ok: false, error: r.error };
  }
  const t: TaskInfo = { taskId: r.value.taskId, projectId: p.id, operation: op, kind: op.kind, status: 'running', started: [], cards: 0, cardIds: [], errors: [], ...taskTarget(op) };
  set({ tasks: { ...state.tasks, [t.taskId]: t } });
  return { ok: true, taskId: t.taskId };
}

function taskTarget(op: DesignOperation): Pick<TaskInfo, 'target'> {
  switch (op.kind) {
    case 'video-redo-shot':
    case 'video-render-shot':
      return { target: { cardId: op.cardId, shotId: op.shotId } };
    case 'video-compose':
      return { target: { cardId: op.cardId } };
    default:
      return {};
  }
}

/** 某张视频卡片（可选：某个镜头）上正在运行的任务 */
export function runningVideoTasks(tasks: Record<string, TaskInfo>, cardId: string, shotId?: string): TaskInfo[] {
  return Object.values(tasks).filter(
    (t) => t.status === 'running' && t.target?.cardId === cardId && (shotId === undefined || t.target.shotId === shotId),
  );
}

export async function cancelTask(taskId: string): Promise<void> {
  const r = await designApi().cancel(taskId);
  if (!r.ok) set({ error: r.error.message });
}

function updateTask(taskId: string, f: (t: TaskInfo) => Partial<TaskInfo>): void {
  const t = state.tasks[taskId];
  if (t) set({ tasks: { ...state.tasks, [taskId]: { ...t, ...f(t) } } });
}

const settled = (): boolean => !pending.length && !inflight;

export function onProgress(e: DesignProgress): void {
  if (e.type === 'workflow-progress') {
    set({ workflowRuns: { ...state.workflowRuns, [e.projectId]: e.run } });
    return;
  }
  if (e.type === 'started') updateTask(e.taskId, (t) => ({ started: [...t.started, e.route] }));
  else if (e.type === 'error') {
    updateTask(e.taskId, (t) => ({ errors: [...t.errors, e.error.message] }));
    if (state.project?.id === e.projectId) set({ error: e.route ? `${AGENT_LABELS[e.route.agent]}：${e.error.message}` : e.error.message });
  }
  else if (e.type === 'done') updateTask(e.taskId, (t) => ({ status: t.errors.length && !t.cards ? 'error' : 'done' }));
  else if (e.type === 'card' || e.type === 'image-card' || e.type === 'video-card' || e.type === 'slides-card' || e.type === 'brand-card') {
    updateTask(e.taskId, (t) => {
      const cardIds = [...new Set([...(t.cardIds ?? []), e.card.id])];
      return { cards: cardIds.length, cardIds };
    });
  }
  else if (e.type === 'video-progress') {
    updateTask(e.taskId, () => ({ video: { phase: e.phase, cardId: e.cardId, shotId: e.shotId, progress: e.progress } }));
  }

  const p = state.project;
  if (!p || p.id !== e.projectId) {
    if (e.type === 'done') void loadProjects();
    return;
  }
  if (e.type === 'card') {
    const has = p.cards.some((c) => c.id === e.card.id);
    const hasEdge = !e.edge || p.edges.some((x) => x.id === e.edge!.id);
    set({
      project: {
        ...p,
        // 本地没有未提交的修改时直接对齐版本号；否则保持旧版本，提交时走 CONFLICT 合并
        rev: settled() ? Math.max(p.rev, e.rev) : p.rev,
        cards: has ? p.cards : [...p.cards, e.card],
        edges: hasEdge ? p.edges : [...p.edges, e.edge!],
      },
    });
  } else if (e.type === 'image-card') {
    const has = p.cards.some((c) => c.id === e.card.id);
    const hasEdge = !e.edge || p.edges.some((x) => x.id === e.edge!.id);
    const assets = mergeAssets(p.assets, e.assets ?? []);
    set({
      project: {
        ...p,
        rev: settled() ? Math.max(p.rev, e.rev) : p.rev,
        cards: has ? p.cards : [...p.cards, e.card],
        edges: hasEdge ? p.edges : [...p.edges, e.edge!],
        assets,
      },
      library: mergeAssets(state.library ?? [], e.assets ?? []),
    });
  } else if (e.type === 'video-card') {
    // 分镜新卡片追加；重做 / 渲染 / 合成按 ID 替换整张卡片（后端已写盘）
    const i = p.cards.findIndex((c) => c.id === e.card.id);
    const cards = i < 0 ? [...p.cards, e.card] : p.cards.map((c, k) => (k === i ? e.card : c));
    set({
      project: { ...p, rev: settled() ? Math.max(p.rev, e.rev) : p.rev, cards, assets: mergeAssets(p.assets, e.assets ?? []) },
      library: mergeAssets(state.library ?? [], e.assets ?? []),
    });
  } else if (e.type === 'slides-card' || e.type === 'brand-card') {
    const i = p.cards.findIndex((c) => c.id === e.card.id);
    const cards = i < 0 ? [...p.cards, e.card] : p.cards.map((c, k) => k === i ? e.card : c);
    const edge = e.type === 'slides-card' ? e.edge : undefined;
    const edges = edge && !p.edges.some((x) => x.id === edge.id) ? [...p.edges, edge] : p.edges;
    const assets = e.type === 'brand-card' ? e.assets : [];
    set({
      project: { ...p, rev: settled() ? Math.max(p.rev, e.rev) : p.rev, cards, edges, assets: mergeAssets(p.assets, assets) },
      library: mergeAssets(state.library ?? [], assets),
    });
  } else if (e.type === 'review') {
    if (e.rev < p.rev) return;
    const cards = p.cards.map((c) => c.id === e.cardId && isReviewable(c) ? { ...c, reviews: e.reviews } : c);
    const next = { ...p, cards, rev: settled() ? Math.max(p.rev, e.rev) : p.rev };
    // 保存中的本地规格变更可能使同时到达的评审失效。保存后从主进程同步。
    if (settled()) set({ project: next });
    else void flush().then(() => refreshProject(p.id));
  } else if (e.type === 'brief') {
    // 简报与模拟数据一起生成，事件里只有简报：空闲时重新打开以取得模拟数据
    if (settled()) void refreshProject(p.id);
    else void flush().then(() => refreshProject(p.id));
    set({ project: hideStaleReviews(p, { ...p, brief: e.brief, rev: settled() ? Math.max(p.rev, e.rev) : p.rev }) });
  }
}

async function refreshProject(id: string): Promise<void> {
  if (state.project?.id !== id || !settled()) return;
  const r = await designApi().open(id);
  if (r.ok && state.project?.id === id && settled() && r.value.rev >= state.project.rev) set({ project: r.value });
}
