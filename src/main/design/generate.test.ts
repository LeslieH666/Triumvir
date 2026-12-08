import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sampleSpec } from '@shared/design/test-fixture';
import type { CandidateCard, DesignOp, UiDesignOp, DesignProgress, DesignRoute } from '@shared/design/types';
import type { AgentId, TaskSpec } from '@shared/types';
import * as antigravity from '../agents/antigravity';
import type { AgentAdapter, RunContext } from '../agents/types';
import { availableBriefRoute, DesignGenerator } from './generate';
import { DesignStore } from './store';

let dir: string;
let store: DesignStore;
const CLAUDE = { agent: 'claude', channel: 'subscription', provider: 'anthropic' } as const satisfies DesignRoute;
const CODEX = { agent: 'codex', channel: 'subscription', provider: 'openai' } as const satisfies DesignRoute;
const GEMINI_API = { agent: 'antigravity', channel: 'api', provider: 'google' } as const satisfies DesignRoute;

it('简报按可用订阅选择一路，Claude 未就绪时使用 Codex', () => {
  expect(availableBriefRoute({
    claude: { agent: 'claude', state: 'not-logged-in' },
    codex: { agent: 'codex', state: 'ready' },
    antigravity: { agent: 'antigravity', state: 'not-running' },
  })).toEqual(CODEX);
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'triumvir-design-gen-'));
  store = new DesignStore(dir);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function adapter(id: AgentId, run: (task: TaskSpec, ctx: RunContext) => string | Promise<string>): AgentAdapter {
  return {
    id,
    async health() { return { id, installed: true, loggedIn: true }; },
    async *run(task, ctx) { yield { kind: 'done', output: await run(task, ctx) }; },
  };
}

function collect(generator: DesignGenerator, id: string, op: DesignOp, rev: number): Promise<DesignProgress[]> {
  return new Promise((resolve, reject) => {
    const events: DesignProgress[] = [];
    generator.generate(id, op, rev, (event) => {
      events.push(event);
      if (event.type === 'done') resolve(events);
    }).catch(reject);
  });
}

it('视频发散隔离通道故障并修复 JSON，单镜头重做沿用 textOnly', async () => {
  let project = await store.create('视频分镜');
  const shot = { id: 'one', name: '标题', kind: 'code', durationFrames: 90, overlays: [], html: '<p>标题</p>', css: '' };
  const nextShot = { ...shot, id: 'other', name: '结尾' };
  const claude = vi.fn((_task: TaskSpec, ctx: RunContext) => {
    expect(ctx.textOnly).toBe(true);
    return JSON.stringify({ name: '分镜', shots: [shot, nextShot] });
  }).mockReturnValueOnce('invalid json').mockReturnValueOnce(JSON.stringify({ name: '分镜', shots: [shot, nextShot] }))
    .mockReturnValueOnce(JSON.stringify({ ...shot, id: 'ignored', name: '新标题' }));
  const codex = vi.fn(() => { throw new Error('模拟订阅异常'); });
  const generator = new DesignGenerator(store, dir, {
    claude: adapter('claude', claude), codex: adapter('codex', codex), antigravity: adapter('antigravity', codex),
  });
  const events = await collect(generator, project.id, {
    kind: 'video-diverge', prompt: '短片', format: { aspectRatio: '16:9', fps: 30 }, routes: [CLAUDE, CODEX],
  }, project.rev);
  expect(claude).toHaveBeenCalledTimes(2);
  expect(claude.mock.calls[0][1].textOnly).toBe(true);
  expect(claude.mock.calls[0][1].systemPromptAppend).toContain('.shot-root');
  expect(claude.mock.calls[0][1].systemPromptAppend).toContain('body 和 :root 选择器不会命中');
  expect(claude.mock.calls[1][0].prompt).toContain('请修正');
  expect(codex).toHaveBeenCalledTimes(1);
  expect(events.filter((event) => event.type === 'video-card')).toHaveLength(1);
  expect(events.find((event) => event.type === 'error')).toMatchObject({ route: { agent: 'codex' } });
  project = await store.open(project.id);
  const [card] = project.cards;
  const redo = await collect(generator, project.id, {
    kind: 'video-redo-shot', cardId: card.id, shotId: 'one', description: '改标题', route: CLAUDE,
  }, project.rev);
  expect(redo).toContainEqual(expect.objectContaining({
    type: 'video-card', card: expect.objectContaining({ id: card.id, timeline: expect.objectContaining({
      shots: [{ ...shot, name: '新标题' }, nextShot],
    }) }),
  }));
  expect((await store.open(project.id)).cards).toHaveLength(1);
});

it('Windows 上 Antigravity 超长提示词改走默认模型并如实显示通道', async () => {
  const select = antigravity.antigravityTextModel;
  const platform = vi.spyOn(antigravity, 'antigravityTextModel').mockImplementation(
    (model, prompt) => select(model, prompt, 'win32'),
  );
  try {
    const project = await store.create('Windows RPC');
    const route: DesignRoute = { agent: 'antigravity', channel: 'subscription', provider: 'google', model: 'pro' };
    const original = '设计一个概览。'.repeat(4_000);
    const provider = adapter('antigravity', (task) => {
      expect(task.model).toBeUndefined();
      expect(JSON.parse(task.prompt)).toEqual({ text: original });
      return JSON.stringify({
        brief: { summary: '概览', pages: [{ id: 'home', name: '首页', purpose: '概览' }], audience: '', keywords: [], avoid: [] },
        mockData: {},
      });
    });
    const generator = new DesignGenerator(store, dir, { claude: provider, codex: provider, antigravity: provider }, route);
    const op = { kind: 'brief', text: original } as const;
    const [estimate] = await generator.estimate(project.id, op);
    expect(estimate.route.model).toBeUndefined();
    expect(estimate.quotaHint).toContain('提示词过长，将使用 Antigravity 的默认模型');
    const events = await collect(generator, project.id, op, project.rev);
    expect(events.map(({ type }) => type)).toEqual(['started', 'brief', 'done']);
    expect(events[0]).toMatchObject({ route: { model: undefined } });
  } finally {
    platform.mockRestore();
  }
});

it('简报修复一次，发散隔离失败，局改提交子卡片，扩页只增加目标页面', async () => {
  const initial = await store.create('组合');
  const calls: { task: TaskSpec; ctx: RunContext }[] = [];
  const fail = adapter('codex', () => { throw new Error('offline'); });
  const generator = new DesignGenerator(store, dir, {
    claude: adapter('claude', async (task, ctx) => {
      calls.push({ task, ctx });
      expect(await readdir(task.cwd)).toEqual([]);
      if (calls.length === 1) return '无法解析的内容';
      if (calls.length === 2) return JSON.stringify({
        brief: {
          summary: '虚构投资产品', pages: [
            { id: 'dashboard', name: '概览', purpose: '查看组合' }, { id: 'holdings', name: '持仓', purpose: '查看持仓' },
          ], audience: '个人投资者', keywords: ['简洁'], avoid: [],
        },
        mockData: { sample: ['模拟值'] },
      });
      if (calls.length === 3) return JSON.stringify(sampleSpec());
      if (calls.length === 4) return JSON.stringify([{ op: 'add', path: '', value: { id: 'dashboard-header', type: 'header', title: '新的标题' } }]);
      return JSON.stringify({ page: { id: 'holdings', name: '持仓', layout: 'sidebar', blocks: [] } });
    }),
    codex: fail,
    antigravity: adapter('antigravity', () => { throw new Error('API route should never be invoked'); }),
  });
  const brief = await collect(generator, initial.id, { kind: 'brief', text: '  原话  ' }, 0);
  expect(brief.map((event) => event.type)).toEqual(['started', 'brief', 'done']);
  expect(calls[1].task.prompt).toContain('请修正');
  expect(calls[1].ctx).toMatchObject({ textOnly: true, skipPreamble: true, mcpUrl: '' });
  expect(calls[1].task.resumeSessionId).toBeUndefined();
  expect(await store.open(initial.id)).toMatchObject({ brief: { rawInput: '  原话  ' }, mockData: { sample: ['模拟值'] }, rev: 1 });
  const fork = await collect(generator, initial.id, { kind: 'diverge', routes: [CLAUDE, CODEX, GEMINI_API] }, 1);
  expect(fork).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'error', route: expect.objectContaining({ agent: 'codex' }), error: expect.objectContaining({ code: 'AGENT_FAILED' }) }),
    expect.objectContaining({ type: 'error', route: GEMINI_API, error: expect.objectContaining({ code: 'NOT_IMPLEMENTED' }) }),
  ]));
  const parent = fork.find((event) => event.type === 'card')?.card as CandidateCard;
  expect(parent.route?.model).toBe('opus');
  const path = '/pages/0/blocks/0';
  const annotated = await store.save(initial.id, 2, [
    { op: 'add', path: '/cards/0/annotations/-', value: { id: 'a', path, text: '改标题', createdAt: 0 } },
    { op: 'add', path: '/cards/0/annotations/-', value: { id: 'b', path: '/pages/0/blocks/1', text: '无关批注', createdAt: 0 } },
  ]);
  const refine = await collect(generator, initial.id, { kind: 'refine', parentCardId: parent.id, path,
    variants: 1, routes: [CLAUDE], annotationIds: ['a', 'b'],
  }, annotated.rev);
  const payload = JSON.parse(calls[3].task.prompt);
  expect(payload).toMatchObject({ fragment: parent.spec.pages[0].blocks[0], annotations: [{ path: '', text: '改标题' }] });
  expect(payload).not.toHaveProperty('mockData');
  expect(calls[3].task.model).toBe('haiku');
  const child = refine.find((event) => event.type === 'card');
  expect(child).toMatchObject({ rev: 4, edge: { from: parent.id }, card: { origin: 'refine' } });
  expect(child?.card.spec.pages[0].blocks).toHaveLength(2);
  expect(child?.card.spec.pages[0].blocks[0].title).toBe('新的标题');
  const expanded = await collect(generator, initial.id, { kind: 'expand', parentCardId: parent.id,
    pageId: 'holdings', route: CLAUDE,
  }, 4);
  const newCard = expanded.find((event) => event.type === 'card');
  expect(newCard).toMatchObject({ rev: 5, edge: { from: parent.id }, card: { origin: 'expand' } });
  expect(newCard?.card.spec.pages[0]).toEqual(parent.spec.pages[0]);
  expect(newCard?.card.spec.pages[1].id).toBe('holdings');
});

it('取消停止提交，旧 rev 与 API 专用路由返回结构化错误', async () => {
  const project = await store.create('取消');
  const wait = adapter('claude', async (_task, ctx) => {
    await setTimeout(1000, undefined, { signal: ctx.signal });
    throw new Error('取消失败');
  });
  const generator = new DesignGenerator(store, dir, { claude: wait, codex: wait, antigravity: wait });
  const brief = { kind: 'brief', text: '项目说明' } as const;
  await expect(generator.generate(project.id, brief, 5, () => {})).rejects.toMatchObject({ code: 'CONFLICT' });
  const api: UiDesignOp = { kind: 'diverge', routes: [GEMINI_API] };
  await expect(generator.estimate(project.id, api)).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  await expect(generator.generate(project.id, api, 0, () => {})).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  const events = await new Promise<DesignProgress[]>((resolve, reject) => {
    const seen: DesignProgress[] = [];
    generator.generate(project.id, brief, 0, (event) => {
      seen.push(event);
      if (event.type === 'started') generator.cancel(event.taskId);
      if (event.type === 'done') resolve(seen);
    }).catch(reject);
  });
  expect(events[1]).toMatchObject({ type: 'error', error: { code: 'CANCELLED' } });
  expect(await store.open(project.id)).toMatchObject({ rev: 0, cards: [] });
});
