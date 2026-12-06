import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@shared/types';
import { mergeEvents } from './useRunView';

const e = (ts: number, text: string): RunEvent => ({ type: 'node-event', nodeId: 'lead', event: { kind: 'text', text }, runId: 'r', ts });

describe('mergeEvents', () => {
  it('补齐加载期间收到的事件并去重', () => {
    const fetched = [e(1, 'a'), e(2, 'b')];
    const live = [e(2, 'b'), e(3, 'c')];
    expect(mergeEvents(fetched, live).map((x) => (x.type === 'node-event' && x.event.kind === 'text' ? x.event.text : ''))).toEqual(['a', 'b', 'c']);
  });
});

import { beforeEach } from 'vitest';
import { consumedRestores, pendingRestore } from './useRunView';
import type { RunEventBody } from '@shared/types';

const at = (ts: number, body: RunEventBody): RunEvent => ({ ...body, runId: 'r', ts }) as RunEvent;
const item = { id: 'q1', text: '补充', intent: 'supplement' as const, ts: 1 };

describe('排队退回只回填一次', () => {
  beforeEach(() => localStorage.clear());

  it('历史中最后一条 queue-restored 之后没有新消息时需要回填', () => {
    const r = pendingRestore('r', [at(1, { type: 'queue-added', item }), at(5, { type: 'queue-restored', items: [item], reason: '应用重启' })]);
    expect(r).toMatchObject({ id: 'r-5', reason: '应用重启' });
  });

  it('之后用户又发过消息则不回填', () => {
    const r = pendingRestore('r', [
      at(5, { type: 'queue-restored', items: [item], reason: '已取消' }),
      at(6, { type: 'user-message', nodeId: 'lead', text: '新的' }),
    ]);
    expect(r).toBeNull();
  });

  it('同一事件（runId+ts）只消费一次，持久保存', () => {
    expect(consumedRestores.consume('r-5')).toBe(true);
    expect(consumedRestores.consume('r-5')).toBe(false);
    expect(consumedRestores.read()).toEqual(['r-5']);
  });
});
