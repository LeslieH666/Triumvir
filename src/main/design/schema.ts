import { z } from 'zod';
import { blockSchema, designSpecSchema } from '@shared/design/spec';
import { DESIGN_PROJECT_SCHEMA_VERSION, DESIGN_SPEC_VERSION } from '@shared/design/types';

const id = z.string().min(1).max(128);
const pointer = z.string().regex(/^(?:\/(?:[^~]|~[01])*)?$/);
const jsonRecord = z.record(z.string(), z.json());
export const routeSchema = z.strictObject({
  agent: z.enum(['claude', 'codex', 'antigravity']),
  channel: z.enum(['subscription', 'api']),
  provider: z.enum(['anthropic', 'openai', 'google']),
  model: z.string().trim().min(1).max(120).optional(),
});
export const briefSchema = z.strictObject({
  summary: z.string().trim().min(1),
  pages: z.array(z.strictObject({ id, name: z.string().trim().min(1), purpose: z.string() })).min(1)
    .refine((pages) => new Set(pages.map((page) => page.id)).size === pages.length),
  audience: z.string(),
  keywords: z.array(z.string()),
  avoid: z.array(z.string()),
  rawInput: z.string(),
});
export const briefResponseSchema = z.strictObject({ brief: briefSchema.omit({ rawInput: true }), mockData: jsonRecord });
export const patchSchema = z.array(z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), path: pointer, value: z.json() }),
  z.strictObject({ op: z.literal('replace'), path: pointer, value: z.json() }),
  z.strictObject({ op: z.literal('remove'), path: pointer }),
]));
export const opSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('brief'), text: z.string().trim().min(1) }),
  z.strictObject({ kind: z.literal('diverge'), routes: z.array(routeSchema).min(1).max(3), pageIds: z.array(id).min(1).optional() }),
  z.strictObject({
    kind: z.literal('refine'), parentCardId: id, path: pointer,
    annotationIds: z.array(id), variants: z.number().int().min(1).max(3), routes: z.array(routeSchema).min(1).max(3),
  }),
  z.strictObject({ kind: z.literal('expand'), parentCardId: id, pageId: id, route: routeSchema }),
]);

const timestamp = z.number().nonnegative();
const cardBase = { id, x: z.number(), y: z.number(), w: z.number().positive().optional(), h: z.number().positive().optional(),
  groupId: id.optional(), createdAt: timestamp };
const asset = z.strictObject({ id, file: z.string(), mime: z.string() });
const layerBase = {
  id, x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(),
  opacity: z.number().min(0).max(1), blendMode: z.enum(['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten']),
};
export const MAX_LAYER_PROMPT = 16_000;
export const MAX_LAYER_SVG = 256_000;
const hex = z.string().regex(/^#[0-9a-f]{6}$/i);
export const imageLayerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...layerBase, kind: z.literal('ai'), prompt: z.string(), referenceAssetIds: z.array(id), resultAssetId: id.optional() }),
  z.strictObject({ ...layerBase, kind: z.literal('svg'), svg: z.string().min(1) }),
  z.strictObject({
    ...layerBase, kind: z.literal('text'), text: z.string(), fontFamily: z.string().min(1), fontSize: z.number().positive(),
    fontWeight: z.number().int().min(1).max(1000).optional(), color: hex, align: z.enum(['left', 'center', 'right']).optional(),
  }),
  z.strictObject({ ...layerBase, kind: z.literal('image'), assetId: id }),
]);
const dimension = z.number().int().min(1).max(4096);
const sizeSchema = z.strictObject({ width: dimension, height: dimension });
const regionSchema = sizeSchema.extend({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() });
const description = z.string().trim().min(1).max(8000);
const sketchSource = z.string().trim().min(1).max(32 * 1024 * 1024);
export const imageCompositionSchema = sizeSchema.extend({
  background: hex.optional(),
  layers: z.array(imageLayerSchema).max(128)
    .refine((layers) => new Set(layers.map((layer) => layer.id)).size === layers.length, '图层 ID 重复'),
});
export const imageOpSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('image-diverge'), prompt: description, size: sizeSchema,
    directions: z.array(z.discriminatedUnion('mode', [
      z.strictObject({ route: routeSchema, mode: z.literal(['svg-only', 'ai-background', 'ai-assets']) }),
      z.strictObject({ route: routeSchema, mode: z.literal('sketch-to-image'), sketchSvg: sketchSource }),
    ])).min(1).max(3),
    referenceAssetIds: z.array(id).max(8).optional(),
  }),
  z.strictObject({ kind: z.literal('image-redo-layer'), parentCardId: id, layerId: id, description, route: routeSchema }),
  z.strictObject({ kind: z.literal('image-inpaint'), parentCardId: id, layerId: id, description, route: routeSchema, region: regionSchema }),
]);
const videoArtifact = z.strictObject({ assetId: id, sourceHash: z.string().regex(/^[0-9a-f]{64}$/) });
const frame = z.number().int().min(0).max(450);
const videoOverlayBase = {
  id, startFrame: frame, endFrame: frame,
  x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), width: dimension, height: dimension,
  color: hex,
};
const videoOverlay = z.discriminatedUnion('kind', [
  z.strictObject({
    ...videoOverlayBase, kind: z.literal(['subtitle', 'text']), text: z.string().min(1).max(2000),
    fontSize: z.number().int().min(1).max(400), align: z.enum(['left', 'center', 'right']).optional(),
  }),
  z.strictObject({
    ...videoOverlayBase, kind: z.literal('chart'), chart: z.enum(['bar', 'line']),
    points: z.array(z.strictObject({ label: z.string().max(120), value: z.number() })).min(1).max(100),
  }),
]);
const videoShotBase = {
  id, name: z.string().trim().min(1).max(160), durationFrames: frame.min(1), overlays: z.array(videoOverlay).max(32),
  transitionToNext: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('cut') }),
    z.strictObject({ kind: z.literal('crossfade'), durationFrames: z.number().int().min(1).max(60) }),
  ]).optional(),
  poster: videoArtifact.optional(), clip: videoArtifact.optional(),
};
export const videoShotSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...videoShotBase, kind: z.literal('code'), html: z.string().min(1).max(64_000), css: z.string().max(64_000),
  }),
  z.strictObject({
    ...videoShotBase, kind: z.literal('ai'), durationFrames: frame.min(90).multipleOf(30),
    prompt: description, referenceAssetIds: z.array(id).max(6),
  }),
]);
const videoFormat = z.strictObject({ aspectRatio: z.enum(['16:9', '9:16']), fps: z.literal(30) });
const subscriptionRoute = routeSchema.extend({ channel: z.literal('subscription') });
const geminiVideoRoute = routeSchema.extend({
  channel: z.literal('api'), provider: z.literal('google'), agent: z.literal('antigravity'),
  model: z.literal('gemini-omni-1.2-flash').optional(),
});
export const videoOpSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('video-diverge'), prompt: description, format: videoFormat, routes: z.array(subscriptionRoute).min(1).max(3) }),
  z.strictObject({ kind: z.literal('video-redo-shot'), cardId: id, shotId: id, description, route: subscriptionRoute }),
  z.strictObject({ kind: z.literal('video-render-shot'), cardId: id, shotId: id, route: geminiVideoRoute.optional() }),
  z.strictObject({ kind: z.literal('video-compose'), cardId: id }),
]);
export const videoTimelineSchema = videoFormat.extend({ shots: z.array(videoShotSchema).min(1).max(12) }).superRefine(({ aspectRatio, shots }, ctx) => {
  if (new Set(shots.map(({ id }) => id)).size !== shots.length) {
    ctx.addIssue({ code: 'custom', path: ['shots'], message: '镜头 ID 重复' });
  }
  const [width, height] = aspectRatio === '16:9' ? [1280, 720] : [720, 1280];
  let incoming = 0;
  for (const [index, shot] of shots.entries()) {
    const path = ['shots', index] as const;
    const transition = shot.transitionToNext;
    const outgoing = transition?.kind === 'crossfade' ? transition.durationFrames : 0;
    if (incoming + outgoing >= shot.durationFrames || (outgoing && !shots[index + 1])) {
      ctx.addIssue({ code: 'custom', path: [...path, 'transitionToNext'], message: '转场必须连接相邻镜头，且重叠帧数之和小于镜头长度' });
    }
    incoming = outgoing;
    if (new Set(shot.overlays.map(({ id }) => id)).size !== shot.overlays.length) {
      ctx.addIssue({ code: 'custom', path: [...path, 'overlays'], message: '叠加层 ID 重复' });
    }
    for (const [overlayIndex, overlay] of shot.overlays.entries()) {
      if (overlay.startFrame >= overlay.endFrame || overlay.endFrame > shot.durationFrames ||
          overlay.x + overlay.width > width || overlay.y + overlay.height > height) {
        ctx.addIssue({ code: 'custom', path: [...path, 'overlays', overlayIndex], message: '叠加层超出镜头帧区间或画布' });
      }
    }
  }
});

const { tokens, components } = designSpecSchema.shape;
const aspectRatio = z.enum(['16:9', '4:3']);
export const slidePageSchema = z.strictObject({
  id, title: z.string().trim().min(1).max(200),
  layout: z.enum(['title', 'bullets', 'image-text', 'chart', 'comparison', 'closing']),
  blocks: z.array(blockSchema).max(30), imageAssetId: id.optional(),
}).refine((slide) => !slide.imageAssetId || slide.layout === 'image-text', { path: ['imageAssetId'] });

export const slideSpecSchema = z.strictObject({
  specVersion: z.literal(DESIGN_SPEC_VERSION), name: z.string().trim().min(1).max(160),
  aspectRatio, tokens, components, slides: z.array(slidePageSchema).min(1).max(24), data: jsonRecord.optional(),
}).superRefine(({ slides, data }, ctx) => {
  const slideIds = new Set<string>();
  for (const [index, slide] of slides.entries()) {
    if (slideIds.has(slide.id)) ctx.addIssue({ code: 'custom', path: ['slides', index, 'id'], message: '幻灯片 ID 重复' });
    slideIds.add(slide.id);
    const ids = new Set<string>();
    const pending = [...slide.blocks];
    while (pending.length) {
      const block = pending.pop()!;
      if (ids.has(block.id) || ids.size >= 100 || block.type === 'custom' || block.customId !== undefined ||
          (block.dataKey !== undefined && (!data || !Object.hasOwn(data, block.dataKey)))) {
        ctx.addIssue({ code: 'custom', path: ['slides', index, 'blocks'], message: '幻灯片区块 ID、类型、数量或数据引用无效' });
        break;
      }
      ids.add(block.id);
      if (block.children) pending.push(...block.children);
    }
  }
});

export const brandSpecSchema = z.strictObject({
  specVersion: z.literal(DESIGN_SPEC_VERSION), name: z.string().trim().min(1).max(160),
  logo: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('asset'), assetId: id }),
    z.strictObject({ kind: z.literal('svg'), svg: z.string().min(1).max(MAX_LAYER_SVG) }),
  ]),
  palette: tokens.shape.color,
  fonts: tokens.shape.font.pick({ family: true, mono: true, weightRegular: true, weightBold: true }),
  examples: z.array(z.strictObject({
    id, kind: z.enum(['business-card', 'social-avatar', 'app-icon']), composition: imageCompositionSchema,
  })).min(2).max(3).refine((examples) => new Set(examples.map(({ id }) => id)).size === examples.length &&
    new Set(examples.map(({ kind }) => kind)).size === examples.length),
});

const reviewRoutes = z.array(routeSchema).min(1).max(3)
  .refine((routes) => new Set(routes.map(({ agent }) => agent)).size === routes.length);
export const p4OpSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cross-review'), cardIds: z.array(id).min(1).max(24)
    .refine((ids) => new Set(ids).size === ids.length), routes: reviewRoutes }),
  z.strictObject({ kind: z.literal('slides-diverge'), prompt: description, aspectRatio, routes: z.array(routeSchema).min(1).max(3) }),
  z.strictObject({ kind: z.literal('slides-refine'), parentCardId: id, slideId: id, annotationIds: z.array(id),
    variants: z.number().int().min(1).max(3), routes: z.array(routeSchema).min(1).max(3) }),
  z.strictObject({ kind: z.literal('brand-diverge'), prompt: description, routes: z.array(routeSchema).min(1).max(3) }),
]);

export const operationSchema = z.discriminatedUnion('kind', [...opSchema.options, ...imageOpSchema.options, ...videoOpSchema.options, ...p4OpSchema.options]);

const annotation = z.strictObject({
  id, path: pointer, text: z.string(), createdAt: timestamp, resolved: z.boolean().optional(), sourceReviewId: id.optional(),
});
const annotations = z.array(annotation).refine((items) => {
  const adopted = items.filter((item) => item.sourceReviewId);
  return adopted.every((item) => item.path === '') &&
    new Set(adopted.map((item) => item.sourceReviewId)).size === adopted.length;
});
const score = z.number().int().min(0).max(100);
export const scoreDimensions = z.strictObject({ briefFit: score, visualHierarchy: score, coherence: score, originality: score });
const reviewScores = scoreDimensions.extend({ total: score }).refine(({ total, ...dims }) =>
  total === Math.round(Object.values(dims).reduce((sum, value) => sum + value, 0) / 4));
const reviews = z.array(z.strictObject({
  id, route: routeSchema, scores: reviewScores, suggestion: z.string().trim().min(1).max(500),
  sourceHash: z.string().regex(/^[0-9a-f]{64}$/), createdAt: timestamp,
})).max(3).refine((items) => new Set(items.map(({ route }) => route.agent)).size === items.length &&
  new Set(items.map(({ id }) => id)).size === items.length).optional();

const card = z.discriminatedUnion('kind', [
  z.strictObject({
    ...cardBase, kind: z.literal('candidate'), spec: designSpecSchema, route: routeSchema.optional(),
    origin: z.enum(['diverge', 'refine', 'expand', 'local', 'mix']), pinned: z.boolean().optional(), thumbnail: id.optional(),
    annotations, reviews,
  }),
  z.strictObject({ ...cardBase, kind: z.literal('reference'), asset, note: z.string().optional() }),
  z.strictObject({ ...cardBase, kind: z.literal('component'), sourceCardId: id, path: pointer }),
  z.strictObject({ ...cardBase, kind: z.literal('group'), label: z.string() }),
  z.strictObject({
    ...cardBase, kind: z.literal('image'), name: z.string().trim().min(1), route: routeSchema.optional(),
    origin: z.enum(['diverge', 'redo-layer', 'inpaint', 'local']),
    composition: imageCompositionSchema, annotations: annotations.optional(), reviews,
  }),
  z.strictObject({
    ...cardBase, kind: z.literal('video'), name: z.string().trim().min(1), route: routeSchema.optional(),
    origin: z.enum(['diverge', 'local']), timeline: videoTimelineSchema, composition: videoArtifact.optional(),
    annotations: annotations.optional(), reviews,
  }),
  z.strictObject({ ...cardBase, kind: z.literal('slides'), spec: slideSpecSchema, route: routeSchema.optional(),
    origin: z.enum(['diverge', 'refine', 'local']), annotations, reviews }),
  z.strictObject({ ...cardBase, kind: z.literal('brand'), spec: brandSpecSchema, route: routeSchema.optional(),
    origin: z.enum(['diverge', 'local']), annotations, reviews }),
]);

export const projectSchema = z.strictObject({
  schemaVersion: z.literal(DESIGN_PROJECT_SCHEMA_VERSION),
  id, name: z.string().trim().min(1), rev: z.number().int().nonnegative(), createdAt: timestamp, updatedAt: timestamp,
  brief: briefSchema.optional(), mockData: jsonRecord.optional(), cards: z.array(card),
  edges: z.array(z.strictObject({ id, from: id, to: id, label: z.string().optional() })),
  assets: z.array(asset), settings: z.strictObject({ crossReview: z.boolean() }),
}).superRefine((project, ctx) => {
  for (const key of ['cards', 'edges', 'assets'] as const) {
    if (new Set(project[key].map((item) => item.id)).size !== project[key].length) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'ID 重复' });
    }
  }
  const assets = new Map(project.assets.map(({ id, mime }) => [id, mime]));
  const isVideo = (id: string): boolean => ['video/mp4', 'video/webm'].includes(assets.get(id) ?? '');
  const isImage = (id: string): boolean => assets.get(id)?.startsWith('image/') ?? false;
  for (const [cardIndex, card] of project.cards.entries()) {
    if (card.kind === 'video') {
      const path = ['cards', cardIndex] as const;
      if (card.composition && !isVideo(card.composition.assetId)) {
        ctx.addIssue({ code: 'custom', path: [...path, 'composition'], message: '整片产物必须引用项目内的视频资产' });
      }
      for (const [shotIndex, shot] of card.timeline.shots.entries()) {
        const shotPath = [...path, 'timeline', 'shots', shotIndex];
        if (shot.clip && !isVideo(shot.clip.assetId)) {
          ctx.addIssue({ code: 'custom', path: [...shotPath, 'clip'], message: '镜头产物必须引用项目内的视频资产' });
        }
        if (shot.poster && !isImage(shot.poster.assetId)) {
          ctx.addIssue({ code: 'custom', path: [...shotPath, 'poster'], message: '静帧必须引用项目内的图片资产' });
        }
        if (shot.kind === 'ai' && shot.referenceAssetIds.some((id) => !isImage(id))) {
          ctx.addIssue({ code: 'custom', path: [...shotPath, 'referenceAssetIds'], message: '参考图必须引用项目内的图片资产' });
        }
      }
    }
    const path = ['cards', cardIndex] as const;
    if (card.kind === 'slides') {
      for (const [index, slide] of card.spec.slides.entries()) {
        if (slide.imageAssetId && !isImage(slide.imageAssetId)) {
          ctx.addIssue({ code: 'custom', path: [...path, 'spec', 'slides', index, 'imageAssetId'], message: '幻灯片图片必须引用项目内的图片资产' });
        }
      }
    }
    if (card.kind === 'brand' && card.spec.logo.kind === 'asset' &&
        !['image/svg+xml', 'image/svg'].includes(assets.get(card.spec.logo.assetId) ?? '')) {
      ctx.addIssue({ code: 'custom', path: [...path, 'spec', 'logo'], message: '标志必须引用项目内的 SVG 资产' });
    }
    const compositions = card.kind === 'image' ? [{ value: card.composition, path: [...path, 'composition'] }]
      : card.kind === 'brand' ? card.spec.examples.map(({ composition }, index) =>
        ({ value: composition, path: [...path, 'spec', 'examples', index, 'composition'] })) : [];
    for (const composition of compositions) {
      for (const [layerIndex, layer] of composition.value.layers.entries()) {
        const refs = layer.kind === 'image' ? [layer.assetId] : layer.kind === 'ai'
          ? [...layer.referenceAssetIds, ...(layer.resultAssetId ? [layer.resultAssetId] : [])] : [];
        if (refs.some((ref) => !isImage(ref))) {
          ctx.addIssue({ code: 'custom', path: [...composition.path, 'layers', layerIndex], message: '图层引用了未登记的图片资产' });
        }
      }
    }
  }
});
