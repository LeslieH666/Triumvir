import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ROLES,
  type AgentEvent,
  type AgentId,
  type Availability,
  type AvailabilityMap,
  type QuotaMap,
  type RunEvent,
  type TaskSpec,
} from '@shared/types';
import { adapters } from '../agents/registry';
import type { RunContext } from '../agents/types';
import { ContextHub } from '../context/store';
import { RunStore } from '../runs/store';
import { WorkflowEngine, type EnginePolicy } from './engine';
import type { TeamDeps } from './lead';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'triumvir-engine-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function availMap(states: Record<AgentId, Availability>): AvailabilityMap {
  return {
    claude: { agent: 'claude', state: states.claude },
    codex: { agent: 'codex', state: states.codex },
    antigravity: { agent: 'antigravity', state: states.antigravity },
  };
}

function okQuota(fiveHourPercent = 10): QuotaMap {
  return {
    claude: { agent: 'claude', ok: true, fiveHour: { usedPercent: fiveHourPercent }, fetchedAt: Date.now() },
    codex: { agent: 'codex', ok: true, fiveHour: { usedPercent: fiveHourPercent }, fetchedAt: Date.now() },
    antigravity: { agent: 'antigravity', ok: true, fiveHour: { usedPercent: fiveHourPercent }, fetchedAt: Date.now() },
  };
}

function createHarness(opts?: {
  availability?: () => Promise<AvailabilityMap>;
  quota?: () => Promise<QuotaMap>;
}) {
  const root = makeDir();
  const ws = makeDir();
  const runs = new RunStore(join(root, 'runs'));
  const hub = new ContextHub(join(root, 'context.json'), join(root, 'context'));
  const teams = new Map<string, TeamDeps>();
  const events: RunEvent[] = [];

  const policy: EnginePolicy = {
    model: async () => ({}),
    permissionMode: () => 'full',
    roles: () => ({ mode: 'auto', manual: { ...DEFAULT_ROLES } }),
    projectRoles: () => undefined,
    setProjectRoles: () => undefined,
    contextFor: (runId) => hub.scope(runId),
    projectContextFor: () => hub.scope('project-test'),
    dropContext: (scope) => hub.drop(scope),
    availability: opts?.availability ?? (async () => availMap({ claude: 'ready', codex: 'ready', antigravity: 'ready' })),
    quota: opts?.quota ?? (async () => okQuota(20)),
    leadMcpUrl: (r) => `http://127.0.0.1:1/mcp/lead/${r}`,
    teamMcpUrl: (r) => `http://127.0.0.1:1/mcp/team/${r}/team`,
    taskMcpUrl: (r, t) => `http://127.0.0.1:1/mcp/task/${r}/${t}`,
    readOnlyMcpUrl: (s) => `http://127.0.0.1:1/mcp/ro/${s}`,
    registerTeam: (r, d) => teams.set(r, d),
    unregisterTeam: (r) => teams.delete(r),
    setTaskMeta: (r, t, m) => runs.setTaskMeta(r, t, m),
    handoffSummary: (r) => runs.handoffSummary(r),
  };

  const engine = new WorkflowEngine(hub.scope(), () => 'http://127.0.0.1:1/mcp/master', (r) => runs.chatInfo(r), policy);
  engine.on('event', (ev: RunEvent) => {
    runs.record(ev);
    events.push(ev);
  });

  return { root, ws, runs, hub, teams, events, engine };
}

function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      if (pred()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('WorkflowEngine 并发控制、锁、交接与返工互斥（评审 #2/#3/#6/#7/#8/#9）', () => {
  it('并发 chatSend 不会重叠启动；查额度后重读队列且先写 user-message 再发 queue-flushed（评审 #2/#6）', async () => {
    let releaseQuota!: (q: QuotaMap) => void;
    let quotaCalls = 0;
    const h = createHarness({
      quota: () => {
        quotaCalls++;
        if (quotaCalls === 1) {
          return new Promise<QuotaMap>((resolve) => {
            releaseQuota = resolve;
          });
        }
        return Promise.resolve(okQuota(20));
      },
    });

    const promptsSeen: string[] = [];
    let releaseTurn1!: () => void;
    let turnCount = 0;

    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      promptsSeen.push(task.prompt);
      const myTurn = ++turnCount;
      yield { kind: 'session', sessionId: 'claude-s1' };
      if (myTurn === 1) {
        await new Promise<void>((r) => {
          releaseTurn1 = r;
        });
      }
      yield { kind: 'done', output: `reply-${myTurn}`, sessionId: 'claude-s1' };
    });

    const runId = await h.engine.startChat(h.ws, '第一条消息');
    await waitFor(() => !!releaseTurn1);

    // 同一轮运行中并发两条 chatSend：全部排队，不重叠
    const [r1, r2] = await Promise.all([
      h.engine.chatSend(runId, '补充 A', { intent: 'supplement' }),
      h.engine.chatSend(runId, '补充 B', { intent: 'correction', roleOverride: { backend: 'antigravity' } }),
    ]);
    expect(r1.status).toBe('queued');
    expect(r2.status).toBe('queued');

    // 放行第一轮：进入查额度阶段（仍持有轮次所有权与锁）
    releaseTurn1();
    await waitFor(() => !!releaseQuota);

    // 在查额度期间撤回 A、修改 B
    if (r1.status === 'queued') h.engine.queueWithdraw(runId, r1.item.id);
    if (r2.status === 'queued') h.engine.queueEdit(runId, r2.item.id, '修改后的 B');

    // 放行额度查询：应重读队列，只执行“修改后的 B”
    releaseQuota(okQuota(20));
    await waitFor(() => promptsSeen.length === 2);
    await waitFor(() => !h.engine.isBusy(runId));

    expect(promptsSeen[1]).toContain('修改后的 B');
    expect(promptsSeen[1]).not.toContain('补充 A');

    // 验证队列消费顺序：先落盘下一轮 user-message，再发 queue-flushed
    const userIdx = h.events.findIndex((e) => e.type === 'user-message' && e.text.includes('修改后的 B'));
    const flushIdx = h.events.findIndex((e) => e.type === 'queue-flushed');
    expect(userIdx).toBeGreaterThan(-1);
    expect(flushIdx).toBeGreaterThan(userIdx);

    // 空闲时并发两次 chatSend：一次 started，另一次 queued（绝不重叠启动）
    let releaseTurn3!: () => void;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      promptsSeen.push(task.prompt);
      if (promptsSeen.length === 3) {
        await new Promise<void>((r) => {
          releaseTurn3 = r;
        });
      }
      yield { kind: 'done', output: 'ok', sessionId: 'claude-s1' };
    });

    const [c1, c2] = await Promise.all([
      h.engine.chatSend(runId, '并发 1'),
      h.engine.chatSend(runId, '并发 2'),
    ]);
    expect([c1.status, c2.status].sort()).toEqual(['queued', 'started']);
    await waitFor(() => !!releaseTurn3);
    releaseTurn3();
    await waitFor(() => !h.engine.isBusy(runId));
  });

  it('并发 continue_task 预占互斥且返工上限 3 次不可越界（评审 #7）', async () => {
    let availDelay = 0;
    const h = createHarness({
      availability: async () => {
        if (availDelay > 0) await new Promise((r) => setTimeout(r, availDelay));
        return availMap({ claude: 'ready', codex: 'ready', antigravity: 'ready' });
      },
    });

    let releaseCodex!: () => void;
    let codexCalls = 0;
    vi.spyOn(adapters.codex, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      const idx = ++codexCalls;
      yield { kind: 'session', sessionId: 'codex-t1' };
      if (idx === 2) {
        await new Promise<void>((r) => {
          releaseCodex = r;
        });
      }
      yield { kind: 'done', output: `codex-${idx}`, sessionId: 'codex-t1' };
    });

    let leadDone!: () => void;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      await new Promise<void>((r) => {
        leadDone = r;
      });
      yield { kind: 'done', output: 'lead-ok', sessionId: 'claude-s1' };
    });

    const runId = await h.engine.startChat(h.ws, '启动任务');
    await waitFor(() => h.teams.has(runId));
    const team = h.teams.get(runId)!;

    // 1. 首次分派 task-1
    const [initial] = await team.delegate([{ agent: 'codex', title: '后端', role: 'backend', instructions: '写 API' }]);
    expect(initial.ok).toBe(true);
    expect(initial.taskId).toBe('task-1');

    // 2. 慢 availability 下并发两次 continue_task(task-1)：后一次立刻 busy，不重叠也不重复计返工
    availDelay = 30;
    const p1 = team.continueTask('task-1', '返工 1');
    const p2 = team.continueTask('task-1', '并发返工');
    const res2 = await p2;
    expect(res2.ok).toBe(false);
    expect(res2.reason).toBe('busy');

    await waitFor(() => !!releaseCodex);
    releaseCodex();
    const res1 = await p1;
    expect(res1.ok).toBe(true);

    // 3. 再返工 2 次达到上限 3 次，第 4 次触发 rework-limit
    availDelay = 0;
    expect((await team.continueTask('task-1', '返工 2')).ok).toBe(true);
    expect((await team.continueTask('task-1', '返工 3')).ok).toBe(true);
    const over = await team.continueTask('task-1', '返工 4');
    expect(over.ok).toBe(false);
    expect(over.reason).toBe('rework-limit');

    leadDone();
    await waitFor(() => !h.engine.isBusy(runId));
  });

  it('realpath 工作区锁阻止符号链接别名并发启动对话或工作流（评审 #3）', async () => {
    const h = createHarness();
    const linkParent = makeDir();
    const wsLink = join(linkParent, 'ws-alias');
    symlinkSync(h.ws, wsLink);

    let releaseLead!: () => void;
    let calls = 0;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      if (++calls === 1) {
        await new Promise<void>((r) => {
          releaseLead = r;
        });
      }
      yield { kind: 'done', output: 'done' };
    });

    const runId = await h.engine.startChat(h.ws, '主任务');
    await waitFor(() => !!releaseLead);

    await expect(h.engine.startChat(wsLink, '别名任务')).rejects.toThrow(/此工作区有任务正在运行/);
    expect(() =>
      h.engine.start({ id: 'wf1', name: 'WF', workspace: wsLink, nodes: [], edges: [] }),
    ).toThrow(/此工作区有任务正在运行/);

    releaseLead();
    await waitFor(() => !h.engine.isBusy(runId));

    // 释放后可正常启动
    const runId2 = await h.engine.startChat(wsLink, '后续任务');
    await waitFor(() => !h.engine.isBusy(runId2));
  });

  it('Claude 切 Codex 失败重启后不误用 Claude 会话，且 Codex 首轮收到交接摘要（评审 #8）', async () => {
    let claudeState: Availability = 'ready';
    const h = createHarness({
      availability: async () => availMap({ claude: claudeState, codex: 'ready', antigravity: 'ready' }),
    });

    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      yield { kind: 'session', sessionId: 'claude-sess-1' };
      yield { kind: 'done', output: '已完成初版设计', sessionId: 'claude-sess-1' };
    });

    const runId = await h.engine.startChat(h.ws, '做个计算器');
    await waitFor(() => !h.engine.isBusy(runId));
    expect(h.runs.chatInfo(runId)?.leadSessions.claude).toBe('claude-sess-1');

    // Claude 不可用，切到 Codex 且 Codex 在发出 session 前失败
    claudeState = 'not-logged-in';
    const codexTasks: TaskSpec[] = [];
    vi.spyOn(adapters.codex, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      codexTasks.push(task);
      if (codexTasks.length === 1) throw new Error('network glitch');
      yield { kind: 'session', sessionId: 'codex-sess-1' };
      yield { kind: 'done', output: 'Codex 接手完成', sessionId: 'codex-sess-1' };
    });

    await h.engine.chatSend(runId, '继续优化');
    await waitFor(() => !h.engine.isBusy(runId));
    expect(codexTasks[0].resumeSessionId).toBeUndefined();
    expect(codexTasks[0].prompt).toContain('本会话从以下对话摘要接续');

    // 模拟 App 重启重新加载 RunStore：Codex 不应误继承 claude-sess-1
    const reloaded = new RunStore(join(h.root, 'runs'));
    const infoAfterRestart = reloaded.chatInfo(runId)!;
    expect(infoAfterRestart.leadAgent).toBe('codex');
    expect(infoAfterRestart.leadSessionId).toBeUndefined();
    expect(infoAfterRestart.leadSessions.claude).toBe('claude-sess-1');
  });

  it('Solo Claude 下 role=review 强制只读独立会话，且不可用预检失败发 task-result（评审 #9）', async () => {
    const h = createHarness({
      availability: async () => availMap({ claude: 'ready', codex: 'not-logged-in', antigravity: 'not-running' }),
    });

    const seenSubtaskSpecs: TaskSpec[] = [];
    let leadDone!: () => void;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
      if (ctx.teamMcpUrl) {
        await new Promise<void>((r) => {
          leadDone = r;
        });
        yield { kind: 'done', output: 'lead-done', sessionId: 'lead-s1' };
      } else {
        seenSubtaskSpecs.push(task);
        yield { kind: 'done', output: 'review-ok', sessionId: 'sub-s1' };
      }
    });

    const runId = await h.engine.startChat(h.ws, 'solo claude');
    await waitFor(() => h.teams.has(runId));
    const team = h.teams.get(runId)!;

    // 即使传入无关标题且显式 readOnly:false，只要 role==='review' 必须强制 readOnly=true
    const [reviewRes, badRes] = await team.delegate([
      { agent: 'claude', title: '随便叫什么', role: 'review', readOnly: false, instructions: '审一下' },
      { agent: 'codex', title: '后端', role: 'backend', instructions: '写后端' },
    ]);
    expect(reviewRes.ok).toBe(true);
    expect(seenSubtaskSpecs[0].readOnly).toBe(true);

    // 不可用预检失败也要发出 task-result 供界面展示改派
    expect(badRes.ok).toBe(false);
    expect(badRes.reason).toBe('unavailable');
    const preflightResultEv = h.events.find((e) => e.type === 'task-result' && e.nodeId === badRes.taskId);
    expect(preflightResultEv).toBeDefined();
    if (preflightResultEv?.type === 'task-result') {
      expect(preflightResultEv.ok).toBe(false);
      expect(preflightResultEv.reason).toBe('unavailable');
    }

    leadDone();
    await waitFor(() => !h.engine.isBusy(runId));
  });
});
