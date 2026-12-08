import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { estimateTokens } from '@shared/context';
import type {
  AssetRef, DesignEdge, DesignEstimate, DesignProgress, DesignProject, DesignRoute, ImageCard, ImageComposition,
  ImageDesignOp, ImageDirection, ImageLayer, ImageRect,
} from '@shared/design/types';
import type { AgentId } from '@shared/types';
import type { AgentAdapter } from '../agents/types';
import { DesignFailure, designError } from './errors';
import { imageApiCost, openAiSize, requestApiImage, type ImageApiSettings, type ResolvedImageApi } from './image-api';
import { imageBytes, imageDataUrl, type RasterImage } from './image-bytes';
import { subscriptionImage } from './image-subscription';
import { assertSketchSvg, safeSvg } from './image-svg';
import { imageOpSchema } from './schema';
import { type DesignStore } from './store';

type Size = Pick<ImageRect, 'width' | 'height'>;
type Send = (event: DesignProgress) => void;
const providers = { claude: 'anthropic', codex: 'openai', antigravity: 'google' } as const;
const MAX_PROVIDER_PROMPT = 16_000;
const MAX_HISTORY_PROMPT = 6_000;
const quoteTTL = 5 * 60_000;

export interface ImageRasterizer {
  raster(source: string, size: Size, crop?: ImageRect, fit?: boolean, cropSize?: Size): Promise<RasterImage>;
  composition(composition: ImageComposition, assets: Record<string, string>): Promise<RasterImage>;
}

interface ImageJob {
  route: DesignRoute;
  direction?: ImageDirection;
  api?: ResolvedImageApi;
  prompt: string;
  refs: string[];
  size: Size;
  vector?: boolean;
  estimate: DesignEstimate;
}
interface ImageWork {
  op: ImageDesignOp;
  jobs: ImageJob[];
  parent?: ImageCard;
  layer?: ImageLayer;
  expiresAt?: number;
}
interface Quote {
  projectId: string;
  rev: number;
  operationHash: string;
  prices: { estimate: DesignEstimate; credentialVersion?: string }[];
  expiresAt: number;
}

function layerBox({ width, height }: Size, x = 0, y = 0) {
  return { width, height, x, y, id: randomUUID(), opacity: 1, blendMode: 'normal' as const };
}

function parentCard(project: DesignProject, id: string): ImageCard {
  const item = project.cards.find((card) => card.id === id);
  if (item?.kind !== 'image') throw new DesignFailure('NOT_FOUND', '找不到图片卡片');
  return item;
}

function layerReferences(layer?: ImageLayer): string[] {
  if (layer?.kind === 'image') return [layer.assetId];
  if (layer?.kind === 'ai') return [layer.resultAssetId, ...layer.referenceAssetIds].filter((id): id is string => !!id);
  return [];
}

function containsRegion(layer: ImageLayer, canvas: Size, region: ImageRect): boolean {
  return region.x >= layer.x && region.y >= layer.y &&
    region.x + region.width <= Math.min(layer.x + layer.width, canvas.width) &&
    region.y + region.height <= Math.min(layer.y + layer.height, canvas.height);
}

function svgResponse(output: string): string {
  const svg = output.trim().replace(/^```(?:svg|xml)?\s*\n|\n```$/gi, '').trim();
  try {
    return safeSvg(svg);
  } catch {
    throw new DesignFailure('INVALID_SPEC', '订阅通道未返回有效的静态 SVG', true);
  }
}

function scaledRegion(region: ImageRect, source: Size, target: Size): ImageRect {
  const x = Math.floor(region.x * target.width / source.width);
  const y = Math.floor(region.y * target.height / source.height);
  return {
    x, y,
    width: Math.ceil((region.x + region.width) * target.width / source.width) - x,
    height: Math.ceil((region.y + region.height) * target.height / source.height) - y,
  };
}

export function isImageOperation(op: { kind?: unknown } | null | undefined): op is ImageDesignOp {
  return op?.kind === 'image-diverge' || op?.kind === 'image-redo-layer' || op?.kind === 'image-inpaint';
}

function parseImageOperation(input: unknown): ImageDesignOp {
  const parsed = imageOpSchema.safeParse(input);
  if (!parsed.success) throw new DesignFailure('INVALID_INPUT', '图片生成参数无效');
  const op = parsed.data;
  return op.kind === 'image-diverge' ? { ...op, referenceAssetIds: [...new Set(op.referenceAssetIds)] } : op;
}

function fingerprint(op: ImageDesignOp): string {
  return createHash('sha256').update(JSON.stringify(op)).digest('hex');
}

function isLocalTextRedo(project: DesignProject, op: ImageDesignOp): boolean {
  if (op.kind !== 'image-redo-layer') return false;
  const parent = project.cards.find((card) => card.id === op.parentCardId);
  return parent?.kind === 'image' && parent.composition.layers.some((layer) => layer.id === op.layerId && layer.kind === 'text');
}

function confirmationRequired(): DesignFailure {
  return new DesignFailure('PRICE_CONFIRMATION_REQUIRED', '请重新估算并确认本次图片生成费用', true);
}

export class ImageGenerator {
  private readonly quotes = new Map<string, Quote>();

  constructor(private readonly store: DesignStore, private readonly userData: string,
    private readonly adapters: Record<AgentId, AgentAdapter>, private readonly rasterizer?: ImageRasterizer,
    private readonly settings?: ImageApiSettings, private readonly sendApi = requestApiImage,
  ) {}

  estimate(project: DesignProject, input: unknown): DesignEstimate[] {
    const work = this.prepare(project, parseImageOperation(input));
    const prices = work.jobs.map(({ api, estimate }) => ({ estimate, credentialVersion: api?.credentialVersion }));
    if (!work.jobs.some((job) => job.api)) return prices.map(({ estimate }) => estimate);
    const now = Date.now();
    for (const [token, quote] of this.quotes) if (quote.expiresAt <= now) this.quotes.delete(token);
    if (this.quotes.size >= 256) this.quotes.delete(this.quotes.keys().next().value!);
    const token = randomUUID();
    const expiresAt = now + quoteTTL;
    this.quotes.set(token, { projectId: project.id, rev: project.rev, operationHash: fingerprint(work.op), prices, expiresAt });
    return work.jobs.map(({ api, estimate }) => api ? { ...estimate, confirmation: { token, expiresAt } } : estimate);
  }

  authorize(project: DesignProject, input: unknown, baseRev: number, token?: string): ImageWork {
    const op = parseImageOperation(input);
    const routes = op.kind === 'image-diverge' ? op.directions.map(({ route }) => route) : [op.route];
    if (!routes.some(({ channel }) => channel === 'api') || isLocalTextRedo(project, op)) return this.prepare(project, op);
    const quote = typeof token === 'string' ? this.quotes.get(token) : undefined;
    if (!quote || project.id !== quote.projectId || project.rev !== baseRev || project.rev !== quote.rev ||
        Date.now() >= quote.expiresAt || quote.operationHash !== fingerprint(op)) {
      throw confirmationRequired();
    }
    let work: ImageWork;
    try {
      work = this.prepare(project, op);
    } catch (error) {
      if (error instanceof DesignFailure && ['API_KEY_REQUIRED', 'UNSUPPORTED_MODEL', 'KEY_STORAGE_UNAVAILABLE'].includes(error.code)) {
        throw confirmationRequired();
      }
      throw error;
    }
    const prices = work.jobs.map(({ api, estimate }) => ({ estimate, credentialVersion: api?.credentialVersion }));
    if (!isDeepStrictEqual(quote.prices, prices)) throw confirmationRequired();
    this.quotes.delete(token!);
    return { ...work, expiresAt: quote.expiresAt };
  }

  private prepare(project: DesignProject, op: ImageDesignOp): ImageWork {
    let parent: ImageCard | undefined;
    let layer: ImageLayer | undefined;
    if (op.kind !== 'image-diverge') {
      parent = parentCard(project, op.parentCardId);
      layer = parent.composition.layers.find((item) => item.id === op.layerId);
      if (!layer) throw new DesignFailure('NOT_FOUND', '找不到要编辑的图层');
      if (op.kind === 'image-inpaint' && !containsRegion(layer, parent.composition, op.region)) {
        throw new DesignFailure('INVALID_INPUT', '重绘范围必须位于画布与目标图层的交集内');
      }
      if (op.kind === 'image-inpaint' && parent.composition.layers.length >= 128) {
        throw new DesignFailure('INVALID_INPUT', '图层已达到上限（128 层），请先删除部分图层后再试');
      }
      if (op.kind === 'image-inpaint' && layer.kind === 'ai' && !layer.resultAssetId) {
        throw new DesignFailure('INVALID_INPUT', '请先生成目标图层，再进行局部重绘');
      }
    }
    const references = op.kind === 'image-diverge' ? op.referenceAssetIds ?? []
      : op.kind === 'image-redo-layer' ? Array.from(new Set(layerReferences(layer))).slice(0, 8) : [];
    if (references.some((id) => !project.assets.some((asset) => asset.id === id))) {
      throw new DesignFailure('INVALID_ASSET', '参考图必须来自当前项目的资产库，最多 8 张');
    }
    const choices = op.kind === 'image-diverge' ? op.directions : [{ route: op.route, mode: undefined }];
    const jobs = choices.map((choice): ImageJob => {
      const { route, mode } = choice;
      const vector = mode === 'svg-only' || (op.kind === 'image-redo-layer' && layer?.kind === 'svg');
      const local = op.kind === 'image-redo-layer' && layer?.kind === 'text';
      if (providers[route.agent] !== route.provider || (route.agent === 'claude' && !vector && !local) ||
          (!local && route.channel === 'api' && (route.provider === 'anthropic' || vector))) {
        throw new DesignFailure('INVALID_ROUTE', '当前所选 Agent 或通道不支持此图片操作（例如 Claude 仅支持纯代码）');
      }
      if (choice.mode === 'sketch-to-image') assertSketchSvg(choice.sketchSvg);
      const api = !local && route.channel === 'api' && route.provider !== 'anthropic'
        ? this.settings?.resolve(route.provider, route.model) : undefined;
      if (!local && route.channel === 'api' && !api) throw new DesignFailure('API_KEY_REQUIRED', '请先前往「设置 → 图片 API」配置图片 API 密钥');
      const actual = { ...route, channel: local ? 'subscription' as const : route.channel, model: api?.model ?? (local ? 'local' : vector
        ? route.model ?? (route.agent === 'claude' ? 'sonnet' : route.agent === 'codex' ? 'gpt-6.2-astra' : 'flash')
        : route.agent === 'codex' ? route.model ?? 'gpt-6.2-astra' : 'gemini-3.1-flash-image') };
      const size = op.kind === 'image-diverge' ? op.size : op.kind === 'image-inpaint'
        ? { width: op.region.width, height: op.region.height }
        : { width: Math.max(1, Math.min(4096, Math.round(layer!.width))), height: Math.max(1, Math.min(4096, Math.round(layer!.height))) };
      let prompt = op.kind === 'image-diverge' ? op.prompt : op.description;
      if (mode === 'ai-background') prompt += '\n绘制作为背景的完整图像，画面下部留出字幕区，不要绘制文字或标志。';
      if (mode === 'sketch-to-image') prompt += '\n第一张参考图是构图草图。保持其布局和形状，将其精绘为成品。';
      if (mode === 'ai-assets') prompt += '\n绘制单个居中、可独立复用的主体，使用透明背景（若通道支持）或纯色背景，不要绘制文字。';
      if (op.kind === 'image-redo-layer' && layer?.kind === 'ai') {
        prompt = `原图层意图：${layer.prompt.slice(-MAX_HISTORY_PROMPT)}\n修改要求：${prompt}`;
      }
      if (op.kind === 'image-inpaint') prompt = `局部重绘参考图：${prompt}。匹配参考图的构图和边缘，保持比例。`;
      if (!local) prompt += `\n目标构图 ${size.width} × ${size.height}。`;
      prompt = prompt.slice(0, MAX_PROVIDER_PROMPT);
      const refs = op.kind === 'image-inpaint' || vector || local ? [] : references;
      const inputTokens = local ? 0 : estimateTokens(prompt);
      return { route: actual, api, prompt, refs, size, vector, direction: choice.mode ? choice : undefined,
        estimate: api ? { route: actual, inputTokens, outputTokens: 0,
          costUsd: imageApiCost(api, inputTokens, refs.length + Number(mode === 'sketch-to-image' || op.kind === 'image-inpaint')) }
          : { route: actual, inputTokens, outputTokens: vector ? 3000 : 0,
            quotaHint: local ? '本地编辑，0 额度消耗' : !vector && route.agent === 'codex'
              ? '走 Codex 订阅通道（内置生图），厂商未提供单图额度换算' : '走订阅通道，厂商未提供单图额度换算' } };
    });
    return { op, jobs, layer, parent };
  }

  async run(taskId: string, project: DesignProject, work: ImageWork, signal: AbortSignal, send: Send): Promise<void> {
    const base = { taskId, projectId: project.id };
    let quotedRev = project.rev;
    const assertPriceRev = async (): Promise<void> => {
      if ((await this.store.open(project.id)).rev !== quotedRev) throw confirmationRequired();
    };
    try {
      await Promise.all(work.jobs.map(async (job) => {
        const timeout = AbortSignal.timeout(240_000);
        const jobSignal = AbortSignal.any([signal, timeout]);
        try {
          send({ ...base, type: 'started', route: job.route });
          jobSignal.throwIfAborted();
          const dir = join(this.userData, 'design-runs');
          await mkdir(dir, { recursive: true });
          const cwd = await mkdtemp(join(dir, 'image-'));
          try {
            const product = await this.render(project, work, job, cwd, jobSignal, assertPriceRev);
            const cardId = randomUUID();
            const edge: DesignEdge | undefined = work.parent && { id: randomUUID(), from: work.parent.id, to: cardId };
            let previousRev: number | undefined;
            const committed = await this.store.commitImages(project.id, product.images, (current, assets) => {
              previousRev = current.rev;
              const live = work.parent && current.cards.find((card) => card.id === work.parent!.id);
              if ((work.parent && (live?.kind !== 'image' || !isDeepStrictEqual(live.composition, work.parent.composition))) ||
                  job.refs.some((ref) => !isDeepStrictEqual(project.assets.find((asset) => asset.id === ref),
                    current.assets.find((asset) => asset.id === ref)))) {
                throw new DesignFailure('CONFLICT', '生成期间基准图片或参考素材已变更，请重试', true);
              }
              const right = (card: DesignProject['cards'][number]): number =>
                card.x + (card.w ?? (card.kind === 'image' ? 420 : card.kind === 'group' ? 800 : 520)) + 60;
              const parentHeight = live?.kind === 'image'
                ? live.h ?? 36 + Math.round((live.w ?? 420) * live.composition.height / live.composition.width) : 0;
              const siblings = live && new Set(current.edges.filter((item) => item.from === live.id).map((item) => item.to));
              const x = live ? Math.max(live.x, ...current.cards.filter((card) => siblings?.has(card.id)).map(right))
                : Math.max(0, ...current.cards.map(right));
              const card: ImageCard = {
                id: cardId, kind: 'image', x, y: live ? live.y + parentHeight + 60 : 0,
                name: work.parent ? `${work.parent.name} · ${work.op.kind === 'image-inpaint' ? '局部重绘' : '图层重做'}`
                  : work.op.kind === 'image-diverge' ? Array.from(work.op.prompt).slice(0, 36).join('') : '图片',
                composition: product.composition(assets), route: job.route, createdAt: Date.now(),
                origin: work.op.kind === 'image-redo-layer' ? 'redo-layer' : work.op.kind === 'image-inpaint' ? 'inpaint' : 'diverge',
              };
              return { ...current, assets: [...current.assets, ...assets], cards: [...current.cards, card],
                edges: edge ? [...current.edges, edge] : current.edges };
            }, jobSignal);
            // Revisions written by other tasks or local editing always invalidate pending paid routes.
            if (previousRev === quotedRev) quotedRev = committed.project.rev;
            send({ ...base, type: 'image-card', card: parentCard(committed.project, cardId), edge,
              assets: committed.assets, rev: committed.project.rev });
          } finally {
            await rm(cwd, { recursive: true, force: true }).catch(() => {});
          }
        } catch (error) {
          const failure = signal.aborted ? new DesignFailure('CANCELLED', '已取消生成', true)
            : timeout.aborted ? new DesignFailure('TIMEOUT', '图片生成超时，请重试', true) : error;
          send({ ...base, type: 'error', route: job.route, error: designError(failure) });
        }
      }));
    } finally {
      send({ ...base, type: 'done' });
    }
  }

  private async render(project: DesignProject, { op, parent, layer, expiresAt }: ImageWork, job: ImageJob, cwd: string, signal: AbortSignal, assertPriceRev: () => Promise<void>,
  ): Promise<{ images: RasterImage[]; composition: (assets: AssetRef[]) => ImageComposition }> {
    if (op.kind === 'image-redo-layer' && layer?.kind === 'text') {
      return { images: [], composition: () => replaceLayer(parent!, { ...layer, text: op.description }) };
    }
    if (job.vector) {
      const svg = await this.askSvg(job, cwd, signal, layer?.kind === 'svg' ? layer.svg : undefined);
      return { images: [], composition: () => layer?.kind === 'svg'
        ? replaceLayer(parent!, { ...layer, svg })
        : { ...job.size, layers: [{ ...layerBox(job.size), kind: 'svg', svg }] } };
    }

    const images: RasterImage[] = [];
    const refs = await Promise.all(job.refs.map(async (id) => this.readReference(project.id, id, !!job.api)));
    if (job.direction?.mode === 'sketch-to-image') {
      const sketch = await this.renderer().raster(`data:image/svg+xml;base64,${Buffer.from(job.direction.sketchSvg).toString('base64')}`, bounded(job.size));
      images.push(sketch);
      refs.unshift(sketch);
    }

    let mask: RasterImage | undefined;
    let cut: ImageRect | undefined;
    let apiSize = job.size;
    if (op.kind === 'image-inpaint') {
      const original = parent!.composition;
      const target = { ...layer!, opacity: 1, blendMode: 'normal' as const };
      const assets = Object.fromEntries(await Promise.all(layerReferences(target).slice(0, 1).map(async (id) =>
        [id, await this.store.assetUrl(project.id, id)] as const)));
      const source = imageDataUrl(await this.renderer().composition({ ...original, background: undefined, layers: [target] }, assets));
      if (job.api?.provider === 'openai') {
        apiSize = { width: original.width, height: original.height };
        const modelSize = openAiSize(apiSize.width, apiSize.height);
        cut = scaledRegion(op.region, original, modelSize);
        const { x, y, width, height } = cut;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${modelSize.width}" height="${modelSize.height}">
          <path fill="white" fill-rule="evenodd" d="M0 0H${modelSize.width}V${modelSize.height}H0Z M${x} ${y}h${width}v${height}h-${width}Z"/></svg>`;
        refs.push(await this.renderer().raster(source, modelSize));
        mask = await this.renderer().raster(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, modelSize);
      } else {
        refs.push(await this.renderer().raster(source, original, op.region, false, bounded(op.region)));
      }
      images.push(refs[0]);
    }

    // 校验待发送、待入库的中间图，避免先扣费再发现素材无法保存。
    for (const image of refs) imageBytes(image.bytes);
    if (mask) imageBytes(mask.bytes);
    signal.throwIfAborted();
    if (job.api) {
      await assertPriceRev();
      signal.throwIfAborted();
      let version: string;
      try {
        version = this.settings!.resolve(job.api.provider, job.api.model).credentialVersion;
      } catch {
        throw confirmationRequired();
      }
      if (job.api.credentialVersion !== version || expiresAt === undefined || Date.now() >= expiresAt) throw confirmationRequired();
    }
    const result = job.api ? await this.sendApi(job.api, { ...apiSize, prompt: job.prompt, refs, mask,
      transparent: job.direction?.mode === 'ai-assets' }, signal)
      : await subscriptionImage(this.adapters[job.route.agent], job.route, job.prompt, refs, cwd, signal);
    const referenceCount = images.length;
    images.push(result);
    if (cut) images.push(await this.renderer().raster(imageDataUrl(result), openAiSize(apiSize.width, apiSize.height), cut));

    return { images, composition: (assets) => {
      const resultAssetId = assets.at(-1)!.id;
      const referenceAssetIds = [...assets.slice(0, referenceCount).map((asset) => asset.id), ...job.refs];
      const ai = { kind: 'ai' as const, prompt: op.kind === 'image-diverge' ? op.prompt : op.description, resultAssetId, referenceAssetIds };
      if (op.kind === 'image-redo-layer') return replaceLayer(parent!, {
        ...layerBox(layer!, layer!.x, layer!.y), id: layer!.id, opacity: layer!.opacity, blendMode: layer!.blendMode, ...ai,
      });
      if (op.kind === 'image-inpaint') {
        const layers = [...parent!.composition.layers];
        layers.splice(layers.findIndex((item) => item.id === layer!.id) + 1, 0,
          { ...layerBox(op.region, op.region.x, op.region.y), opacity: layer!.opacity, blendMode: layer!.blendMode, ...ai });
        return { ...parent!.composition, layers };
      }
      return fusion(op, job.direction!.mode, ai);
    } };
  }

  private renderer(): ImageRasterizer {
    if (!this.rasterizer) throw new DesignFailure('RUNTIME_MISSING', '图片渲染运行时不可用', true);
    return this.rasterizer;
  }

  private async readReference(projectId: string, id: string, api: boolean): Promise<RasterImage> {
    const url = await this.store.assetUrl(projectId, id);
    if (/^data:image\/(png|jpeg|webp);base64,/.test(url) && !api) {
      return imageBytes(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
    }
    return this.renderer().raster(url, { width: 1024, height: 1024 }, undefined, true);
  }

  private async askSvg(job: ImageJob, cwd: string, signal: AbortSignal, previous?: string): Promise<string> {
    let output = '';
    try {
      for await (const event of this.adapters[job.route.agent].run({
        prompt: (job.prompt + (previous ? `\n原图层 SVG：\n${previous.slice(0, MAX_HISTORY_PROMPT)}` : '')).slice(0, MAX_PROVIDER_PROMPT), cwd, model: job.route.model, readOnly: true,
      }, { signal, mcpUrl: '', textOnly: true, systemPromptAppend:
        '请只返回一个带 viewBox 的静态 SVG，使用路径、基本形状和 SVG 文本。无需 Markdown，不使用脚本、样式表或外部素材。' })) {
        if (event.kind === 'tool') throw new DesignFailure('UNEXPECTED_TOOL', 'SVG 设计会话尝试使用外部工具');
        if (event.kind === 'done') output = event.output;
      }
    } catch (error) {
      if (error instanceof DesignFailure) throw error;
      throw new DesignFailure('AGENT_FAILED', 'SVG 设计通道调用失败，请检查登录状态和额度', true);
    }
    return svgResponse(output);
  }
}

function bounded(size: Size): Size {
  const scale = Math.min(1, 1536 / Math.max(size.width, size.height));
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}

function replaceLayer(parent: ImageCard, layer: ImageLayer): ImageComposition {
  return { ...parent.composition, layers: parent.composition.layers.map((item) => item.id === layer.id ? layer : item) };
}

function fusionBox(size: Size, x = 0, y = 0) {
  return layerBox({ width: Math.max(1, Math.round(size.width)), height: Math.max(1, Math.round(size.height)) },
    Math.round(x), Math.round(y));
}

function fusion(op: Extract<ImageDesignOp, { kind: 'image-diverge' }>, mode: ImageDirection['mode'],
  ai: Pick<Extract<ImageLayer, { kind: 'ai' }>, 'kind' | 'prompt' | 'resultAssetId' | 'referenceAssetIds'>,
): ImageComposition {
  const { width, height } = op.size;
  const title = Array.from(op.prompt.split(/[\r\n]/, 1)[0]).slice(0, 48).join('');
  if (mode === 'sketch-to-image') return { ...op.size, layers: [{ ...fusionBox(op.size), ...ai }] };
  const assets = mode === 'ai-assets';
  const fontSize = Math.max(1, Math.round(Math.min(width / 22, height / 13)));
  const layers: ImageLayer[] = [
    { ...(assets ? fusionBox({ width: width * 0.84, height: height * 0.68 }, width * 0.08, height * 0.06)
      : fusionBox(op.size)), ...ai },
  ];
  if (!assets) layers.push({
    ...fusionBox({ width, height: height * 0.24 }, 0, height * 0.76), kind: 'svg',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><rect width="100" height="100" fill="#101820" fill-opacity=".75"/></svg>',
  });
  layers.push({
    ...fusionBox({ width: width * 0.86, height: height * 0.18 }, width * 0.07, height * 0.79), kind: 'text',
    text: title, fontFamily: 'sans-serif', fontWeight: 700, fontSize,
    color: assets ? '#182439' : '#ffffff', align: assets ? 'center' : 'left',
  });
  return { ...op.size, background: assets ? '#f2f0eb' : undefined, layers };
}
