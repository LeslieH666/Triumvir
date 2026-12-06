import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QueuedMessage, RunDetail, RunEvent, RunKind, RunSummary } from '@shared/types';
import { deriveChat, type ChatDerived } from './deriveChat';

/** 待回填输入框的 queue-restored（每条事件只回填一次） */
export interface RestoreSignal {
  id: string;
  runId: string;
  items: QueuedMessage[];
  reason: string;
}

export interface RunView {
  viewRunId: string | null;
  events: RunEvent[];
  summary?: RunSummary;
  derived: ChatDerived;
  kind: RunKind | null;
  /** 该运行的工作区（新对话时为 undefined） */
  workspace?: string;
  runActive: boolean;
  busy: boolean;
  restore: RestoreSignal | null;
  selectRun(id: string | null): void;
  /** 分页：已加载片段在 events.jsonl 中的起始下标；>0 表示还有更早的事件 */
  startIndex: number;
  hasOlder: boolean;
  loadingOlder: boolean;
  /** 加载更早的一页（滚动到顶部时调用）；返回加载到的条数 */
  loadOlder(): Promise<number>;
}

const same = (a: RunEvent, b: RunEvent): boolean => a.ts === b.ts && a.type === b.type && JSON.stringify(a) === JSON.stringify(b);

/** 合并加载到的历史事件与加载期间实时收到的事件（去重，保持时间顺序） */
export function mergeEvents(fetched: RunEvent[], live: RunEvent[]): RunEvent[] {
  const lastTs = fetched.length ? fetched[fetched.length - 1].ts : -Infinity;
  const extra = live.filter((e) => e.ts > lastTs || !fetched.some((f) => same(f, e)));
  return [...fetched, ...extra];
}

const CONSUMED_KEY = 'restoredQueues';
const CONSUMED_MAX = 200;

/** 已回填过的 queue-restored（按 runId+ts 记忆，持久化以覆盖 App 重启后补写的退回事件） */
export const consumedRestores = {
  read(): string[] {
    try {
      const v = JSON.parse(localStorage.getItem(CONSUMED_KEY) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  },
  /** 记下并返回是否为首次 */
  consume(id: string): boolean {
    const list = this.read();
    if (list.includes(id)) return false;
    localStorage.setItem(CONSUMED_KEY, JSON.stringify([...list, id].slice(-CONSUMED_MAX)));
    return true;
  },
};

export const restoreId = (runId: string, ts: number): string => `${runId}-${ts}`;

/**
 * 加载历史时找出仍待回填的退回：取最后一条 queue-restored，且之后用户没有再发过消息
 * （之后发过说明已处理，或是早于本功能的旧事件）。
 */
export function pendingRestore(runId: string, events: RunEvent[]): RestoreSignal | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'user-message' || e.type === 'queue-added' || e.type === 'queue-flushed') return null;
    if (e.type === 'queue-restored') {
      return e.items.length ? { id: restoreId(runId, e.ts), runId, items: e.items, reason: e.reason } : null;
    }
  }
  return null;
}

/**
 * 当前查看的运行：加载历史事件、接收实时事件、切回时补齐加载期间漏掉的事件，
 * 并用 deriveChat 推导出节点状态、排队消息等。
 */
export function useRunView({ runs, onRunStarted }: { runs: RunSummary[]; onRunStarted?(kind: RunKind): void }): RunView {
  const [viewRunId, setViewRunId] = useState<string | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [restore, setRestore] = useState<RestoreSignal | null>(null);
  const [startIndex, setStartIndex] = useState(0);
  const [nodeRecords, setNodeRecords] = useState<RunDetail['nodes'] | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const viewRunRef = useRef<string | null>(null);
  /** 同步记录起始下标与是否正在加载更早事件，防止滚动事件重复触发 */
  const pageRef = useRef({ startIndex: 0, loading: false });
  /** 正在加载历史时，实时事件先缓存在这里 */
  const loadingBuf = useRef<RunEvent[] | null>(null);
  const startedCb = useRef(onRunStarted);
  startedCb.current = onRunStarted;

  const selectRun = useCallback((id: string | null) => {
    viewRunRef.current = id;
    setViewRunId(id);
    setEvents([]);
    setRestore(null);
    setStartIndex(0);
    setNodeRecords(undefined);
    setLoadingOlder(false);
    pageRef.current = { startIndex: 0, loading: false };
    loadingBuf.current = null;
    if (!id) return;
    loadingBuf.current = [];
    const done = (fetched: RunEvent[], start = 0): void => {
      if (viewRunRef.current !== id) return;
      const buf = loadingBuf.current ?? [];
      loadingBuf.current = null;
      const merged = mergeEvents(fetched, buf);
      pageRef.current = { startIndex: start, loading: false };
      setStartIndex(start);
      setEvents(merged);
      const r = pendingRestore(id, merged);
      if (r && consumedRestores.consume(r.id)) setRestore(r);
    };
    // 加载失败时也要结束缓存，否则之后的实时事件会一直被积压
    // 默认只取最后一页（500 条），更早的滚动到顶部再加载
    window.hub.runsGet(id).then(
      (d) => {
        if (viewRunRef.current === id) setNodeRecords(d?.nodes);
        done(d?.events ?? [], d?.startIndex ?? 0);
      },
      () => done([]),
    );
  }, []);

  const loadOlder = useCallback(async (): Promise<number> => {
    const id = viewRunRef.current;
    const page = pageRef.current;
    if (!id || page.loading || page.startIndex <= 0 || loadingBuf.current) return 0;
    const before = page.startIndex;
    pageRef.current = { ...page, loading: true };
    setLoadingOlder(true);
    try {
      const d = await window.hub.runsGet(id, { before });
      if (viewRunRef.current !== id) return 0;
      const older = d?.events ?? [];
      // 片段应当在 before 之前结束；万一与已加载部分重叠（如主进程重建了索引），按内容去重
      const next = d ? Math.max(0, Math.min(d.startIndex, before)) : before;
      setEvents((list) => [...older.filter((e) => !list.some((x) => same(x, e))), ...list]);
      pageRef.current = { startIndex: next, loading: false };
      setStartIndex(next);
      return older.length;
    } catch {
      pageRef.current = { ...pageRef.current, loading: false };
      return 0;
    } finally {
      if (viewRunRef.current === id) setLoadingOlder(false);
    }
  }, []);

  // 实时事件：新运行自动成为当前查看对象；其它运行的事件只更新历史列表（由 runs:changed 推送）
  useEffect(
    () =>
      window.hub.onRunEvent((ev) => {
        if (ev.type === 'run-started') {
          startedCb.current?.(ev.kind);
          viewRunRef.current = ev.runId;
          loadingBuf.current = null;
          pageRef.current = { startIndex: 0, loading: false };
          setStartIndex(0);
          setViewRunId(ev.runId);
          setEvents([ev]);
          return;
        }
        if (ev.runId !== viewRunRef.current) return;
        // 加载历史期间到达的退回事件随历史一起处理，避免重复
        if (ev.type === 'queue-restored' && ev.items.length && !loadingBuf.current) {
          const id = restoreId(ev.runId, ev.ts);
          if (consumedRestores.consume(id)) setRestore({ id, runId: ev.runId, items: ev.items, reason: ev.reason });
        }
        if (loadingBuf.current) loadingBuf.current.push(ev);
        else setEvents((list) => [...list, ev]);
      }),
    [],
  );

  const summary = runs.find((r) => r.id === viewRunId);
  const ended = summary !== undefined && summary.status !== 'running';
  const partial = startIndex > 0;
  const derived = useMemo(
    () => deriveChat(events, { ended, kind: summary?.kind, partial, nodes: partial ? nodeRecords : undefined }),
    [events, ended, summary?.kind, partial, nodeRecords],
  );
  const runActive = summary?.status === 'running';
  const busy = runActive || Object.values(derived.nodeStates).some((s) => s === 'running');

  return {
    viewRunId,
    events,
    summary,
    derived,
    kind: derived.kind,
    workspace: derived.workspace ?? summary?.workspace,
    runActive,
    busy,
    restore,
    selectRun,
    startIndex,
    hasOlder: startIndex > 0,
    loadingOlder,
    loadOlder,
  };
}
