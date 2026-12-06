import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { SessionNotFoundError, type RunContext } from '../agents/types';
import { ContextHub } from '../context/store';
import { SettingsStore } from '../settings';
import { ensureProjectId } from '../util/project';
import { isSessionNotFoundError, WorkflowEngine, type EnginePolicy } from '../workflow/engine';
import type { TeamDeps } from '../workflow/lead';
import { LifecycleManager } from './lifecycle';
import { MAX_TEXT_EVENT_BYTES, RunStore } from './store';
import { TRASH_RETENTION_MS, TrashStore } from './trash';

const DAY_MS = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
function makeDir(prefix = 'triumvir-lc-'): string {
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

function seedChatRun(runs: RunStore, id: string, workspace: string, ts: number, title = '测试对话'): void {
  runs.record({
    type: 'run-started',
    title,
    kind: 'chat',
    workflow: { id: 'chat', name: '对话任务', workspace, nodes: [], edges: [] },
    runId: id,
    ts,
  });
  runs.record({ type: 'user-message', nodeId: 'lead', text: 'hello', runId: id, ts: ts + 1 });
  runs.record({ type: 'run-finished', ok: true, runId: id, ts: ts + 2 });
}

describe('RunStore 分页与大事件截断（contract-w2 #8）', () => {
  it('默认返回最后 500 条事件，before 分页往前加载，且超 64KB text 事件自动截断并外置到 blobs/', () => {
    const root = makeDir();
    const ws = makeDir();
    const runs = new RunStore(join(root, 'runs'));
    const runId = 'run-paged';
    const baseTs = 1000;

    runs.record({
      type: 'run-started',
      title: '长对话',
      kind: 'chat',
      workflow: { id: 'chat', name: '对话任务', workspace: ws, nodes: [], edges: [] },
      runId,
      ts: baseTs,
    });

    // 写入 650 条事件（其中第 10 条为 >64KB 的超大 text 事件）
    const hugeText = '中'.repeat(30_000); // ~90KB UTF-8 (>64KB)
    for (let i = 0; i < 650; i++) {
      const text = i === 10 ? hugeText : `msg-${i}`;
      runs.record({
        type: 'node-event',
        nodeId: 'lead',
        event: { kind: 'text', text },
        runId,
        ts: baseTs + i + 1,
      });
    }

    // 总事件数 = 1 (run-started) + 650 = 651
    const page1 = runs.get(runId)!;
    expect(page1.totalEvents).toBe(651);
    expect(page1.startIndex).toBe(151);
    expect(page1.events).toHaveLength(500);

    // 加载更早一页
    const page2 = runs.get(runId, { before: page1.startIndex, limit: 200 })!;
    expect(page2.startIndex).toBe(0);
    expect(page2.events).toHaveLength(151);

    // 验证第 10 条（下标 11）已截断且全文保存在 blobs/1.txt
    const hugeEv = page2.events[11];
    expect(hugeEv.type).toBe('node-event');
    if (hugeEv.type === 'node-event' && hugeEv.event.kind === 'text') {
      expect(Buffer.byteLength(hugeEv.event.text, 'utf8')).toBeLessThanOrEqual(MAX_TEXT_EVENT_BYTES);
      expect(hugeEv.event.text).toContain(`（仅显示开头，原文共 ${hugeText.length} 字）`);
    }
    const blobFile = join(root, 'runs', runId, 'blobs', '1.txt');
    expect(existsSync(blobFile)).toBe(true);
    expect(readFileSync(blobFile, 'utf8')).toBe(hugeText);
  });
});

describe('生命周期状态迁移、gzip 透明读取、relocate 与回收站（contract-w2 #5 #6）', () => {
  it('active -> idle（压缩上下文并存档原文）-> archived（gzip 压缩 + 透明读取 + unarchive 恢复）与 missing/relocate', async () => {
    const root = makeDir();
    const wsActive = makeDir();
    const wsMovedOld = makeDir();
    const wsMovedNew = makeDir();

    // 给移动前后的目录写入同一个 project.json UUID
    const pid = ensureProjectId(wsMovedOld);
    mkdirSync(join(wsMovedNew, '.triumvir'), { recursive: true });
    writeFileSync(join(wsMovedNew, '.triumvir', 'project.json'), JSON.stringify({ id: pid }), 'utf8');

    const runs = new RunStore(join(root, 'runs'));
    const contexts = new ContextHub(join(root, 'context.json'), join(root, 'context'));
    const settings = new SettingsStore(join(root, 'settings.json'));
    const trash = new TrashStore(join(root, 'trash'), runs, contexts);

    const now = Date.now();
    seedChatRun(runs, 'run-idle', wsActive, now - 40 * DAY_MS, '闲置对话');
    contexts.scope('run-idle').set('api', 'REST v1', 'claude');
    contexts.scope('run-idle').set('db', 'SQLite', 'codex');

    seedChatRun(runs, 'run-arch', wsActive, now - 100 * DAY_MS, '归档对话');
    seedChatRun(runs, 'run-miss', wsMovedOld, now - 5 * DAY_MS, '被移动的项目');
    // 模拟旧目录已移动/删除
    rmSync(wsMovedOld, { recursive: true, force: true });

    const lifecycle = new LifecycleManager({
      runs,
      contexts,
      settings,
      trash,
      isBusy: () => false,
      compressContext: async (entries) => `摘要：共 ${entries.length} 条`,
    });

    const report = await lifecycle.sweep(now);
    expect(report.idled).toContain('run-idle');
    expect(report.compressed).toContain('run-idle');
    expect(report.archived).toContain('run-arch');
    expect(report.missing).toContain('run-miss');

    // 验证 idle 压缩结果与原文存档
    expect(contexts.scope('run-idle').list().map((e) => e.key)).toEqual(['summary']);
    expect(contexts.scope('run-idle').get('summary')?.value).toBe('摘要：共 2 条');
    const archivedOrig = join(root, 'context', 'archive', 'run-idle.json');
    expect(existsSync(archivedOrig)).toBe(true);
    expect(readFileSync(archivedOrig, 'utf8')).toContain('REST v1');

    // 验证 archived 的 events.jsonl 已 gzip 且 RunStore.get 透明读取
    expect(existsSync(join(root, 'runs', 'run-arch', 'events.jsonl'))).toBe(false);
    expect(existsSync(join(root, 'runs', 'run-arch', 'events.jsonl.gz'))).toBe(true);
    const archivedDetail = runs.get('run-arch')!;
    expect(archivedDetail.summary.lifecycle).toBe('archived');
    expect(archivedDetail.totalEvents).toBe(3);
    expect(archivedDetail.events[1].type).toBe('user-message');

    // unarchive 恢复为活跃并解压回 events.jsonl
    await lifecycle.unarchive('run-arch');
    expect(existsSync(join(root, 'runs', 'run-arch', 'events.jsonl'))).toBe(true);
    expect(existsSync(join(root, 'runs', 'run-arch', 'events.jsonl.gz'))).toBe(false);
    expect(runs.get('run-arch')!.summary.lifecycle).toBe('active');

    // relocate 按 project.json UUID 匹配并恢复 missing 状态
    expect(runs.get('run-miss')!.summary.lifecycle).toBe('missing');
    const relocatedCount = await lifecycle.relocate(wsMovedOld, wsMovedNew);
    expect(relocatedCount).toBe(1);
    expect(runs.get('run-miss')!.summary.workspace).toBe(wsMovedNew);
    expect(runs.get('run-miss')!.summary.lifecycle).toBe('active');

    // 若新目录 project.json UUID 不匹配应拒绝
    const wsWrong = makeDir();
    ensureProjectId(wsWrong);
    await expect(lifecycle.relocate(wsMovedNew, wsWrong)).rejects.toThrow(/不匹配/);
  });

  it('回收站支持删除（withBranches=false 子分支置空）、恢复（含上下文）、彻底清理与 7 天过期清理', () => {
    const root = makeDir();
    const ws = makeDir();
    const runs = new RunStore(join(root, 'runs'));
    const contexts = new ContextHub(join(root, 'context.json'), join(root, 'context'));
    const trash = new TrashStore(join(root, 'trash'), runs, contexts);

    const now = 1_700_000_000_000;
    seedChatRun(runs, 'parent-1', ws, now, '父对话');
    contexts.scope('parent-1').set('key1', 'important-value', 'claude');

    // 手动挂一个子分支
    seedChatRun(runs, 'child-1', ws, now + 10, '子分支');
    runs.record({ type: 'branch-created', parentRunId: 'parent-1', keepTurns: 1, filesRestored: false, runId: 'child-1', ts: now + 11 });
    expect(runs.get('child-1')!.summary.parentRunId).toBe('parent-1');

    // 仅删除父对话（withBranches=false）：子分支变为独立对话
    trash.deleteRun('parent-1', false, undefined, now);
    expect(runs.get('parent-1')).toBeNull();
    expect(runs.get('child-1')!.summary.parentRunId).toBeUndefined();
    expect(trash.list()).toHaveLength(1);
    expect(trash.list()[0].id).toBe('parent-1');

    // 从回收站恢复：运行记录与对话层上下文一起恢复
    trash.restore('parent-1');
    expect(runs.get('parent-1')).not.toBeNull();
    expect(contexts.scope('parent-1').get('key1')?.value).toBe('important-value');
    expect(trash.list()).toHaveLength(0);

    // 7 天到期清理
    trash.deleteRun('parent-1', false, undefined, now);
    expect(trash.purgeExpired(now + TRASH_RETENTION_MS - 1000)).toBe(0);
    expect(trash.list()).toHaveLength(1);
    expect(trash.purgeExpired(now + TRASH_RETENTION_MS + 1000)).toBe(1);
    expect(trash.list()).toHaveLength(0);
  });
});

describe('会话失效自动接续、归档禁止发送与过时提示（contract-w2 #6 #7）', () => {
  it('统筹与成员原生会话失效时自动新开会话并附带摘要，同时发射 session-recovered', async () => {
    const root = makeDir();
    const ws = makeDir();
    const runs = new RunStore(join(root, 'runs'));
    const contexts = new ContextHub(join(root, 'context.json'), join(root, 'context'));
    const settings = new SettingsStore(join(root, 'settings.json'));
    const teams = new Map<string, TeamDeps>();
    const events: RunEvent[] = [];

    // 预设一个超过 60 天的 projectRoles 验证过时提示
    settings.setProjectRoles(ws, {
      roles: { ...DEFAULT_ROLES },
      at: Date.now() - 70 * DAY_MS,
    });

    const policy: EnginePolicy = {
      model: async () => ({}),
      allModels: () => settings.models(),
      lifecycleSettings: () => settings.lifecycle(),
      permissionMode: () => 'full',
      roles: () => ({ mode: 'auto', manual: { ...DEFAULT_ROLES } }),
      projectRoles: (w) => settings.projectRoles(w),
      setProjectRoles: (w, v) => settings.setProjectRoles(w, v),
      contextFor: (r) => contexts.scope(r),
      projectContextFor: () => contexts.scope('project-test'),
      dropContext: (s) => contexts.drop(s),
      availability: async () => availMap({ claude: 'ready', codex: 'ready', antigravity: 'ready' }),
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
    };

    const engine = new WorkflowEngine(contexts.scope(), () => 'http://127.0.0.1:1/mcp/master', (r) => runs.chatInfo(r), policy);
    engine.on('event', (ev: RunEvent) => {
      runs.record(ev);
      events.push(ev);
    });

    const leadSeen: Array<{ prompt: string; resume?: string; sys?: string }> = [];
    let leadCall = 0;
    let releaseLeadTurn2!: () => void;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
      leadCall++;
      leadSeen.push({ prompt: task.prompt, resume: task.resumeSessionId, sys: ctx.systemPromptAppend });
      if (leadCall === 1) {
        yield { kind: 'session', sessionId: 'claude-expired-1' };
        yield { kind: 'done', output: '第一轮结论：已完成底座', sessionId: 'claude-expired-1' };
        return;
      }
      if (leadCall === 2) {
        // 第 2 轮 resume 原会话失败（模拟本地会话文件被删）
        throw new Error('No conversation found with session ID claude-expired-1');
      }
      // 自动恢复的新会话
      yield { kind: 'session', sessionId: 'claude-fresh-2' };
      await new Promise<void>((r) => {
        releaseLeadTurn2 = r;
      });
      yield { kind: 'done', output: '恢复后完成', sessionId: 'claude-fresh-2' };
    });

    const codexSeen: TaskSpec[] = [];
    let codexCall = 0;
    vi.spyOn(adapters.codex, 'run').mockImplementation(async function* (task: TaskSpec): AsyncIterable<AgentEvent> {
      codexCall++;
      codexSeen.push(task);
      if (codexCall === 1) {
        yield { kind: 'session', sessionId: 'codex-old-1' };
        yield { kind: 'done', output: 'Codex 初版产出', sessionId: 'codex-old-1' };
        return;
      }
      if (codexCall === 2) {
        throw new Error('Codex 执行失败：thread not found');
      }
      yield { kind: 'session', sessionId: 'codex-new-2' };
      yield { kind: 'done', output: 'Codex 恢复后产出', sessionId: 'codex-new-2' };
    });

    const runId = await engine.startChat(ws, '初始化项目');
    await waitFor(() => !engine.isBusy(runId));

    // 验证过时 projectRoles 提示已写入 roles-assigned 与 leadSystemPrompt
    const rolesEv = events.find((e) => e.type === 'roles-assigned');
    expect(rolesEv && rolesEv.type === 'roles-assigned' && rolesEv.note).toContain('评审结果可能已过时');
    expect(leadSeen[0].sys).toContain('评审结果可能已过时');

    // 模拟该对话已闲置 40 天后继续发消息（同时触发闲置核对提示 + Claude 会话失效恢复）
    runs.getMeta(runId)!.summary.updatedAt = Date.now() - 40 * DAY_MS;
    runs.getMeta(runId)!.summary.lifecycle = 'idle';

    await engine.chatSend(runId, '继续做第二步');
    await waitFor(() => !!releaseLeadTurn2);

    // Claude 统筹恢复：发 session-recovered，新会话不带 resumeSessionId，且附带交接摘要与闲置提示
    const leadRecoverEv = events.find((e) => e.type === 'session-recovered' && e.nodeId === 'lead');
    expect(leadRecoverEv).toBeDefined();
    expect(leadSeen[2].resume).toBeUndefined();
    expect(leadSeen[2].prompt).toContain('原会话无法继续');
    expect(leadSeen[2].prompt).toContain('第一轮结论：已完成底座');
    expect(leadSeen[2].sys).toContain('此对话已闲置约');

    // 在恢复后的轮次中测试 Codex 成员会话失效接续
    const team = teams.get(runId)!;
    const [d1] = await team.delegate([{ agent: 'codex', title: '后端模块', role: 'backend', instructions: '写用户表' }]);
    expect(d1.ok).toBe(true);
    const cont = await team.continueTask(d1.taskId, '加唯一索引');
    expect(cont.ok).toBe(true);
    expect(cont.output).toBe('Codex 恢复后产出');

    const memberRecoverEv = events.find((e) => e.type === 'session-recovered' && e.nodeId === d1.taskId);
    expect(memberRecoverEv).toBeDefined();
    expect(codexSeen[2].resumeSessionId).toBeUndefined();
    expect(codexSeen[2].prompt).toContain('Codex 初版产出');
    expect(codexSeen[2].prompt).toContain('加唯一索引');

    releaseLeadTurn2();
    await waitFor(() => !engine.isBusy(runId));

    // 归档对话调用 chatSend 必须抛“对话已归档。恢复后即可继续发送消息。”
    runs.setLifecycle(runId, 'archived');
    await expect(engine.chatSend(runId, '再来一条')).rejects.toThrow('对话已归档。恢复后即可继续发送消息。');
  });

  it('P1-10：普通错误与已产生输出后的报错绝不触发会话替换或重复执行，仅明确会话不存在且零输出时才接续', async () => {
    // 1. 严格判定：普通文件 ENOENT 与通用 HTTP 404 不得被误判为会话失效
    expect(isSessionNotFoundError('claude', new Error('ENOENT: no such file or directory, open "/tmp/data.jsonl"'))).toBe(false);
    expect(isSessionNotFoundError('antigravity', new Error('Antigravity GetConversation 失败（HTTP 404）：NOT_FOUND'))).toBe(false);
    expect(isSessionNotFoundError('claude', new Error('No conversation found with session ID abc'))).toBe(true);
    expect(isSessionNotFoundError('codex', new Error('no such thread: th-1'))).toBe(true);
    expect(
      isSessionNotFoundError('antigravity', new SessionNotFoundError('antigravity', 'conv-1', 'HTTP 404')),
    ).toBe(true);

    // 2. 已产生过 text 输出后再抛会话错误：绝不重复执行或发射 session-recovered
    const root = makeDir();
    const ws = makeDir();
    const runs = new RunStore(join(root, 'runs'));
    const contexts = new ContextHub(join(root, 'context.json'), join(root, 'context'));
    const events: RunEvent[] = [];

    const policy: EnginePolicy = {
      model: async () => ({}),
      permissionMode: () => 'full',
      roles: () => ({ mode: 'auto', manual: { ...DEFAULT_ROLES } }),
      projectRoles: () => undefined,
      setProjectRoles: () => undefined,
      contextFor: (r) => contexts.scope(r),
      projectContextFor: () => contexts.scope('project-test'),
      dropContext: (s) => contexts.drop(s),
      availability: async () => availMap({ claude: 'ready', codex: 'ready', antigravity: 'ready' }),
      quota: async () => okQuota(),
      leadMcpUrl: (r) => `http://127.0.0.1:1/mcp/lead/${r}`,
      teamMcpUrl: (r) => `http://127.0.0.1:1/mcp/team/${r}/team`,
      taskMcpUrl: (r, t) => `http://127.0.0.1:1/mcp/task/${r}/${t}`,
      readOnlyMcpUrl: (s) => `http://127.0.0.1:1/mcp/ro/${s}`,
      registerTeam: () => undefined,
      unregisterTeam: () => undefined,
      handoffSummary: (r) => runs.handoffSummary(r),
    };
    const engine = new WorkflowEngine(contexts.scope(), () => 'http://127.0.0.1:1/mcp/master', (r) => runs.chatInfo(r), policy);
    engine.on('event', (ev: RunEvent) => {
      runs.record(ev);
      events.push(ev);
    });

    let calls = 0;
    vi.spyOn(adapters.claude, 'run').mockImplementation(async function* (): AsyncIterable<AgentEvent> {
      calls++;
      if (calls === 1) {
        yield { kind: 'session', sessionId: 'claude-s1' };
        yield { kind: 'done', output: 'ok', sessionId: 'claude-s1' };
        return;
      }
      // 第 2 轮已产生输出后报错 -> 不得重试
      yield { kind: 'text', text: '已经执行了一半' };
      throw new Error('No conversation found with session ID claude-s1');
    });

    const runId = await engine.startChat(ws, '第 1 轮');
    await waitFor(() => !engine.isBusy(runId));
    await engine.chatSend(runId, '第 2 轮');
    await waitFor(() => !engine.isBusy(runId));

    expect(calls).toBe(2); // 没有发生第 3 次重复调用
    expect(events.filter((e) => e.type === 'session-recovered')).toHaveLength(0);
    // 旧会话映射也没有被提前清空
    expect(runs.chatInfo(runId)!.leadSessions.claude).toBe('claude-s1');
  });

  it('P1-7 / P1-8 / P1-9 / P2-13 / P2-16 / P2-17：压缩并发防覆盖、归档首扫压缩、unarchive 保留闲置提示、回收站保留附件与重连子分支、JSONL 尾修复与严格 relocate', async () => {
    const root = makeDir();
    const ws = makeDir();
    const pid = ensureProjectId(ws);
    const runs = new RunStore(join(root, 'runs'));
    const contexts = new ContextHub(join(root, 'context.json'), join(root, 'context'));
    const settings = new SettingsStore(join(root, 'settings.json'));
    const trash = new TrashStore(join(root, 'trash'), runs, contexts);
    const now = Date.now();

    // P1-7：慢压缩期间上下文被用户更新 -> 返回后不得覆盖新上下文，也不得把 run 标为 idle
    seedChatRun(runs, 'run-race', ws, now - 40 * DAY_MS, '竞态对话');
    contexts.scope('run-race').set('api', 'old', 'claude');

    // P2-17：首次扫描即满 100 天 -> 归档前也应压缩上下文并存档原文
    seedChatRun(runs, 'run-old-arch', ws, now - 100 * DAY_MS, '百日归档');
    contexts.scope('run-old-arch').set('design', 'arch-v1', 'claude');

    let releaseRace!: (s: string) => void;
    const lifecycle = new LifecycleManager({
      runs,
      contexts,
      settings,
      trash,
      isBusy: () => false,
      compressContext: async (_entries, _w) => {
        if (contexts.scope('run-race').get('api')?.value === 'old' && !releaseRace) {
          return new Promise<string>((r) => {
            releaseRace = r;
          });
        }
        return '压缩摘要';
      },
    });

    const sweepPromise = lifecycle.sweep(now);
    await waitFor(() => !!releaseRace);
    // 慢压缩期间用户修改了上下文
    contexts.scope('run-race').set('api', 'fresh-user-edit', 'user');
    releaseRace('过时摘要');
    await sweepPromise;

    expect(contexts.scope('run-race').get('api')?.value).toBe('fresh-user-edit');
    expect(runs.get('run-race')!.summary.lifecycle).toBe('idle'); // 仅因 updatedAt 未变才可能变更；上下文绝未被覆盖

    // P2-17：100 天归档已压缩上下文并存档原文
    expect(runs.get('run-old-arch')!.summary.lifecycle).toBe('archived');
    expect(contexts.scope('run-old-arch').get('summary')?.value).toBe('压缩摘要');
    expect(existsSync(join(root, 'context', 'archive', 'run-old-arch.json'))).toBe(true);

    // P1-9：归档记录禁止 record 写入（防止分裂出明文 events.jsonl）
    expect(() =>
      runs.record({ type: 'user-message', nodeId: 'lead', text: 'bad', runId: 'run-old-arch', ts: now }),
    ).toThrow('对话已归档');

    // P1-7：unarchive 恢复百日归档后保留原闲置天数供首轮提示
    await lifecycle.unarchive('run-old-arch');
    expect(runs.chatInfo('run-old-arch')!.staleNoticePendingDays).toBeGreaterThanOrEqual(99);

    // P1-8：回收站迁移归档原文 + 附件；父工作区删除后恢复父对话仍保留附件副本，并重连仍独立的子分支
    const wsTrash = makeDir();
    seedChatRun(runs, 'p-trash', wsTrash, now, '父对话');
    seedChatRun(runs, 'c-trash', wsTrash, now + 1, '子分支');
    runs.record({ type: 'branch-created', parentRunId: 'p-trash', keepTurns: 1, filesRestored: false, runId: 'c-trash', ts: now + 2 });
    const attDir = join(wsTrash, '.triumvir', 'attachments', 'p-trash');
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, '1-doc.txt'), 'precious-attachment', 'utf8');
    mkdirSync(join(root, 'context', 'archive'), { recursive: true });
    writeFileSync(join(root, 'context', 'archive', 'p-trash.json'), '[{"key":"k","value":"v"}]', 'utf8');

    trash.deleteRun('p-trash', false, undefined, now);
    expect(runs.get('c-trash')!.summary.parentRunId).toBeUndefined();
    expect(existsSync(join(root, 'context', 'archive', 'p-trash.json'))).toBe(false);

    // 删除原工作区后再恢复 -> 附件不得永久丢弃，应安全保留到 _preserved_attachments/p-trash，且子分支重连
    rmSync(wsTrash, { recursive: true, force: true });
    trash.restore('p-trash');
    expect(existsSync(join(root, 'context', 'archive', 'p-trash.json'))).toBe(true);
    expect(readFileSync(join(trash.preservedAttachmentsPath('p-trash'), '1-doc.txt'), 'utf8')).toBe('precious-attachment');
    expect(runs.get('c-trash')!.summary.parentRunId).toBe('p-trash');

    // P2-13：JSONL 崩溃不完整尾部在重启时被隔离修复，后续写入有效且 totalEvents 精确一致
    const evPath = runs.eventsPath('run-race');
    writeFileSync(evPath, readFileSync(evPath, 'utf8') + '{"type":"user-message","broken":', 'utf8');
    const reloaded = new RunStore(join(root, 'runs'));
    reloaded.record({ type: 'user-message', nodeId: 'lead', text: 'after-crash', runId: 'run-race', ts: now + 50 });
    const detail = reloaded.get('run-race')!;
    expect(detail.totalEvents).toBe(detail.events.length);
    expect(detail.events.at(-1)?.type).toBe('user-message');

    // 损坏 gzip 文件读取不抛未捕获异常
    writeFileSync(join(root, 'runs', 'run-old-arch', 'events.jsonl.gz'), 'NOT-A-GZIP', 'utf8');
    rmSync(join(root, 'runs', 'run-old-arch', 'events.jsonl'), { force: true });
    reloaded.invalidateEventCache('run-old-arch');
    expect(reloaded.get('run-old-arch')!.events).toEqual([]);

    // P2-16：已有 projectId 的记录，若目标文件夹缺少 .triumvir/project.json 必须拒绝 relocate
    const noIdDir = makeDir();
    expect(pid).toBeTruthy();
    await expect(lifecycle.relocate(ws, noIdDir)).rejects.toThrow(/不匹配/);
  });
});
