import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { RunDetail, RunEvent, RunSummary, RunsGetOptions } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { useRunView } from './useRunView';

const text = (i: number): RunEvent => ({ type: 'node-event', nodeId: 'lead', event: { kind: 'text', text: `m${i}` }, runId: 'r', ts: 1000 + i });
const ALL = Array.from({ length: 1200 }, (_, i) => text(i));
const summary: RunSummary = {
  id: 'r',
  kind: 'chat',
  title: 't',
  workflowName: '对话',
  status: 'done',
  startedAt: 0,
  updatedAt: 0,
  agents: ['claude'],
  workspace: '/ws/proj',
};

/** 模拟主进程分页：默认最后 500 条，before 取更早的 */
function page(opts?: RunsGetOptions): RunDetail {
  const end = opts?.before ?? ALL.length;
  const start = Math.max(0, end - (opts?.limit ?? 500));
  return { summary, nodes: {}, events: ALL.slice(start, end), startIndex: start, totalEvents: ALL.length };
}

const texts = (evs: RunEvent[]): string[] => evs.map((e) => (e.type === 'node-event' && e.event.kind === 'text' ? e.event.text : e.type));

describe('useRunView 分页', () => {
  let emit: (ev: RunEvent) => void = () => undefined;
  beforeEach(() => {
    installHubMock({
      onRunEvent: vi.fn((cb: (ev: RunEvent) => void) => ((emit = cb), () => undefined)),
    });
  });

  it('默认加载最后 500 条；加载期间的实时事件去重；向上加载更早并保持顺序', async () => {
    let resolveFirst: (d: RunDetail) => void = () => undefined;
    const runsGet = vi.fn((_id: string, opts?: RunsGetOptions) =>
      opts?.before === undefined ? new Promise<RunDetail>((r) => (resolveFirst = r)) : Promise.resolve(page(opts)),
    );
    window.hub.runsGet = runsGet as typeof window.hub.runsGet;
    const { result } = renderHook(() => useRunView({ runs: [summary] }));

    act(() => result.current.selectRun('r'));
    // 加载期间：一条已持久化（会出现在结果里），一条新的
    act(() => {
      emit(ALL[1199]);
      emit(text(1200));
    });
    await act(async () => resolveFirst(page()));
    expect(result.current.startIndex).toBe(700);
    expect(result.current.hasOlder).toBe(true);
    expect(result.current.events).toHaveLength(501);
    expect(texts(result.current.events).slice(-2)).toEqual(['m1199', 'm1200']);
    // 片段里没有 run-started：工作区从 summary 取
    expect(result.current.workspace).toBe('/ws/proj');

    // 加载完成后的实时事件直接追加一次
    act(() => emit(text(1201)));
    expect(texts(result.current.events).filter((x) => x === 'm1201')).toHaveLength(1);

    await act(async () => void (await result.current.loadOlder()));
    expect(runsGet).toHaveBeenLastCalledWith('r', { before: 700 });
    expect(result.current.startIndex).toBe(200);
    expect(texts(result.current.events)[0]).toBe('m200');

    await act(async () => void (await result.current.loadOlder()));
    expect(result.current.startIndex).toBe(0);
    expect(result.current.hasOlder).toBe(false);
    expect(result.current.events).toHaveLength(1202);
    expect(texts(result.current.events).slice(0, 2)).toEqual(['m0', 'm1']);
    // 到头后不再请求
    const calls = runsGet.mock.calls.length;
    await act(async () => void (await result.current.loadOlder()));
    expect(runsGet.mock.calls.length).toBe(calls);
  });

  it('并发触发只请求一次；切换对话后丢弃迟到的旧页', async () => {
    let resolveOlder: (d: RunDetail) => void = () => undefined;
    const runsGet = vi.fn((_id: string, opts?: RunsGetOptions) =>
      opts?.before === undefined ? Promise.resolve(page()) : new Promise<RunDetail>((r) => (resolveOlder = r)),
    );
    window.hub.runsGet = runsGet as typeof window.hub.runsGet;
    const { result } = renderHook(() => useRunView({ runs: [summary] }));
    act(() => result.current.selectRun('r'));
    await waitFor(() => expect(result.current.startIndex).toBe(700));

    let p1: Promise<number> = Promise.resolve(0);
    act(() => {
      p1 = result.current.loadOlder();
      void result.current.loadOlder();
    });
    expect(runsGet.mock.calls.filter((c) => c[1]?.before !== undefined)).toHaveLength(1);

    act(() => result.current.selectRun(null));
    await act(async () => {
      resolveOlder(page({ before: 700 }));
      await p1;
    });
    expect(result.current.events).toEqual([]);
  });
});
