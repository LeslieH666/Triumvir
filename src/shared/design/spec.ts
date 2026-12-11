import { z } from 'zod';
import { DESIGN_SPEC_VERSION, type Block, type DesignResult, type DesignSpec } from './types';

export const colorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, '颜色格式应为 #rrggbb');
const fontNames = new Set([
  'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'sans-serif', 'serif', 'monospace',
  '-apple-system', 'blinkmacsystemfont', 'segoe ui', 'arial', 'helvetica', 'helvetica neue',
  'verdana', 'tahoma', 'trebuchet ms', 'georgia', 'times new roman', 'palatino', 'impact',
  'courier', 'courier new', 'menlo', 'monaco', 'consolas', 'sfmono-regular', 'sf mono',
  'simsun', 'simhei', 'pingfang sc', 'microsoft yahei', 'hiragino sans gb', 'noto sans cjk sc',
  'arial black', 'lucida console', 'roboto', 'ubuntu', 'apple color emoji', 'segoe ui emoji',
]);
const font = z.string().max(250).refine((stack) => stack.split(',').every((entry) => {
  const name = entry.trim().toLowerCase().replace(/^(["'])(.+)\1$/, '$2');
  return fontNames.has(name);
}), '字体必须为系统字体或常见 Web 安全字体');
const id = z.string().min(1).max(128).refine((value) => value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value));
const weight = z.number().int().min(100).max(900);
const radius = z.number().min(0).max(64);

export const blockSchema: z.ZodType<Block> = z.strictObject({
  id,
  type: z.enum([
    'header', 'kpi-row', 'line-chart', 'area-chart', 'candle-chart', 'bar-chart', 'donut', 'table',
    'watchlist', 'order-form', 'news-list', 'tabs', 'card-grid', 'text', 'stack', 'grid', 'custom',
  ]),
  title: z.string().optional(),
  span: z.number().int().min(1).max(12).optional(),
  dataKey: z.string().optional(),
  props: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
  customId: id.optional(),
  get children() { return z.array(blockSchema).optional(); },
});

export const designSpecSchema = z.strictObject({
  specVersion: z.literal(DESIGN_SPEC_VERSION),
  name: z.string().trim().min(1),
  rationale: z.string().optional(),
  tokens: z.strictObject({
    mode: z.enum(['light', 'dark']),
    color: z.strictObject({
      bg: colorSchema, surface: colorSchema, surfaceAlt: colorSchema, border: colorSchema,
      text: colorSchema, textMuted: colorSchema, primary: colorSchema, primaryText: colorSchema,
      accent: colorSchema, positive: colorSchema, negative: colorSchema, warning: colorSchema,
    }),
    font: z.strictObject({
      family: font, mono: font, baseSize: z.number().min(12).max(18), scale: z.number().min(1.1).max(1.5),
      weightRegular: weight, weightBold: weight,
    }),
    space: z.strictObject({ unit: z.number().min(2).max(8) }),
    radius: z.strictObject({ sm: radius, md: radius, lg: radius }),
    density: z.enum(['compact', 'regular', 'comfortable']),
    shadow: z.enum(['none', 'subtle', 'strong']),
  }),
  components: z.strictObject({
    nav: z.enum(['sidebar', 'topbar', 'rail']),
    button: z.enum(['solid', 'outline', 'ghost', 'pill']),
    card: z.enum(['flat', 'bordered', 'elevated']),
    table: z.enum(['striped', 'lined', 'minimal']),
    chart: z.enum(['line', 'area', 'bar']),
    input: z.enum(['outlined', 'filled', 'underline']),
  }),
  pages: z.array(z.strictObject({
    id, name: z.string().trim().min(1), layout: z.enum(['sidebar', 'topbar', 'split']), blocks: z.array(blockSchema),
  })).min(1),
  custom: z.array(z.strictObject({ id, html: z.string(), css: z.string() })).optional(),
}).superRefine((spec, ctx) => {
  const ids = new Set<string>();
  const customIds = new Set(spec.custom?.map((entry) => entry.id));
  function checkId(value: string, path: (string | number)[]): void {
    if (ids.has(value)) ctx.addIssue({ code: 'custom', path, message: 'ID 重复' });
    ids.add(value);
  }
  function checkBlocks(blocks: Block[], parentPath: (string | number)[]): void {
    blocks.forEach((block, index) => {
      const path = [...parentPath, index];
      checkId(block.id, [...path, 'id']);
      if (block.type === 'custom' ? !block.customId || !customIds.has(block.customId) : block.customId !== undefined) {
        ctx.addIssue({ code: 'custom', path: [...path, 'customId'], message: '自定义组件引用无效' });
      }
      if (block.children) checkBlocks(block.children, [...path, 'children']);
    });
  }
  spec.custom?.forEach((entry, index) => checkId(entry.id, ['custom', index, 'id']));
  spec.pages.forEach((page, index) => {
    checkId(page.id, ['pages', index, 'id']);
    checkBlocks(page.blocks, ['pages', index, 'blocks']);
  });
});

export function normalizeSpec(spec: DesignSpec): DesignSpec {
  // 校验层负责拒绝非法输入。规范化保留结构和稳定 ID。
  const result = structuredClone(spec);
  result.name = result.name.trim();
  for (const key of Object.keys(result.tokens.color) as (keyof DesignSpec['tokens']['color'])[]) {
    result.tokens.color[key] = result.tokens.color[key].toLowerCase();
  }
  for (const page of result.pages) page.name = page.name.trim();
  return result;
}

export function validateSpec(value: unknown): DesignResult<DesignSpec> {
  try {
    const parsed = designSpecSchema.safeParse(value);
    if (parsed.success) return { ok: true, value: normalizeSpec(parsed.data) };
    const issue = parsed.error.issues[0];
    return { ok: false, error: {
      code: 'INVALID_SPEC', message: `设计规格无效（${issue?.path.join('.') || '根节点'}）${issue?.code === 'custom' ? `：${issue.message}` : ''}`,
      retryable: false,
    } };
  } catch {
    return { ok: false, error: { code: 'INVALID_SPEC', message: '设计规格结构过深或包含循环引用', retryable: false } };
  }
}
