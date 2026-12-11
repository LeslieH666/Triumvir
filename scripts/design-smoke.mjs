// 用法：node scripts/design-smoke.mjs [codex|claude|antigravity] [--brief-only|--image|--video|--p4|--slides-only]
// 需要本机已登录对应订阅。会消耗订阅额度，在临时目录创建并清理测试项目。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';

const [agent = 'codex', mode, ...extra] = process.argv.slice(2);
const providers = { codex: 'openai', claude: 'anthropic', antigravity: 'google' };
if (!Object.hasOwn(providers, agent) || (mode !== undefined && !['--brief-only', '--image', '--video', '--p4', '--slides-only'].includes(mode)) || extra.length) {
  console.error('用法：node scripts/design-smoke.mjs [codex|claude|antigravity] [--brief-only|--image|--video|--p4|--slides-only]');
  process.exit(2);
}
const slidesOnly = mode === '--slides-only';
const p4Only = mode === '--p4' || slidesOnly;
if (p4Only && agent === 'claude') {
  console.error('P4 冒烟仅支持 Codex 或 Antigravity 订阅');
  process.exit(2);
}
const briefOnly = mode === '--brief-only';
const imageOnly = mode === '--image';
const videoOnly = mode === '--video';
const route = { agent, channel: 'subscription', provider: providers[agent] };
const userData = await mkdtemp(join(tmpdir(), 'triumvir-design-smoke-'));
const server = await createServer({
  configFile: false, logLevel: 'error', resolve: { alias: { '@shared': join(import.meta.dirname, '..', 'src', 'shared') } },
  server: { middlewareMode: true, hmr: false, ws: false },
});
try {
  const [{ DesignStore }, { DesignGenerator }, { adapters }, quotaModule] = await Promise.all([
    server.ssrLoadModule('/src/main/design/store.ts'),
    server.ssrLoadModule('/src/main/design/generate.ts'),
    server.ssrLoadModule('/src/main/agents/registry.ts'),
    server.ssrLoadModule('/src/main/quota/' + agent + '.ts'),
  ]);
  const getQuota = async (label) => {
    const signal = AbortSignal.timeout(10_000);
    try {
      const quota = await (agent === 'codex' ? quotaModule.fetchCodexQuota(signal)
        : agent === 'claude' ? quotaModule.fetchClaudeQuota(signal) : quotaModule.fetchAntigravityQuota(undefined, signal));
      console.log(label, JSON.stringify(quota.ok
        ? { fiveHour: quota.fiveHour, weekly: quota.weekly, activeGroup: quota.activeGroup, stale: quota.stale }
        : { status: '当前无法读取订阅额度', reason: quota.error }));
    } catch {
      console.log(label, '当前无法读取订阅额度');
    }
  };

  const store = new DesignStore(userData);
  const generator = new DesignGenerator(store, userData, adapters, route, !briefOnly && !videoOnly && !p4Only);
  let project = await store.create('金融投资概览 · 订阅冒烟');
  const run = async (op) => {
    console.log(op.kind, JSON.stringify(await generator.estimate(project.id, op)));
    await new Promise((resolve, reject) => {
      let failure;
      generator.generate(project.id, op, project.rev, (progress) => {
        if (progress.type === 'error') failure = progress.error;
        if (progress.type === 'brief') console.log('  简报', progress.brief.pages.length, '页，rev', progress.rev);
        if (progress.type === 'card') console.log('  候选', progress.card.spec.name, 'rev', progress.rev, progress.edge ? '已连接父卡片' : '');
        if (progress.type === 'image-card') console.log('  图片', progress.card.name, 'rev', progress.rev, '资产', progress.assets.length);
        if (progress.type === 'slides-card') console.log('  幻灯片', progress.card.spec.name, progress.card.spec.slides.length, '页，rev', progress.rev);
        if (progress.type === 'review') console.log('  互评写入', progress.reviews.length, '条，rev', progress.rev);
        if (progress.type === 'done') {
          if (failure) reject(new Error(failure.code + ' · ' + failure.message));
          else resolve();
        }
      }).catch(reject);
    });
    project = await store.open(project.id);
  };

  await getQuota('订阅额度（前）');
  try {
    if (p4Only) {
      await run({ kind: 'slides-diverge', aspectRatio: '16:9', routes: [route],
        prompt: 'Return a compact two-slide deck for a fictional neighborhood library: a title slide and a bullets slide. Use system-ui and ui-monospace, short text blocks, no assets or chart data.' });
      const own = project.cards[0];
      if (project.rev !== 1 || project.cards.length !== 1 || own?.kind !== 'slides' || own.spec.slides.length !== 2) {
        throw new Error('幻灯片发散未按预期落盘');
      }
      if (slidesOnly) {
        console.log('幻灯片真实订阅冒烟通过', JSON.stringify({ slides: own.spec.slides.length, rev: project.rev }));
      } else {
        const otherRoute = agent === 'codex'
          ? { agent: 'antigravity', provider: 'google', channel: 'subscription' }
          : { agent: 'codex', provider: 'openai', channel: 'subscription' };
        const other = { ...own, id: 'smoke-independent', x: 580, route: otherRoute,
          spec: { ...own.spec, name: 'Library outreach', slides: own.spec.slides.map((page, index) =>
            index ? { ...page, title: 'Activities for new members' } : page) } };
        project = await store.update(project.id, (current) => ({ ...current, cards: [...current.cards, other] }));
        await run({ kind: 'cross-review', cardIds: [own.id, other.id], routes: [route] });
        const [self, reviewed] = project.cards;
        if (project.rev !== 3 || self.reviews?.length || reviewed.reviews?.length !== 1 || reviewed.reviews[0].route.agent !== agent) {
          throw new Error('互评结果、作者过滤或项目版本不符合契约');
        }
        console.log('P4 真实订阅冒烟通过', JSON.stringify({ slides: own.spec.slides.length, total: reviewed.reviews[0].scores.total, rev: project.rev }));
      }
    } else if (videoOnly) {
      await run({ kind: 'video-diverge', format: { aspectRatio: '16:9', fps: 30 }, routes: [route],
        prompt: 'Generate exactly one storyboard with one code shot and no overlays. A blue background with a white square moving across the frame for three seconds. Keep the HTML and CSS very short.' });
      const card = project.cards[0];
      if (project.cards.length !== 1 || card?.kind !== 'video' || card.timeline.shots.length !== 1 ||
          card.timeline.shots[0].kind !== 'code' || project.rev !== 1) throw new Error('分镜未按契约保存');
      console.log('视频分镜入库通过', JSON.stringify({ name: card.name, shots: card.timeline.shots.length, rev: project.rev }));
    } else if (imageOnly) {
      await run({ kind: 'image-diverge', prompt: 'Minimal flat blue circle on a plain white background.',
        size: { width: 1024, height: 1024 }, directions: [{ route, mode: agent === 'claude' ? 'svg-only' : 'ai-background' }] });
      const card = project.cards[0];
      if (project.cards.length !== 1 || card?.kind !== 'image' || project.rev !== 1) throw new Error('图片卡片未按契约保存');
      if (agent !== 'claude') {
        const asset = project.assets[0];
        if (project.assets.length !== 1 || !card.composition.layers.some((layer) => layer.resultAssetId === asset?.id)) {
          throw new Error('生成图片未进入资产库');
        }
        const url = await store.assetUrl(project.id, asset.id);
        if (!url.startsWith(`data:${asset.mime};base64,`) || url.length < 128) throw new Error('生成资产不可读取');
        console.log('图片入库通过', JSON.stringify({ mime: asset.mime, id: asset.id, rev: project.rev }));
      } else if (card.composition.layers[0]?.kind !== 'svg') {
        throw new Error('未生成 SVG 图层');
      }
    } else {
      await run({ kind: 'brief', text: '为个人投资者做一个中文投资概览，规划一个页面。展示虚构组合指标和持仓走势，界面简洁。' });
      if (briefOnly) {
        if (!project.brief || !project.mockData || project.rev !== 1 || project.cards.length) {
          throw new Error('简报及模拟数据未按契约保存');
        }
        console.log('brief 冒烟通过', JSON.stringify({
          summary: project.brief.summary, pages: project.brief.pages.map(({ name }) => name),
          mockDataKeys: Object.keys(project.mockData), rev: project.rev,
        }));
      } else {
        await run({ kind: 'diverge', routes: [route] });
        const parent = project.cards.find((card) => card.kind === 'candidate');
        if (!parent?.spec.pages[0].blocks[0]) throw new Error('发散结果缺少可调整的区块');
        const path = '/pages/0/blocks/0';
        project = await store.save(project.id, project.rev, [{
          op: 'add', path: '/cards/0/annotations/-',
          value: { id: 'smoke-note', path, text: '将此区块的标题改为「组合概览」', createdAt: Date.now() },
        }]);
        await run({ kind: 'refine', parentCardId: parent.id, path, annotationIds: ['smoke-note'], variants: 1, routes: [route] });
        if (project.cards.length !== 2 || project.edges.length !== 1 || project.edges[0].from !== parent.id ||
            project.cards[1].spec.pages[0].blocks[0].title !== '组合概览') {
          throw new Error('局改结果、派生边或标题不符合预期');
        }
        console.log('冒烟通过：brief → diverge → refine，2 张候选卡片、1 条派生边，rev', project.rev);
      }
    }
  } finally {
    await getQuota('订阅额度（后）');
  }
} catch (error) {
  console.error('冒烟失败：', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await server.close();
  await rm(userData, { recursive: true, force: true });
}
