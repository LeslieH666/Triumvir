import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyBrandPatch } from '@shared/design/brand';
import { applyPatch } from '@shared/design/patch';
import { adoptReviewSuggestionPatch } from '@shared/design/review';
import { sampleSpec } from '@shared/design/test-fixture';
import type { BrandCard, CandidateCard, DesignOperation, DesignProgress, DesignRoute, SlideSpec, VideoCard } from '@shared/design/types';
import type { TaskSpec } from '@shared/types';
import type { AgentAdapter, RunContext } from '../agents/types';
import { DesignGenerator } from './generate';
import { blindReviewInput, parseReviewScores } from './review';
import { DesignStore } from './store';

const CODEX = { agent: 'codex', provider: 'openai', channel: 'subscription' } as const satisfies DesignRoute;
const GOOGLE = { agent: 'antigravity', provider: 'google', channel: 'subscription' } as const satisfies DesignRoute;
const dimensions = { briefFit: 100, coherence: 80, visualHierarchy: 70, originality: 60 };
const review = { alias: 'C1', scores: dimensions, suggestion: '增强首屏的对比度。' };
const svg = '<svg viewBox="0 0 120 120"><script>invalid()</script><circle cx="60" cy="60" r="32" /></svg>';
const { tokens, components } = sampleSpec();
const deck: SlideSpec = { specVersion: 1, name: '简报', aspectRatio: '16:9', tokens, components, slides: [
  { id: 'intro', title: '开场', layout: 'title', blocks: [] },
  { id: 'close', title: '结尾', layout: 'closing', blocks: [] },
] };
const brand: BrandCard = { id: 'brand', kind: 'brand', origin: 'local', annotations: [], x: 0, y: 0, createdAt: 0, spec: {
  specVersion: 1, name: '品牌', logo: { kind: 'svg', svg }, palette: { ...tokens.color, primary: '#dea129' },
  fonts: { family: 'Georgia, serif', mono: 'ui-monospace', weightRegular: 400, weightBold: 700 },
  examples: (['social-avatar', 'business-card'] as const).map((kind) => ({
    id: kind, kind, composition: { width: 120, height: 120, layers: [
      { id: 'logo', kind: 'svg', svg, x: 0, y: 0, width: 120, height: 120, opacity: 1, blendMode: 'normal' },
    ] },
  })),
} };

let dir: string;
let store: DesignStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'triumvir-p4-'));
  store = new DesignStore(dir);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function makeGenerator(reply: (task: TaskSpec, ctx: RunContext) => string) {
  const adapter: AgentAdapter = {
    id: 'codex', async health() { return { id: 'codex', installed: true, loggedIn: true }; },
    async *run(task, ctx) { yield { kind: 'done', output: reply(task, ctx) }; },
  };
  return new DesignGenerator(store, dir, { codex: adapter, claude: adapter, antigravity: adapter }, CODEX, false);
}

function run(generator: DesignGenerator, id: string, op: DesignOperation, rev: number): Promise<DesignProgress[]> {
  return new Promise((resolve, reject) => {
    const events: DesignProgress[] = [];
    generator.generate(id, op, rev, (progress) => {
      events.push(progress);
      if (progress.type === 'done') resolve(events);
    }).catch(reject);
  });
}

function candidate(id: string, route?: DesignRoute): CandidateCard {
  return { kind: 'candidate', id, spec: sampleSpec(), origin: route ? 'diverge' : 'local', route,
    x: 0, y: 0, createdAt: 0, annotations: [] };
}

it('盲评剔除本人和派生方案，在环状边中仍只传临时编号和规格摘要', async () => {
  let project = await store.create('互评');
  const mine = candidate('my-card-id', CODEX);
  const derived = candidate('my-derived-id');
  const other = candidate('other-card-id', GOOGLE);
  other.spec.custom = [{ id: 'private-component-id', html: '<p>source-secret</p>', css: '' }];
  project = await store.update(project.id, (current) => ({
    ...current, cards: [mine, derived, other],
    edges: [{ id: 'e1', from: mine.id, to: derived.id }, { id: 'e2', from: derived.id, to: mine.id }],
  }));
  const { input } = blindReviewInput(project, [mine.id, derived.id, other.id], CODEX.agent);
  expect(input.cards).toMatchObject([{ alias: 'C1', medium: 'ui' }]);
  expect(JSON.stringify(input)).not.toMatch(/my-card-id|my-derived-id|other-card-id|private-component-id|source-secret|codex|antigravity/);
  const reply = vi.fn((_task: TaskSpec, ctx: RunContext) => {
    expect(ctx.textOnly).toBe(true);
    return JSON.stringify({ reviews: [review, { ...review, alias: 'C99' }] });
  });
  const gen = makeGenerator(reply);
  const noTargets = { kind: 'cross-review', routes: [CODEX], cardIds: [mine.id, derived.id] } as const;
  await expect(gen.estimate(project.id, { ...noTargets, routes: [CODEX], cardIds: [...noTargets.cardIds] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  const op = { kind: 'cross-review', cardIds: [mine.id, derived.id, other.id], routes: [CODEX] } satisfies DesignOperation;
  await expect(gen.estimate(project.id, op)).resolves.toMatchObject([{ route: { model: 'gpt-6-luna' }, outputTokens: 230 }]);
  const events = await run(gen, project.id, op, project.rev);
  expect(reply).toHaveBeenCalledTimes(1);
  expect(JSON.parse(reply.mock.calls[0][0].prompt)).toEqual(JSON.parse(JSON.stringify(input)));
  expect(events).toMatchObject([{ type: 'started' }, { type: 'review', cardId: other.id, rev: 2 }, { type: 'done' }]);
  const rated = await store.open(project.id);
  const target = rated.cards[2] as CandidateCard;
  expect(target.reviews?.[0].scores.total).toBe(78);
  const id = target.reviews![0].id;

  await expect(store.save(project.id, 2, [{ op: 'replace', path: '/cards/2/reviews/0/suggestion', value: '伪造' }]))
    .rejects.toMatchObject({ code: 'INVALID_PATCH' });
  const patch = adoptReviewSuggestionPatch(target, id, { id: 'note-1', createdAt: 20 });
  const adopted = await store.save(project.id, 2, patch.map((item) => ({ ...item, path: '/cards/2' + item.path })));
  const annotated = adopted.cards[2] as CandidateCard;
  expect(annotated.annotations).toEqual([{ id: 'note-1', path: '', sourceReviewId: id, text: review.suggestion, createdAt: 20 }]);
  expect(adoptReviewSuggestionPatch(annotated, id, { id: 'note-2', createdAt: 20 })).toEqual([]);
  const removed = await store.save(project.id, 3, [{ op: 'remove', path: '/cards/2' }]);
  expect(removed.cards).toHaveLength(2);
  const reopened = new DesignStore(dir);
  const restored = await reopened.save(project.id, 4, [{ op: 'add', path: '/cards/-', value: annotated }]);
  expect(restored.cards[2]).toEqual(annotated);
  const edited = await store.save(project.id, 5, [{ op: 'replace', path: '/cards/2/spec/name', value: '变更后' }]);
  expect(edited.cards[2]).toMatchObject({ reviews: [], annotations: annotated.annotations });
  const newNotes = adoptReviewSuggestionPatch(target, id, { id: 'another-note', createdAt: 20 });
  expect(newNotes).toHaveLength(1);
});

it('评分只接受四个 0–100 整数，跳过未知、歧义和坏评分并计算总分', () => {
  const aliases = new Set(['C1', 'C2', 'C3', 'C4']);
  expect(parseReviewScores({ reviews: [
    review, { ...review, alias: 'C2', scores: { ...dimensions, coherence: 100.1 } },
    { ...review, alias: 'C3' }, { ...review, alias: 'C3', suggestion: '不一致' },
    { ...review, alias: 'C99' }, { ...review, alias: 'C4', suggestion: '   ' },
  ] }, aliases)).toEqual([{ ...review, scores: { ...dimensions, total: 78 } }]);
  expect(() => parseReviewScores({ reviews: [{ ...review, scores: { ...dimensions, coherence: '80' } }] }, aliases)).toThrow('有效评分');
  expect(() => parseReviewScores({ reviews: [] }, aliases)).toThrow('有效评分');
});

it('幻灯片发散和单页收敛保留其他页、资产/主题和稳定页 ID', async () => {
  const project = await store.create('幻灯片');
  const refined = { ...deck.slides[1], title: '下一步' };
  const gen = makeGenerator(vi.fn().mockReturnValueOnce(JSON.stringify(deck)).mockReturnValueOnce(JSON.stringify({ slides: [refined] })));
  const slides = await run(gen, project.id, { kind: 'slides-diverge', prompt: '简报', routes: [CODEX], aspectRatio: '16:9' }, 0);
  const parent = slides.find((event) => event.type === 'slides-card')?.card;
  expect(parent?.spec).toEqual(deck);
  const events = await run(gen, project.id, { kind: 'slides-refine', parentCardId: parent!.id, slideId: 'close',
    routes: [CODEX], variants: 1, annotationIds: [] }, 1);
  expect(events.find((event) => event.type === 'slides-card')).toMatchObject({
    rev: 2, edge: { from: parent!.id }, card: { spec: { ...deck, slides: [deck.slides[0], refined] }, origin: 'refine' },
  });
  expect((await store.open(project.id)).edges).toHaveLength(1);
});

it('品牌套件净化标志和应用示例，纯补丁应用到 UI 和幻灯片时保留排版尺度', async () => {
  const project = await store.create('品牌');
  const gen = makeGenerator(() => JSON.stringify(brand.spec));
  const events = await run(gen, project.id, { kind: 'brand-diverge', prompt: '品牌', routes: [CODEX] }, 0);
  const item = events.find((event) => event.type === 'brand-card')?.card;
  expect(item).toBeDefined();
  expect(JSON.stringify(item!.spec)).not.toContain('script');
  expect(JSON.stringify(item!.spec)).toContain('circle');
  const ui = candidate('ui');
  const slides = { kind: 'slides' as const, id: 'slides', origin: 'local' as const, x: 0, y: 0, createdAt: 0, annotations: [], spec: deck };
  for (const target of [ui, slides]) {
    const patch = applyBrandPatch(item!, target);
    expect(applyPatch(target.spec, patch)).toEqual({ ...target.spec, tokens: { ...target.spec.tokens,
      color: item!.spec.palette, font: { ...target.spec.tokens.font, ...item!.spec.fonts } } });
  }
  expect(ui.spec.tokens).toEqual(tokens);
  expect(deck.tokens).toEqual(tokens);
});

it('旧项目第一次保存时保留派生与混搭血缘，移除父卡及边后仍保持盲评', async () => {
  let project = await store.create('历史作者');
  const cards = [candidate('source-a', CODEX), candidate('source-b', GOOGLE), candidate('mix'), candidate('child')];
  project = { ...project, cards, edges: [
    { id: 'a-m', from: 'source-a', to: 'mix' }, { id: 'b-m', from: 'source-b', to: 'mix' }, { id: 'm-c', from: 'mix', to: 'child' },
  ] };
  const path = join(dir, 'design', project.id, 'project.json');
  await writeFile(path, JSON.stringify(project));
  await store.save(project.id, 0, [
    { op: 'remove', path: '/cards/0' }, { op: 'remove', path: '/cards/0' }, { op: 'remove', path: '/cards/0' },
    { op: 'replace', path: '/edges', value: [] },
  ]);
  const reopened = await new DesignStore(dir).open(project.id);
  expect(reopened.cards.map(({ id }) => id)).toEqual(['child']);
  expect(reopened).not.toHaveProperty('reviewAuthors');
  expect(blindReviewInput(reopened, ['child'], 'codex').aliases.size).toBe(0);
  expect(blindReviewInput(reopened, ['child'], 'antigravity').aliases.size).toBe(0);
  expect(blindReviewInput(reopened, ['child'], 'claude').aliases.size).toBe(1);
  expect(JSON.parse(await readFile(path, 'utf8')).reviewAuthors).toContainEqual(['child', ['antigravity', 'codex']]);
  await expect(store.save(project.id, 1, [{ op: 'remove', path: '/reviewAuthors' }])).rejects.toMatchObject({ code: 'INVALID_PATCH' });
});

it('原位重做视频镜头会使新增作者的评分失效，并持久化其评审排除资格', async () => {
  let project = await store.create('在途作者');
  const shot = { kind: 'code', id: 'opening', name: 'Opening', durationFrames: 90, html: '<p>Opening</p>', css: '', overlays: [] } as const;
  const card: VideoCard = {
    id: 'video', kind: 'video', route: CODEX, origin: 'diverge', x: 0, y: 0, createdAt: 0, name: 'Video',
    timeline: { aspectRatio: '16:9', fps: 30, shots: [{ ...shot, overlays: [] }] },
  };
  project = await store.update(project.id, (current) => ({ ...current, cards: [card] }));
  const gen = makeGenerator(vi.fn()
    .mockReturnValueOnce(JSON.stringify({ reviews: [review] }))
    .mockReturnValueOnce(JSON.stringify(shot)));
  const reviewed = await run(gen, project.id, { kind: 'cross-review', cardIds: [card.id], routes: [GOOGLE] }, 1);
  expect(reviewed.find((event) => event.type === 'review')).toBeDefined();
  const revised = await run(gen, project.id, { kind: 'video-redo-shot', cardId: card.id, shotId: shot.id,
    description: '重新做开场', route: GOOGLE }, 2);
  expect(revised.find((event) => event.type === 'video-card')).toMatchObject({ card: { route: CODEX, reviews: [] }, rev: 3 });
  const reopened = await new DesignStore(dir).open(project.id);
  expect(blindReviewInput(reopened, [card.id], 'codex').aliases.size).toBe(0);
  expect(blindReviewInput(reopened, [card.id], 'antigravity').aliases.size).toBe(0);
  expect(blindReviewInput(reopened, [card.id], 'claude').aliases.size).toBe(1);
});
