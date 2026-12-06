import { describe, expect, it } from 'vitest';
import type { QueuedMessage, RunEvent, RunEventBody, Workflow } from '@shared/types';
import { deriveChat, failReasonText } from './deriveChat';

const wf: Workflow = {
  id: 'chat',
  name: '对话',
  workspace: '/tmp/ws',
  nodes: [{ id: 'lead', type: 'agent', position: { x: 0, y: 0 }, data: { title: '总负责人', agent: 'claude' } }],
  edges: [],
};

let t = 1000;
const ev = (body: RunEventBody): RunEvent => ({ ...body, runId: 'r1', ts: t++ }) as RunEvent;
const q = (id: string, text: string, intent: QueuedMessage['intent'] = 'supplement'): QueuedMessage => ({ id, text, intent, ts: t++ });
const start = (): RunEvent => ev({ type: 'run-started', title: 't', workflow: wf, kind: 'chat' });

describe('deriveChat', () => {
  it('推导排队消息：新增、修改、撤回', () => {
    const d = deriveChat([
      start(),
      ev({ type: 'queue-added', item: q('a', '补充一') }),
      ev({ type: 'queue-added', item: q('b', '纠正二', 'correction') }),
      ev({ type: 'queue-added', item: q('c', '补充三') }),
      ev({ type: 'queue-updated', item: { ...q('a', '补充一（改）'), ts: 1 } }),
      ev({ type: 'queue-removed', id: 'c' }),
    ]);
    expect(d.queue.map((x) => x.text)).toEqual(['补充一（改）', '纠正二']);
    expect(d.queue[1].intent).toBe('correction');
    expect(d.workspace).toBe('/tmp/ws');
    expect(d.kind).toBe('chat');
  });

  it('queue-flushed 清空已合并的消息并提示；queue-restored 清空并记录原因', () => {
    const flushed = deriveChat([
      start(),
      ev({ type: 'queue-added', item: q('a', '一') }),
      ev({ type: 'queue-added', item: q('b', '二') }),
      ev({ type: 'queue-flushed', ids: ['a', 'b'] }),
    ]);
    expect(flushed.queue).toEqual([]);
    expect(flushed.items.some((i) => i.kind === 'notice' && i.text.includes('2 条'))).toBe(true);

    const items = [q('x', '三')];
    const restored = deriveChat([
      start(),
      ev({ type: 'queue-added', item: items[0] }),
      ev({ type: 'run-finished', ok: false, error: '已取消' }),
      ev({ type: 'queue-restored', items, reason: '本轮被取消' }),
    ]);
    expect(restored.queue).toEqual([]);
    expect(restored.lastRestored?.reason).toBe('本轮被取消');
    expect(restored.lastRestored?.items[0].text).toBe('三');
  });

  it('task-result 挂到该节点最近一次的失败标记上', () => {
    const d = deriveChat([
      start(),
      ev({ type: 'node-started', nodeId: 'task-1', title: '登录页', nodeType: 'agent', agent: 'antigravity', prompt: '做登录页' }),
      ev({ type: 'node-state', nodeId: 'task-1', state: 'running' }),
      ev({ type: 'node-state', nodeId: 'task-1', state: 'failed' }),
      ev({ type: 'task-result', nodeId: 'task-1', ok: false, reason: 'quota', resetsAt: Date.UTC(2026, 0, 1, 6, 30) }),
    ]);
    const end = d.items.find((i) => i.kind === 'node-end');
    expect(end?.kind === 'node-end' && end.result?.reason).toBe('quota');
    expect(d.taskResults['task-1'].ok).toBe(false);
    expect(d.nodeStates['task-1']).toBe('failed');
    expect(failReasonText(d.taskResults['task-1'])).toMatch(/额度已用完，.+重置/);
  });

  it('过期的权限请求显示为已失效，且不再算作待处理', () => {
    const d = deriveChat([
      start(),
      ev({ type: 'permission-request', nodeId: 'lead', requestId: 'p1', tool: 'Bash', detail: 'rm -rf dist' }),
      ev({ type: 'permission-request', nodeId: 'lead', requestId: 'p2', tool: 'Bash', detail: 'ls' }),
      ev({ type: 'permission-result', requestId: 'p1', allow: false, expired: true }),
    ]);
    const p1 = d.items.find((i) => i.kind === 'permission' && i.requestId === 'p1');
    expect(p1?.kind === 'permission' && p1.outcome).toBe('expired');
    expect(d.permissions.p1).toBe('expired');
    expect(d.pendingPermissions.map((p) => p.requestId)).toEqual(['p2']);
  });

  it('运行已结束时，仍在运行的节点显示为已中断', () => {
    const events = [start(), ev({ type: 'node-state', nodeId: 'lead', state: 'running' })];
    expect(deriveChat(events).nodeStates.lead).toBe('running');
    expect(deriveChat(events, { ended: true }).nodeStates.lead).toBe('interrupted');
  });

  it('临时分工：记录统筹与不可用成员，重复的临时分工仍显示', () => {
    const roles = { frontend: 'claude', backend: 'codex', review: 'claude' } as const;
    const d = deriveChat([
      start(),
      ev({ type: 'roles-assigned', roles, source: 'fallback', note: 'Gemini 未运行', unavailable: { antigravity: 'not-running' } }),
      ev({ type: 'roles-assigned', roles, source: 'fallback', note: 'Gemini 未运行', unavailable: { antigravity: 'not-running' } }),
      ev({ type: 'roles-assigned', roles, source: 'manual' }),
    ]);
    expect(d.unavailable).toEqual({});
    expect(d.lead).toBe('claude');
    expect(d.items.filter((i) => i.kind === 'roles').length).toBe(2);

    const codexLead = deriveChat([
      start(),
      ev({ type: 'roles-assigned', roles: { frontend: 'codex', backend: 'codex', review: 'codex' }, source: 'fallback', lead: 'codex', unavailable: { claude: 'not-logged-in' } }),
    ]);
    expect(codexLead.lead).toBe('codex');
    expect(codexLead.unavailable.claude).toBe('not-logged-in');
  });

  it('用户消息带附件', () => {
    const att = { name: 'a.png', path: '.triumvir/attachments/r1/1-a.png', mime: 'image/png', size: 10 };
    const d = deriveChat([start(), ev({ type: 'user-message', nodeId: 'lead', text: '看图', attachments: [att] })]);
    const u = d.items.find((i) => i.kind === 'user');
    expect(u?.kind === 'user' && u.attachments).toEqual([att]);
  });
});

describe('deriveChat：统筹', () => {
  it('Codex 接任后分派与统筹头像按本轮统筹显示', () => {
    const d = deriveChat([
      start(),
      ev({ type: 'roles-assigned', roles: { frontend: 'codex', backend: 'codex', review: 'antigravity' }, source: 'fallback', lead: 'codex' }),
      ev({ type: 'node-started', nodeId: 'task-1', title: '前端', nodeType: 'agent', agent: 'antigravity', prompt: '做页面' }),
    ]);
    expect(d.nodes.lead.agent).toBe('codex');
    const dispatch = d.items.find((i) => i.kind === 'dispatch');
    expect(dispatch?.kind === 'dispatch' && dispatch.by).toBe('codex');
  });
});

import type { TurnCheckpoint } from '@shared/types';

const cp = (turn: number): RunEvent =>
  ev({
    type: 'checkpoint',
    checkpoint: { turn, eventIndex: 0, ts: t, leadAgent: 'claude', contextVersions: {}, files: { state: 'ok' } } as TurnCheckpoint,
  });
const msg = (text: string): RunEvent => ev({ type: 'user-message', nodeId: 'lead', text });
const turnsOf = (d: ReturnType<typeof deriveChat>): (number | undefined)[] =>
  d.items.flatMap((i) => (i.kind === 'user' ? [i.turn] : []));

describe('deriveChat · 轮次、分支与分页（W2）', () => {
  it('完整历史：按发给统筹的消息计轮；检查点不显示', () => {
    const d = deriveChat([start(), msg('一'), msg('二'), cp(3), msg('三')]);
    expect(turnsOf(d)).toEqual([1, 2, 3]);
    expect(d.turns).toBe(3);
    expect(d.checkpoints[3]).toBeTruthy();
    expect(d.items.some((i) => i.kind === 'notice' || i.kind === 'divider' && i.text.includes('检查点'))).toBe(false);
  });

  it('分页片段没有 run-started：有检查点用检查点轮号，没有则不猜；工作区与统筹节点有兜底', () => {
    const d = deriveChat([msg('前一轮的追问'), cp(7), msg('第七轮'), ev({ type: 'node-event', nodeId: 'lead', event: { kind: 'text', text: '好的' } })], {
      kind: 'chat',
      partial: true,
    });
    expect(turnsOf(d)).toEqual([undefined, 7]);
    expect(d.workspace).toBeUndefined();
    expect(d.nodes.lead).toMatchObject({ title: '统筹', agent: 'claude' });
    expect(d.items.some((i) => i.kind === 'divider')).toBe(false);
  });

  it('旧事件里 lead 的标题「总负责人」一律显示为「统筹」；缺 agent 时用本轮统筹兜底', () => {
    const legacy: Workflow = { ...wf, nodes: [{ id: 'lead', type: 'agent', position: { x: 0, y: 0 }, data: { title: '总负责人' } }] };
    const d = deriveChat([ev({ type: 'run-started', title: 't', workflow: legacy, kind: 'chat' }), msg('你好')]);
    expect(d.nodes.lead).toMatchObject({ title: '统筹', agent: 'claude' });
  });

  it('branch-created 显示为分支起点，session-recovered 显示提示', () => {
    const d = deriveChat([
      start(),
      cp(1),
      msg('一'),
      ev({ type: 'branch-created', parentRunId: 'p1', keepTurns: 1, filesRestored: true }),
      cp(2),
      msg('二（编辑后）'),
      ev({ type: 'session-recovered', nodeId: 'lead', agent: 'codex', reason: 'thread 不存在' }),
    ]);
    expect(d.branch).toEqual({ parentRunId: 'p1', keepTurns: 1, filesRestored: true });
    expect(d.items.find((i) => i.kind === 'branch')).toMatchObject({ parentRunId: 'p1', keepTurns: 1 });
    expect(turnsOf(d)).toEqual([1, 2]);
    const n = d.items.find((i) => i.kind === 'notice');
    expect(n).toMatchObject({ tone: 'warn' });
    expect(n?.kind === 'notice' && n.text).toContain('Codex 的原会话无法继续');
  });

  it('工作流里的追问不计轮', () => {
    const d = deriveChat([ev({ type: 'run-started', title: 't', workflow: wf, kind: 'workflow' }), ev({ type: 'user-message', nodeId: 'n1', text: '追问' })]);
    expect(turnsOf(d)).toEqual([undefined]);
  });
});

describe('分页片段中的成员节点', () => {
  it('缺少 node-started 时不凭空生成无名节点，并用主进程节点记录补全', () => {
    const events = [
      { type: 'node-event', nodeId: 'task-7', ts: 1, event: { kind: 'session', sessionId: 's1' } },
      { type: 'node-event', nodeId: 'task-7', ts: 2, event: { kind: 'done', output: 'ok', sessionId: 's1' } },
    ] as unknown as RunEvent[];
    const bare = deriveChat(events, { kind: 'chat', partial: true });
    expect(bare.nodes['task-7']).toBeUndefined();
    const seeded = deriveChat(events, {
      kind: 'chat',
      partial: true,
      nodes: { 'task-7': { title: 'W3 后端', agent: 'antigravity' } },
    });
    expect(seeded.nodes['task-7']).toMatchObject({ title: 'W3 后端', agent: 'antigravity', sessionId: 's1' });
  });
});
