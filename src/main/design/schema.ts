import { z } from 'zod';
import { designSpecSchema } from '@shared/design/spec';
import { DESIGN_PROJECT_SCHEMA_VERSION } from '@shared/design/types';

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
const card = z.discriminatedUnion('kind', [
  z.strictObject({
    ...cardBase, kind: z.literal('candidate'), spec: designSpecSchema, route: routeSchema.optional(),
    origin: z.enum(['diverge', 'refine', 'expand', 'local', 'mix']), pinned: z.boolean().optional(), thumbnail: id.optional(),
    annotations: z.array(z.strictObject({ id, path: pointer, text: z.string(), createdAt: timestamp, resolved: z.boolean().optional() })),
  }),
  z.strictObject({ ...cardBase, kind: z.literal('reference'), asset, note: z.string().optional() }),
  z.strictObject({ ...cardBase, kind: z.literal('component'), sourceCardId: id, path: pointer }),
  z.strictObject({ ...cardBase, kind: z.literal('group'), label: z.string() }),
  z.strictObject({
    ...cardBase, kind: z.literal('image'), name: z.string().trim().min(1), route: routeSchema.optional(),
    origin: z.enum(['diverge', 'redo-layer', 'inpaint', 'local']),
    composition: imageCompositionSchema,
  }),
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
  const assets = new Set(project.assets.map((item) => item.id));
  for (const [cardIndex, card] of project.cards.entries()) {
    if (card.kind !== 'image') continue;
    for (const [layerIndex, layer] of card.composition.layers.entries()) {
      const refs = layer.kind === 'image' ? [layer.assetId] : layer.kind === 'ai'
        ? [...layer.referenceAssetIds, ...(layer.resultAssetId ? [layer.resultAssetId] : [])] : [];
      if (refs.some((ref) => !assets.has(ref))) {
        ctx.addIssue({ code: 'custom', path: ['cards', cardIndex, 'composition', 'layers', layerIndex], message: '图层引用了未登记的资产' });
      }
    }
  }
});
