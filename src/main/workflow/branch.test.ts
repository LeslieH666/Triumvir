import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { CheckpointStore } from '../checkpoints';
import { ContextHub } from '../context/store';
import { RunStore } from '../runs/store';
import { SettingsStore } from '../settings';
import { BranchManager } from './branch';
import { WorkflowEngine, type EnginePolicy } from './engine';
import type { TeamDeps } from './lead';

const dirs: string[] = [];
function makeDir(prefix = 'triumvir-branch-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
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

function okQuota(): QuotaMap {
  return {
    claude: { agent: 'claude', ok: true, fiveHour: { usedPercent: 10 }, fetchedAt: Date.now() },
    codex: { agent: 'codex', ok: true, fiveHour: { usedPercent: 10 }, fetchedAt: Date.now() },
    antigravity: { agent: 'antigravity', ok: true, fiveHour: { usedPercent: 10 }, fetchedAt: Date.now() },
  };
}

function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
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

function createHarness(opts?: {
  availability?: () => Promise<AvailabilityMap>;
  lastLeadMessageId?: (agent: AgentId, sid: string, ws: string) => Promise<string | undefined>;
  forkClaudeSession?: (sid: string, o?: { dir?: string; upToMessageId?: string; title?: string }) => Promise<{ sessionId: string }>;
}) {
  const root = makeDir();
  const ws = makeDir();
  const runs = new RunStore(join(root, 'runs'));
  const contexts = new ContextHub(join(root, 'context.json'), join(root, 'context'));
  const checkpoints = new CheckpointStore(join(root, 'checkpoints'));
  const settings = new SettingsStore(join(root, 'settings.json'));
  const teams = new Map<string, TeamDeps>();
  const events: RunEvent[] = [];

  const policy: EnginePolicy = {
    model: async () => ({}),
    allModels: () => settings.models(),
    lifecycleSettings: () => settings.lifecycle(),
    permissionMode: () => 'full',
    roles: () => ({ mode: 'auto', manual: { ...DEFAULT_ROLES } }),
    projectRoles: (w) => settings.projectRoles(w),
    setProjectRoles: (w, v) => settings.setProjectRoles(w, v),
    contextFor: (runId) => contexts.scope(runId),
    projectContextFor: () => contexts.scope('project-demo'),
    dropContext: (scope) => contexts.drop(scope),
    availability: opts?.availability ?? (async () => availMap({ claude: 'ready', codex: 'ready', antigravity: 'ready' })),
    quota: async () => okQuota(),
    leadMcpUrl: (r) => `http://127.0.0.1:1/mcp/lead/${r}`,
    teamMcpUrl: (r) => `http://127.0.0.1:1/mcp/team/${r}/team`,
    taskMcpUrl: (r, t) => `http://127.0.0.1:1/mcp/task/${r}/${t}`,
    readOnlyMcpUrl: (s) => `http://127.0.0.1:1/mcp/ro/${s}`,
    registerTeam: (r, d) => teams.set(r, d),
    unregisterTeam: (r) => teams.delete(r),
    setTaskMeta: (r, t, m) => runs.setTaskMeta(r, t, m),
    handoffSummary: (r) => runs.handoffSummary(r),
    taskSummary: (r, t) => runs.taskSummary(r, t),
    createCheckpointSnapshot: (w, prev) => checkpoints.createSnapshot(w, prev),
    eventCount: (r) => runs.eventCount(r),
    lastLeadMessageId: opts?.lastLeadMessageId ?? (async (_a, sid) => `msg-before-${sid}`),
    setHeadManifest: (r, m) => runs.setHeadManifest(r, m),
    setWorkspaceHead: (w, r) => settings.setWorkspaceHead(w, r),
    setCheckpointMeta: (r, t, d) => runs.setCheckpointMeta(r, t, d),
    clearStaleNotice: (r) => runs.clearStaleNotice(r),
  };

  const engine = new WorkflowEngine(contexts.scope(), () => 'http://127.0.0.1:1/mcp/master', (r) => runs.chatInfo(r), policy);
  engine.on('event', (ev: RunEvent) => {
    const persisted = runs.record(ev);
    events.push(persisted);
  });

  const branches = new BranchManager({
    runs,
    contexts,
    checkpoints,
    settings,
    engine,
    forkClaudeSession: opts?.forkClaudeSession ?? (async (sid) => ({ sessionId: `forked-${sid}` })),
  });

  return { root, ws, runs, contexts, checkpoints, settings, teams, events, engine, branches };
}

describe('检查点、Rewind Preview、分支 Fork、继承任务续接与 Checkout', () => {
  it('fork 复制前 keepTurns 轮事件、回退对话层上下文、调用 Claude forkSession(upToMessageId) 并恢复文件', async () => {
    const forkCalls: Array<{ sid: string; upToMessageId?: string }> = [];
    let msgCounter = 0;
    const h = createHarness({
      lastLeadMessageId: async () => `claude-msg-${++msgCounter}`,
      forkClaudeSession: async (sid, opts) => {
        forkCalls.push({ sid, upToMessageId: opts?.upToMessageId });
        return { sessionId: 'claude-forked-s2' };
      },
    });

    writeFileSync(join(h.ws, 'index.ts'), 'const v = 0;\n', 'utf8');

    let turnIdx = 0;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      turnIdx++;
      yield { kind: 'session', sessionId: 'claude-parent-s1' };
      if (turnIdx === 1) {
        writeFileSync(join(h.ws, 'index.ts'), 'const v = 1;\n', 'utf8');
        h.contexts.scope(parentRunId).set('spec', 'spec-v1', 'claude');
        h.contexts.scope('project-demo').set('proj-rule', 'stay-untouched', 'claude');
      } else if (turnIdx === 2) {
        writeFileSync(join(h.ws, 'index.ts'), 'const v = 2;\n', 'utf8');
        h.contexts.scope(parentRunId).set('spec', 'spec-v2', 'claude');
        h.contexts.scope(parentRunId).set('turn2-only', 'temp', 'claude');
        yield { kind: 'tool', name: 'Bash', detail: '{"command":"git push origin main"}' };
      }
      yield { kind: 'done', output: `done-turn-${turnIdx}`, sessionId: 'claude-parent-s1' };
    });

    const parentRunId = await h.engine.startChat(h.ws, '第 1 轮需求');
    await waitFor(() => !h.engine.isBusy(parentRunId));

    await h.engine.chatSend(parentRunId, '第 2 轮需求');
    await waitFor(() => !h.engine.isBusy(parentRunId));

    // 确认检查点已落盘
    const parentInfo = h.runs.chatInfo(parentRunId)!;
    expect(parentInfo.checkpoints).toHaveLength(2);
    expect(parentInfo.checkpoints[1].leadMessageId).toBe('claude-msg-1');
    expect(h.branches.workspaceHead(h.ws)).toBe(parentRunId);

    // 预览保留前 1 轮（丢弃第 2 轮）
    const preview = h.branches.rewindPreview(parentRunId, 1);
    expect(preview.droppedTurns).toBe(1);
    expect(preview.droppedMessages).toBe(1);
    expect(preview.irreversible).toEqual(['git push origin main']);
    expect(preview.contextChanges).toEqual([
      { key: 'spec', change: 'revert' },
      { key: 'turn2-only', change: 'remove' },
    ]);
    expect(preview.filesRestorable).toBe(true);
    expect(preview.files.some((f) => f.path === 'index.ts' && f.status === 'modified')).toBe(true);

    // 从第 1 轮后 fork（不传 text，等待后续输入），并恢复文件
    const branchId = await h.branches.fork(parentRunId, { keepTurns: 1, restoreFiles: true });
    expect(forkCalls).toEqual([{ sid: 'claude-parent-s1', upToMessageId: 'claude-msg-1' }]);

    const branchDetail = h.runs.get(branchId)!;
    expect(branchDetail.summary.parentRunId).toBe(parentRunId);
    expect(branchDetail.summary.forkedAtTurn).toBe(1);
    expect(branchDetail.summary.branchLabel).toBe('分支 2');
    expect(branchDetail.events.every((e) => e.runId === branchId)).toBe(true);
    expect(branchDetail.events.at(-1)?.type).toBe('branch-created');
    // 不包含第 2 轮的 user-message
    expect(branchDetail.events.filter((e) => e.type === 'user-message')).toHaveLength(1);

    // 分支上下文已回退到第 1 轮结束时的版本，父对话上下文和项目层保持不变
    expect(h.contexts.scope(branchId).get('spec')?.value).toBe('spec-v1');
    expect(h.contexts.scope(branchId).get('turn2-only')).toBeUndefined();
    expect(h.contexts.scope(parentRunId).get('spec')?.value).toBe('spec-v2');
    expect(h.contexts.scope('project-demo').get('proj-rule')?.value).toBe('stay-untouched');

    // 工作区文件已恢复到第 1 轮结束（v=1），workspaceHead 指向新分支
    expect(readFileSync(join(h.ws, 'index.ts'), 'utf8')).toBe('const v = 1;\n');
    expect(h.branches.workspaceHead(h.ws)).toBe(branchId);

    // checkout 切回父对话，工作区文件回到 v=2
    const checkoutPreview = h.branches.checkoutPreview(parentRunId);
    expect(checkoutPreview.files.some((f) => f.path === 'index.ts')).toBe(true);
    const checkoutRes = await h.branches.checkout(parentRunId);
    expect(checkoutRes.restored).toContain('index.ts');
    expect(readFileSync(join(h.ws, 'index.ts'), 'utf8')).toBe('const v = 2;\n');
    expect(h.branches.workspaceHead(h.ws)).toBe(parentRunId);
  });

  it('继承成员任务调用 continue_task 时不 resume 原会话，新开会话并分配新 task_id 且附原任务摘要', async () => {
    const h = createHarness();
    const codexCalls: TaskSpec[] = [];

    vi.spyOn(adapters.codex, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      codexCalls.push(task);
      const id = `codex-thread-${codexCalls.length}`;
      yield { kind: 'session', sessionId: id };
      yield { kind: 'done', output: `codex-output-${codexCalls.length}`, sessionId: id };
    });

    let leadResolve1!: () => void;
    let leadResolve2!: () => void;
    let leadTurn = 0;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      leadTurn++;
      yield { kind: 'session', sessionId: `claude-s-${leadTurn}` };
      if (leadTurn === 1) {
        await new Promise<void>((r) => {
          leadResolve1 = r;
        });
      } else {
        await new Promise<void>((r) => {
          leadResolve2 = r;
        });
      }
      yield { kind: 'done', output: `lead-done-${leadTurn}`, sessionId: `claude-s-${leadTurn}` };
    });

    // 父对话第 1 轮分派 task-1 给 Codex
    const parentId = await h.engine.startChat(h.ws, '搭建后端');
    await waitFor(() => h.teams.has(parentId));
    const [t1] = await h.teams.get(parentId)!.delegate([
      { agent: 'codex', title: '后端 API', role: 'backend', instructions: '实现 /health 接口' },
    ]);
    expect(t1.taskId).toBe('task-1');
    expect(codexCalls).toHaveLength(1);
    leadResolve1();
    await waitFor(() => !h.engine.isBusy(parentId));

    // Fork 并立即以新消息启动分支第 1 轮
    const branchId = await h.branches.fork(parentId, {
      keepTurns: 1,
      restoreFiles: false,
      text: '把 /health 改成返回版本号',
    });
    expect(h.runs.chatInfo(branchId)!.taskMeta['task-1']?.inherited).toBe(true);

    await waitFor(() => h.teams.has(branchId));
    // 在分支里对继承的 task-1 调用 continue_task
    const contRes = await h.teams.get(branchId)!.continueTask('task-1', '增加 version 字段');
    expect(contRes.ok).toBe(true);
    expect(contRes.taskId).toBe('task-2'); // 新分配 task_id
    expect(contRes.output).toContain('task-2');
    expect(contRes.output).toContain('已在独立会话中接续原任务');

    // 验证第二次 Codex 调用没有 resume 父对话的 codex-thread-1，且提示词包含原任务说明与产出摘要
    expect(codexCalls).toHaveLength(2);
    expect(codexCalls[1].resumeSessionId).toBeUndefined();
    expect(codexCalls[1].prompt).toContain('实现 /health 接口');
    expect(codexCalls[1].prompt).toContain('codex-output-1');
    expect(codexCalls[1].prompt).toContain('增加 version 字段');

    // 父对话中的 task-1 会话 ID 未被修改
    expect(h.runs.chatInfo(parentId)!.tasks['task-1'].sessionId).toBe('codex-thread-1');

    leadResolve2();
    await waitFor(() => !h.engine.isBusy(branchId));
  });

  it('同工作区运行中禁止 fork 与 checkout（工作区锁校验），且 keepTurns=0 编辑首条消息不复用旧会话', async () => {
    const h = createHarness();
    let releaseLead!: () => void;
    let calls = 0;

    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      calls++;
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseLead = r;
        });
      }
      yield { kind: 'session', sessionId: `s-${calls}` };
      yield { kind: 'done', output: `out-${task.prompt}`, sessionId: `s-${calls}` };
    });

    const parentId = await h.engine.startChat(h.ws, '初始需求');
    await waitFor(() => !!releaseLead);

    await expect(h.branches.fork(parentId, { keepTurns: 0, restoreFiles: false })).rejects.toThrow(/正在运行/);
    await expect(h.branches.checkout(parentId)).rejects.toThrow(/正在运行/);

    releaseLead();
    await waitFor(() => !h.engine.isBusy(parentId));

    const branchId = await h.branches.fork(parentId, {
      keepTurns: 0,
      restoreFiles: false,
      text: '重写后的首条需求',
    });
    await waitFor(() => !h.engine.isBusy(branchId));
    expect(h.runs.get(branchId)!.summary.title).toBe('重写后的首条需求');
    expect(h.runs.chatInfo(branchId)!.leadSessions.claude).toBe('s-2');
    expect(existsSync(join(h.root, 'runs', branchId, 'run.json'))).toBe(true);
  });

  it('P1-5：Claude 检查点缺有效 upToMessageId 时绝不无边界 forkSession，安全降级为摘要新开会话', async () => {
    const forkCalls: Array<{ sid: string; upToMessageId?: string }> = [];
    const h = createHarness({
      lastLeadMessageId: async () => undefined, // 模拟查询消息边界失败
      forkClaudeSession: async (sid, opts) => {
        forkCalls.push({ sid, upToMessageId: opts?.upToMessageId });
        return { sessionId: 'should-not-be-called' };
      },
    });

    let turn = 0;
    const prompts: Array<{ prompt: string; resume?: string }> = [];
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      turn++;
      prompts.push({ prompt: task.prompt, resume: task.resumeSessionId });
      yield { kind: 'session', sessionId: `claude-s-${turn <= 2 ? 1 : 2}` };
      yield { kind: 'done', output: `reply-${turn}`, sessionId: `claude-s-${turn <= 2 ? 1 : 2}` };
    });

    const parentId = await h.engine.startChat(h.ws, '第一轮消息');
    await waitFor(() => !h.engine.isBusy(parentId));
    await h.engine.chatSend(parentId, '第二轮消息（不应泄漏进分支）');
    await waitFor(() => !h.engine.isBusy(parentId));

    const branchId = await h.branches.fork(parentId, {
      keepTurns: 1,
      restoreFiles: false,
      text: '分支新方向',
    });
    await waitFor(() => !h.engine.isBusy(branchId));

    // 丢弃第 2 轮但没有可靠 upToMessageId，绝不能无边界调用 forkSession
    expect(forkCalls).toEqual([]);
    // 新分支首轮应新开会话（resume 为 undefined）并只包含第 1 轮摘要，不含第 2 轮消息
    expect(prompts[2].resume).toBeUndefined();
    expect(prompts[2].prompt).toContain('第一轮消息');
    expect(prompts[2].prompt).not.toContain('第二轮消息');
  });

  it('P1-6 & P1-4 & P2-11 & P2-14：继承节点 followUp 隔离新开任务、冲突 checkout 不推进 workspaceHead、删除/重建上下文可回退、分支不覆盖大文本 blob', async () => {
    const h = createHarness();
    const codexCalls: TaskSpec[] = [];
    vi.spyOn(adapters.codex, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      codexCalls.push(task);
      yield { kind: 'session', sessionId: `codex-s-${codexCalls.length}` };
      yield { kind: 'done', output: `codex-out-${codexCalls.length}`, sessionId: `codex-s-${codexCalls.length}` };
    });

    writeFileSync(join(h.ws, 'app.ts'), 'v0', 'utf8');
    const huge1 = 'A'.repeat(70_000);
    const huge2 = 'B'.repeat(70_000);
    let turn = 0;
    let releaseLead1!: () => void;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      turn++;
      yield { kind: 'session', sessionId: 'claude-s1' };
      if (turn === 1) {
        writeFileSync(join(h.ws, 'app.ts'), 'v1', 'utf8');
        h.contexts.scope(parentId).set('k-del', 'orig-val', 'claude');
        h.contexts.scope(parentId).set('k-recreate', 'old-v1', 'claude');
        yield { kind: 'text', text: huge1 }; // 写入父对话 blobs/1.txt
        await new Promise<void>((r) => {
          releaseLead1 = r;
        });
      } else if (turn === 2) {
        writeFileSync(join(h.ws, 'app.ts'), 'v2', 'utf8');
        // 第 2 轮删除 k-del，并删除后以同版本号重建 k-recreate
        h.contexts.scope(parentId).delete('k-del');
        h.contexts.scope(parentId).delete('k-recreate');
        h.contexts.scope(parentId).set('k-recreate', 'recreated-v1', 'claude');
        yield { kind: 'text', text: huge2 }; // 写入父对话 blobs/2.txt（在分支点之后）
      } else {
        yield { kind: 'text', text: 'C'.repeat(70_000) }; // 分支自己的大文本不应覆盖 blobs/1.txt
      }
      yield { kind: 'done', output: `lead-${turn}`, sessionId: 'claude-s1' };
    });

    const parentId = await h.engine.startChat(h.ws, '轮次 1');
    await waitFor(() => h.teams.has(parentId));
    await h.teams.get(parentId)!.delegate([{ agent: 'codex', title: '后端', role: 'backend', instructions: '建表' }]);
    releaseLead1();
    await waitFor(() => !h.engine.isBusy(parentId));

    await h.engine.chatSend(parentId, '轮次 2');
    await waitFor(() => !h.engine.isBusy(parentId));

    // P2-11：preview 与 fork 能精确识别并还原被删除与同名重建的上下文 key
    const prev = h.branches.rewindPreview(parentId, 1);
    expect(prev.contextChanges).toEqual([
      { key: 'k-del', change: 'revert' },
      { key: 'k-recreate', change: 'revert' },
    ]);

    const branchId = await h.branches.fork(parentId, { keepTurns: 1, restoreFiles: false });
    expect(h.contexts.scope(branchId).get('k-del')?.value).toBe('orig-val');
    expect(h.contexts.scope(branchId).get('k-recreate')?.value).toBe('old-v1');

    // P2-14：分支仅复制分支点前的 blobs/1.txt，不复制 blobs/2.txt；新写入大文本落到 blobs/3.txt 不覆盖 1.txt
    expect(existsSync(join(h.root, 'runs', branchId, 'blobs', '1.txt'))).toBe(true);
    expect(existsSync(join(h.root, 'runs', branchId, 'blobs', '2.txt'))).toBe(false);
    await h.engine.chatSend(branchId, '分支大输出');
    await waitFor(() => !h.engine.isBusy(branchId));
    expect(readFileSync(join(h.root, 'runs', branchId, 'blobs', '1.txt'), 'utf8')).toBe(huge1);
    expect(existsSync(join(h.root, 'runs', branchId, 'blobs', '3.txt'))).toBe(true);

    // P1-6：继承节点在分支里已清除原生 sessionId，通过 runs:followUp 追问时分配新 task-2 且绝不 resume 父会话
    const ns = h.runs.nodeSession(branchId, 'task-1')!;
    expect(ns.inherited).toBe(true);
    expect(ns.sessionId).toBeUndefined();
    await h.engine.followUp(branchId, 'task-1', ns, '请补充索引');
    expect(codexCalls).toHaveLength(2);
    expect(codexCalls[1].resumeSessionId).toBeUndefined();
    expect(codexCalls[1].prompt).toContain('建表');
    expect(codexCalls[1].prompt).toContain('请补充索引');
    expect(h.runs.chatInfo(branchId)!.tasks['task-2']).toBeDefined();

    // P1-4：用户外部修改导致 checkout 存在跳过冲突时，workspaceHead 不应被推进到目标分支
    writeFileSync(join(h.ws, 'app.ts'), 'user-conflict', 'utf8');
    const headBefore = h.branches.workspaceHead(h.ws);
    const ck = await h.branches.checkout(parentId);
    expect(ck.skipped).toContain('app.ts');
    expect(h.branches.workspaceHead(h.ws)).toBe(headBefore);
  });
});
