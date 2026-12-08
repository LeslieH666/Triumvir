import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DesignProgress, DesignRoute, ImageCard, ImageDesignOp, ImageDirection } from '@shared/design/types';
import type { AgentAdapter } from '../agents/types';
import { DesignGenerator } from './generate';
import { ImageApiSettings } from './image-api';
import { imageBytes, MAX_ASSET_BYTES } from './image-bytes';
import { ImageGenerator, type ImageRasterizer } from './image-generate';
import { subscriptionImage } from './image-subscription';
import { DesignStore } from './store';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 30"><rect width="40" height="30"/></svg>';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c4xkAAAAASUVORK5CYII=', 'base64');
const openai = { agent: 'codex', provider: 'openai', channel: 'api' } as const;
const gemini = { agent: 'antigravity', provider: 'google', channel: 'api' } as const;
const antigravity = { ...gemini, channel: 'subscription' } as const;
const claude = { agent: 'claude', provider: 'anthropic', channel: 'subscription' } as const;
const operation = (...directions: ImageDirection[]): Extract<ImageDesignOp, { kind: 'image-diverge' }> => ({
  kind: 'image-diverge', prompt: '封面概念', size: { width: 400, height: 300 }, directions,
});
const size = { width: 400, height: 300 };
let dir: string;
let store: DesignStore;
let settings: ImageApiSettings;
let media: string;
let generators: DesignGenerator[];

const sendApi = vi.fn<typeof import('./image-api').requestApiImage>(async () => imageBytes(PNG));
const raster = vi.fn<ImageRasterizer['raster']>(async () => imageBytes(PNG));
const composition = vi.fn<ImageRasterizer['composition']>(async () => imageBytes(PNG));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'design-image-gen-'));
  store = new DesignStore(dir);
  generators = [];
  media = join(dir, 'result image.png');
  await writeFile(media, PNG);
  settings = new ImageApiSettings(dir, {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s.split('').reverse().join('')),
    decryptString: (b) => b.toString().split('').reverse().join(''),
  });
  settings.set({ provider: 'openai', model: 'gpt-image-2.6-flare', apiKey: 'fake-openai-key' });
  settings.set({ provider: 'google', model: 'gemini-nano-banana-2.1', apiKey: 'fake-gemini-key' });
  vi.clearAllMocks();
});
afterEach(async () => {
  for (const generator of generators) generator.dispose();
  await rm(dir, { recursive: true, force: true });
});

function adapter(id: AgentAdapter['id'], run: AgentAdapter['run']): AgentAdapter {
  return { id, run, async health() { return { id, installed: true, loggedIn: true }; } };
}

function setup(): DesignGenerator {
  const adapters = {
    codex: adapter('codex', async function* () { throw new Error('unexpected subscription'); }),
    claude: adapter('claude', async function* (_, ctx) {
      expect(ctx.textOnly).toBe(true);
      yield { kind: 'done', output: '```svg\n' + svg + '\n```' };
    }),
    antigravity: adapter('antigravity', async function* (_, ctx) {
      expect(ctx.designImage).toBeDefined();
      yield { kind: 'done', output: 'path in free text is ignored',
        media: [{ kind: 'image', path: media, uri: pathToFileURL(media).href }] };
    }),
  };
  const image = new ImageGenerator(store, dir, adapters, { composition, raster }, settings, sendApi);
  const generator = new DesignGenerator(store, dir, adapters, claude, true, image);
  generators.push(generator);
  return generator;
}

function collect(generator: DesignGenerator, id: string, op: ImageDesignOp, rev: number, token?: string): Promise<DesignProgress[]> {
  return new Promise((resolve, reject) => {
    const events: DesignProgress[] = [];
    generator.generate(id, op, rev, (event) => {
      events.push(event);
      if (event.type === 'done') resolve(events);
    }, token).catch(reject);
  });
}

it('付费报价绑定规范化操作、项目、版本、配置，有效期内同一 token 只能调用一次', async () => {
  const g = setup();
  const first = await store.create('P2');
  const other = await store.create('P2 other');
  const op = operation({ route: openai, mode: 'ai-background' }, { route: gemini, mode: 'ai-assets' });
  const [a, b] = await g.estimate(first.id, op);
  expect(a.costUsd).toBeGreaterThan(0);
  expect(a.confirmation).toEqual(b.confirmation);
  const token = a.confirmation!.token;
  const required = { code: 'PRICE_CONFIRMATION_REQUIRED' };
  await expect(g.generate(first.id, op, 0, vi.fn())).rejects.toMatchObject(required);
  await expect(g.generate(other.id, op, 0, vi.fn(), token)).rejects.toMatchObject(required);
  await expect(g.generate(first.id, { ...op, prompt: '改词' }, 0, vi.fn(), token)).rejects.toMatchObject(required);
  settings.set({ provider: 'openai', model: 'gpt-image-2.6-flare', apiKey: 'rotated' });
  await expect(g.generate(first.id, op, 0, vi.fn(), token)).rejects.toMatchObject(required);
  const [rotated] = await g.estimate(first.id, op);
  await store.save(first.id, 0, [{ op: 'replace', path: '/name', value: '更新' }]);
  await expect(g.generate(first.id, op, 0, vi.fn(), rotated.confirmation!.token)).rejects.toMatchObject(required);
  await expect(g.generate(first.id, op, 1, vi.fn(), rotated.confirmation!.token)).rejects.toMatchObject(required);
  const now = vi.spyOn(Date, 'now');
  const [expired] = await g.estimate(first.id, op);
  now.mockReturnValue(expired.confirmation!.expiresAt);
  try {
    await expect(g.generate(first.id, op, 1, vi.fn(), expired.confirmation!.token)).rejects.toMatchObject(required);
  } finally {
    now.mockRestore();
  }
  expect(sendApi).not.toHaveBeenCalled();
  const [fresh] = await g.estimate(first.id, { ...op, prompt: ' 封面概念 ' });
  const starts = await Promise.allSettled([
    collect(g, first.id, { ...op, referenceAssetIds: [] }, 1, fresh.confirmation!.token),
    collect(g, first.id, op, 1, fresh.confirmation!.token),
  ]);
  expect(starts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(starts.find((r) => r.status === 'rejected')).toMatchObject({ reason: required });
  expect(sendApi).toHaveBeenCalledTimes(2);
  const result = await store.open(first.id);
  expect(result).toMatchObject({ rev: 3, cards: [{ kind: 'image' }, { kind: 'image' }] });
  expect(result.assets).toHaveLength(2);
  await expect(store.assetUrl(first.id, result.assets[0].id)).resolves.toBe(`data:image/png;base64,${PNG.toString('base64')}`);
});

it('付费调用前准备草图期间出现新 rev 时拒绝发送请求', async () => {
  const g = setup();
  const project = await store.create('报价后改动');
  const op = operation({ route: openai, mode: 'sketch-to-image', sketchSvg: svg });
  const [quote] = await g.estimate(project.id, op);
  raster.mockImplementationOnce(async () => {
    await store.save(project.id, 0, [{ op: 'replace', path: '/name', value: '新版本' }]);
    return imageBytes(PNG);
  });
  const events = await collect(g, project.id, op, 0, quote.confirmation!.token);
  expect(events.find((event) => event.type === 'error')).toMatchObject({ error: { code: 'PRICE_CONFIRMATION_REQUIRED' } });
  expect(sendApi).not.toHaveBeenCalled();
  expect(await store.open(project.id)).toMatchObject({ rev: 1, assets: [], cards: [] });
});

it('各方向产出纯 SVG、底图加叠层和带草图参考资产的图像', async () => {
  const g = setup();
  const p = await store.create('Three directions');
  const sketchWithBitmap = svg.replace('</svg>', `<image href="data:image/png;base64,${PNG.toString('base64')}"/></svg>`);
  const events = await collect(g, p.id, operation(
    { route: claude, mode: 'svg-only' },
    { route: antigravity, mode: 'ai-background' },
    { route: antigravity, mode: 'sketch-to-image', sketchSvg: sketchWithBitmap },
  ), 0);
  expect(events.filter((event) => event.type === 'error')).toEqual([]);
  const cards = events.filter((event) => event.type === 'image-card');
  const vector = cards.find((event) => event.card.route?.agent === 'claude');
  expect(vector?.card.composition.layers.map((layer) => layer.kind)).toEqual(['svg']);
  const background = cards.find((event) => event.card.composition.layers.length === 3);
  expect(background?.card.composition.layers.map((layer) => layer.kind)).toEqual(['ai', 'svg', 'text']);
  const sketch = cards.find((event) => event.assets.length === 2);
  expect(sketch?.card.composition.layers[0]).toMatchObject({
    referenceAssetIds: [sketch?.assets[0].id], resultAssetId: sketch?.assets[1].id,
  });
  expect(raster).toHaveBeenCalledWith(`data:image/svg+xml;base64,${Buffer.from(sketchWithBitmap).toString('base64')}`, size);
  expect((await store.open(p.id)).assets).toHaveLength(3);
});

it.each([antigravity, openai] satisfies DesignRoute[])('局部重绘按通道裁图或发送原生 mask，并只插入目标区域图层', async (route) => {
  const g = setup();
  const p = await store.create('inpaint');
  await collect(g, p.id, operation({ route: antigravity, mode: 'ai-background' }), 0);
  const parent = (await store.open(p.id)).cards[0] as ImageCard;
  const region = { x: 50, y: 35, width: 100, height: 80 };
  const op = { kind: 'image-inpaint', parentCardId: parent.id, layerId: parent.composition.layers[0].id,
    region, description: '把圆形改成星形', route } as const;
  const [quote] = await g.estimate(p.id, op);
  const events = await collect(g, p.id, op, 1, quote.confirmation?.token);
  const event = events.find((e) => e.type === 'image-card');
  expect(event).toMatchObject({ edge: { from: parent.id }, card: { origin: 'inpaint' }, rev: 2 });
  const layers = event!.card.composition.layers;
  expect([layers[0], ...layers.slice(2)]).toEqual(parent.composition.layers);
  expect(layers[1]).toMatchObject({ ...region, kind: 'ai', resultAssetId: event!.assets.at(-1)!.id });
  expect(composition).toHaveBeenCalledWith(expect.objectContaining({ layers: [parent.composition.layers[0]] }),
    expect.any(Object));
  if (route.channel === 'api') {
    expect(sendApi).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai' }),
      expect.objectContaining({ refs: [expect.objectContaining({ mime: 'image/png' })], mask: expect.objectContaining({ mime: 'image/png' }) }),
      expect.any(AbortSignal));
    expect(raster).toHaveBeenCalledTimes(3);
    expect(event?.assets).toHaveLength(3);
  } else {
    expect(sendApi).not.toHaveBeenCalled();
    expect(raster).toHaveBeenCalledWith(expect.stringMatching(/^data:image\/png/), expect.objectContaining(size), region, false, { width: region.width, height: region.height });
    expect(event?.assets).toHaveLength(2);
  }
  await expect(g.estimate(p.id, { ...op, region: { ...region, x: 350 } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
});

it('Gemini 大选区先缩放再校验，损坏的裁图在付费请求前拦截', async () => {
  const g = setup();
  const p = await store.create('large crop');
  const canvas = { width: 4096, height: 4096 };
  const created = await collect(g, p.id, { ...operation({ route: antigravity, mode: 'ai-background' }), size: canvas }, 0);
  const parent = created.find((event) => event.type === 'image-card')!.card;
  const region = { x: 200, y: 200, width: 3500, height: 2800 };
  const op = { kind: 'image-inpaint', parentCardId: parent.id, layerId: parent.composition.layers[0].id,
    region, description: '重绘背景', route: gemini } as const;
  const [quote] = await g.estimate(p.id, op);
  raster.mockResolvedValueOnce({ ...imageBytes(PNG), bytes: Buffer.alloc(MAX_ASSET_BYTES + 1) });
  const failed = await collect(g, p.id, op, 1, quote.confirmation!.token);
  expect(failed.find((event) => event.type === 'error')).toMatchObject({ error: { code: 'INVALID_ASSET' } });
  expect(sendApi).not.toHaveBeenCalled();
  expect((await store.open(p.id)).rev).toBe(1);

  const [retry] = await g.estimate(p.id, op);
  const events = await collect(g, p.id, op, 1, retry.confirmation!.token);
  expect(raster).toHaveBeenLastCalledWith(expect.stringMatching(/^data:image\/png/), expect.objectContaining(canvas),
    region, false, { width: 1536, height: 1229 });
  expect(events.find((event) => event.type === 'image-card')?.card.composition.layers[1]).toMatchObject(region);
  expect(sendApi).toHaveBeenCalledTimes(1);
});

it('多轮重做只保存本轮意图，发送的历史和尺寸说明保持有界', async () => {
  const g = setup();
  const p = await store.create('long prompt');
  const op = operation({ route: antigravity, mode: 'ai-assets' });
  let event = (await collect(g, p.id, op, 0)).find((item) => item.type === 'image-card')!;
  expect(event.card.composition.layers[0]).toMatchObject({ prompt: op.prompt });
  let previous = op.prompt;
  for (const char of ['甲', '乙', '丙', '丁']) {
    const description = char.repeat(8000);
    const redo = { kind: 'image-redo-layer', parentCardId: event.card.id, layerId: event.card.composition.layers[0].id,
      description, route: gemini } as const;
    const [quote] = await g.estimate(p.id, redo);
    event = (await collect(g, p.id, redo, event.rev, quote.confirmation!.token)).find((item) => item.type === 'image-card')!;
    expect(event.card.composition.layers[0]).toMatchObject({ prompt: description });
    const prompt = sendApi.mock.lastCall![1].prompt;
    expect(prompt).toContain(previous.slice(-6000));
    expect(prompt).toContain(description);
    expect(prompt.match(/目标构图/g)).toHaveLength(1);
    expect(prompt.length).toBeLessThanOrEqual(16_000);
    previous = description;
  }
});

it.each(['ai-background', 'ai-assets'] as const)('融合模板 %s 的尺寸、坐标和字号均是整数', async (mode) => {
  const g = setup();
  const p = await store.create('pixel alignment');
  const events = await collect(g, p.id, { ...operation({ route: antigravity, mode }), size: { width: 1024, height: 1024 } }, 0);
  const comp = events.find((event) => event.type === 'image-card')!.card.composition;
  for (const layer of comp.layers) {
    expect([layer.x, layer.y, layer.width, layer.height].every(Number.isInteger)).toBe(true);
    if (layer.kind === 'text') expect(layer.fontSize).toBe(47);
  }
});

it('重做位图层保留其位置和其他图层，文本重做在本地完成', async () => {
  const g = setup();
  const p = await store.create('redo');
  const [quote] = await g.estimate(p.id, operation({ route: gemini, mode: 'ai-assets' }));
  await collect(g, p.id, operation({ route: gemini, mode: 'ai-assets' }), 0, quote.confirmation!.token);
  const parent = (await store.open(p.id)).cards[0] as ImageCard;
  const [original, label] = parent.composition.layers;
  const events = await collect(g, p.id, { kind: 'image-redo-layer', parentCardId: parent.id,
    layerId: original.id, description: '换造型', route: antigravity }, 1);
  const edited = events.find((event) => event.type === 'image-card')!;
  expect(edited.card.composition.layers[0]).toMatchObject({
    id: original.id, x: original.x, y: original.y, width: original.width, height: original.height,
  });
  expect(edited.card.composition.layers[1]).toEqual(label);
  const text = await collect(g, p.id, { kind: 'image-redo-layer', parentCardId: parent.id,
    layerId: label.id, description: '改字', route: openai }, 2);
  expect(text.find((event) => event.type === 'image-card')).toMatchObject({
    assets: [], card: { composition: { layers: [original, { ...label, text: '改字' }] } },
  });
  expect(sendApi).toHaveBeenCalledTimes(1);
});

it('订阅 Codex 只从本次线程的新目录取图，忽略文字和历史图片', async () => {
  const existing = '22222222-2222-2222-2222-222222222222';
  const fresh = '11111111-1111-1111-1111-111111111111';
  const root = join(dir, 'generated_images');
  await mkdir(join(root, existing), { recursive: true });
  await writeFile(join(root, existing, 'old.png'), PNG);
  const codex = adapter('codex', async function* (_, ctx) {
    expect(ctx.designImage).toEqual({ referencePaths: [] });
    yield { kind: 'session', sessionId: fresh };
    await mkdir(join(root, fresh));
    await writeFile(join(root, fresh, 'exec-1.png'), PNG);
    yield { kind: 'done', output: 'ignored' };
  });
  const route = { ...openai, channel: 'subscription' } as const;
  const signal = new AbortController().signal;
  expect(await subscriptionImage(codex, route, 'prompt', [], dir, signal, root)).toEqual(imageBytes(PNG));
  const stale = adapter('codex', async function* () {
    yield { kind: 'session', sessionId: existing };
    yield { kind: 'done', output: media };
  });
  await expect(subscriptionImage(stale, route, 'prompt', [], dir, signal, root)).rejects.toMatchObject({ code: 'IMAGE_MISSING' });
});

it('原子入库在项目校验失败或取消时不留下新资产', async () => {
  const project = await store.create('atomic');
  await expect(store.commitImages(project.id, [imageBytes(PNG)], (p) => ({ ...p, name: '' }), new AbortController().signal))
    .rejects.toMatchObject({ code: 'INVALID_PROJECT' });
  const controller = new AbortController();
  await expect(store.commitImages(project.id, [imageBytes(PNG)], (p, assets) => {
    controller.abort();
    return { ...p, assets };
  }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await store.open(project.id)).toMatchObject({ rev: 0, assets: [] });
  expect(await readdir(join(dir, 'design', project.id, 'assets'))).toEqual([]);
  expect(await readFile(media)).toEqual(PNG);
});
