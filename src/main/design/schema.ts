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
const card = z.discriminatedUnion('kind', [
  z.strictObject({
    ...cardBase, kind: z.literal('candidate'), spec: designSpecSchema, route: routeSchema.optional(),
    origin: z.enum(['diverge', 'refine', 'expand', 'local', 'mix']), pinned: z.boolean().optional(), thumbnail: id.optional(),
    annotations: z.array(z.strictObject({ id, path: pointer, text: z.string(), createdAt: timestamp, resolved: z.boolean().optional() })),
  }),
  z.strictObject({ ...cardBase, kind: z.literal('reference'), asset, note: z.string().optional() }),
  z.strictObject({ ...cardBase, kind: z.literal('component'), sourceCardId: id, path: pointer }),
  z.strictObject({ ...cardBase, kind: z.literal('group'), label: z.string() }),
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
});
