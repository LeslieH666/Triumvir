import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { BUILTIN_WORKFLOW_IDS, type DesignOperation, type SaveWorkflowPreset, type WorkflowInputRef, type WorkflowPreset, type WorkflowStep } from '@shared/design/types';
import { readJsonSafe, writeJsonAtomic } from '../util/fsAtomic';
import { DesignFailure } from './errors';
import { operationSchema } from './schema';

export const workflowKey = z.string().min(1).max(80).refine((value) =>
  value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value));
const key = workflowKey;
const id = z.string().min(1).max(128);
const label = z.string().trim().min(1).max(120);
const rev = z.number().int().nonnegative();
const operation = z.record(z.string(), z.json());
const stepSchema = z.strictObject({ id: key, label, operation, pauseBefore: z.boolean().optional() });
const definition = z.strictObject({
  name: label, inputs: z.array(z.strictObject({ key, label })).max(100),
  steps: z.array(stepSchema).min(1).max(32),
});
const customPreset = definition.extend({ kind: z.literal('custom'), id: z.uuid(), rev });
const saveSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('new') }), z.strictObject({ kind: z.literal('existing'), id, baseRev: rev }),
  ]),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('definition'), definition }),
    z.strictObject({ kind: z.literal('history'), name: label, entries: z.array(z.strictObject({
      operation: operationSchema, cardIds: z.array(id).max(72),
    })).min(1).max(32) }),
  ]),
});
const cardRef = z.union([
  z.strictObject({ ref: z.literal('step'), stepId: key, output: z.enum(['first-card', 'highest-scored-card']) }),
  z.strictObject({ ref: z.literal('step'), stepId: key, output: z.literal('card-at'), index: z.number().int().min(0).max(71) }),
]);
const inputRef = z.strictObject({ ref: z.literal('input'), key });
export const workflowRef = z.union([
  inputRef, cardRef, z.strictObject({ ref: z.literal('step'), stepId: key, output: z.literal('cards') }),
]);
export const cardListRefs = z.array(z.union([inputRef, cardRef])).min(1).max(24);


const input = (key: string): WorkflowInputRef => ({ ref: 'input', key });
const textInput = { key: 'brief', label: '设计需求' };
const routeInput = { key: 'routes', label: '生成通道' };
const outputKinds = new Set<DesignOperation['kind']>([
  'diverge', 'refine', 'expand', 'image-diverge', 'image-redo-layer', 'image-inpaint',
  'video-diverge', 'slides-diverge', 'slides-refine', 'brand-diverge',
]);

const builtins: WorkflowPreset[] = [
  { kind: 'builtin', id: 'quick-ui', name: '快速 UI', inputs: [textInput, routeInput, { key: 'reviewers', label: '互评通道' },
    { key: 'refiner', label: '收敛通道（单个）' }], steps: [
    { id: 'brief', label: '整理简报', operation: { kind: 'brief', text: input('brief') } },
    { id: 'diverge', label: '发散 UI 方案', operation: { kind: 'diverge', routes: input('routes') } },
    { id: 'review', label: '交叉互评', operation: { kind: 'cross-review', routes: input('reviewers'),
      cardIds: { ref: 'step', stepId: 'diverge', output: 'cards' } } },
    { id: 'refine', label: '收敛最高分方案', pauseBefore: true, operation: { kind: 'refine', path: '', annotationIds: [],
      parentCardId: { ref: 'step', stepId: 'diverge', output: 'highest-scored-card' }, variants: 2, routes: input('refiner') } },
  ] },
  { kind: 'builtin', id: 'quick-image', name: '快速图片', inputs: [textInput, { key: 'size', label: '画布尺寸' },
    { key: 'directions', label: 'SVG 生成方向' }], steps: [
    { id: 'image', label: '发散 SVG 方案', operation: { kind: 'image-diverge', prompt: input('brief'),
      size: input('size'), directions: input('directions') } },
  ] },
  { kind: 'builtin', id: 'quick-video', name: '快速视频', inputs: [textInput, routeInput], steps: [
    { id: 'video', label: '发散视频分镜', operation: { kind: 'video-diverge', prompt: input('brief'),
      format: { aspectRatio: '16:9', fps: 30 }, routes: input('routes') } },
  ] },
];

function invalid(message: string): never {
  throw new DesignFailure('INVALID_INPUT', message);
}

function validateDefinition(value: z.infer<typeof definition>): WorkflowStep[] {
  const inputs = new Set(value.inputs.map(({ key }) => key));
  if (inputs.size !== value.inputs.length) invalid('流程参数名不能重复');
  const previous = new Map<string, DesignOperation['kind']>();
  for (const step of value.steps) {
    const { operation } = step;
    const schema = operationSchema.options.find((option) => option.shape.kind.value === operation.kind);
    if (!schema || previous.has(step.id)) invalid('流程步骤 ID 重复或操作无效');
    const fields: Record<string, z.ZodType> = schema.shape;
    for (const field of Object.keys(operation)) {
      if (!Object.hasOwn(fields, field)) invalid(`流程步骤「${step.label}」包含未知操作字段`);
    }
    for (const [field, schema] of Object.entries(fields)) {
      const entry = operation[field];
      const single = workflowRef.safeParse(entry);
      const list = field === 'cardIds' ? cardListRefs.safeParse(entry) : undefined;
      const bindings = single.success ? [single.data] : list?.success ? list.data : undefined;
      if (!bindings) {
        if (!schema.safeParse(entry).success) invalid(`流程步骤「${step.label}」的 ${field} 参数无效`);
        continue;
      }
      for (const ref of bindings) {
        if (ref.ref === 'input') {
          if (!inputs.has(ref.key)) invalid(`流程参数「${ref.key}」未声明`);
        } else {
          const producer = previous.get(ref.stepId);
          const matchesField = ref.output === 'cards' ? field === 'cardIds' : list?.success || ['cardId', 'parentCardId'].includes(field);
          if (!producer || !outputKinds.has(producer) || !matchesField) invalid('步骤只能在卡片字段中引用前序生成步骤的产物');
        }
      }
    }
    previous.set(step.id, schema.shape.kind.value);
  }
  return value.steps as WorkflowStep[];
}

const historyFields: Record<string, string> = {
  cardId: '目标卡片', parentCardId: '基准卡片', cardIds: '评审卡片', pageId: '目标页面', pageIds: '页面列表',
  slideId: '幻灯片页', shotId: '镜头', layerId: '图层', annotationIds: '批注', referenceAssetIds: '参考图片',
};
const operationLabels: Record<DesignOperation['kind'], string> = {
  brief: '整理简报', diverge: '发散 UI', refine: '收敛 UI', expand: '补充页面',
  'image-diverge': '发散图片', 'image-redo-layer': '重做图层', 'image-inpaint': '局部重绘',
  'video-diverge': '发散分镜', 'video-redo-shot': '重做镜头', 'video-render-shot': '渲染镜头', 'video-compose': '合成视频',
  'slides-diverge': '发散幻灯片', 'slides-refine': '收敛幻灯片', 'brand-diverge': '发散品牌', 'cross-review': '交叉互评',
};

function fromHistory({ name, entries }: Extract<SaveWorkflowPreset['source'], { kind: 'history' }>): z.infer<typeof definition> {
  const inputs: { key: string; label: string }[] = [];
  const outputs = new Map<string, string[]>();
  const steps = entries.map(({ operation: operationValue, cardIds }, index) => {
    const id = `step-${index + 1}`;
    const label = operationLabels[operationValue.kind];
    const parameter = (field: string, suffix = '') => {
      const key = `${id}-${field}${suffix}`;
      inputs.push({ key, label: `${label} · ${historyFields[field]}${suffix}` });
      return input(key);
    };
    const locate = (cardId: string) => {
      for (const [stepId, cards] of [...outputs].reverse()) {
        const index = cards.indexOf(cardId);
        if (index === 0) return { ref: 'step', stepId, output: 'first-card' };
        if (index > 0) return { ref: 'step', stepId, output: 'card-at', index };
      }
    };
    const template = operation.parse(Object.fromEntries(Object.entries(operationValue).flatMap(([field, value]) => {
      if (value === undefined) return [];
      if (!Object.hasOwn(historyFields, field) || (Array.isArray(value) && value.length === 0)) return [[field, value]];
      if ((field === 'cardId' || field === 'parentCardId') && typeof value === 'string') return [[field, locate(value) ?? parameter(field)]];
      if (field === 'cardIds' && Array.isArray(value)) {
        for (const [stepId, cards] of [...outputs].reverse()) {
          if (cards.length === value.length && cards.every((card, i) => card === value[i])) {
            return [[field, { ref: 'step', stepId, output: 'cards' }]];
          }
        }
        const refs = (value as string[]).map(locate);
        if (refs.some(Boolean)) return [[field, refs.map((ref, i) => ref ?? parameter(field, `-${i + 1}`))]];
      }
      return [[field, parameter(field)]];
    })));
    if (outputKinds.has(operationValue.kind) && cardIds.length) outputs.set(id, cardIds);
    return { id, label, operation: template };
  });
  return { name, inputs, steps };
}

export class WorkflowPresets {
  private readonly file: string;

  constructor(userData: string) {
    this.file = join(userData, 'design', 'workflow-presets.json');
  }

  private custom(): Extract<WorkflowPreset, { kind: 'custom' }>[] {
    const raw = readJsonSafe(this.file);
    if (raw === undefined && !existsSync(this.file) && !existsSync(this.file + '.bak')) return [];
    const parsed = z.array(customPreset).max(100).safeParse(raw);
    if (!parsed.success || new Set(parsed.data.map(({ id }) => id)).size !== parsed.data.length) {
      throw new DesignFailure('INVALID_PROJECT', '流程预设文件已损坏');
    }
    return parsed.data.map((preset) => ({ ...preset, steps: validateDefinition(preset) }));
  }

  list(): WorkflowPreset[] {
    return [...structuredClone(builtins), ...this.custom()];
  }

  get(id: string, baseRev: number | undefined): WorkflowPreset {
    const preset = this.list().find((item) => item.id === id);
    if (!preset) throw new DesignFailure('NOT_FOUND', '找不到该流程预设');
    if (preset.kind === 'custom' && preset.rev !== baseRev) {
      throw new DesignFailure('CONFLICT', '流程预设已变更，请刷新后重新预估', true);
    }
    return preset;
  }

  save(input: SaveWorkflowPreset): WorkflowPreset {
    const parsed = saveSchema.safeParse(input);
    if (!parsed.success) invalid('预设名称、步骤或操作历史无效');
    const { target, source } = parsed.data;
    const data = definition.safeParse(source.kind === 'definition' ? source.definition : fromHistory(source));
    if (!data.success) invalid('流程预设超出长度或数量限制');
    const steps = validateDefinition(data.data);
    const customs = this.custom();
    if (target.kind === 'existing' && (BUILTIN_WORKFLOW_IDS as readonly string[]).includes(target.id)) invalid('内置流程预设不可修改');
    const existing = target.kind === 'existing' ? customs.find((preset) => preset.id === target.id) : undefined;
    if (target.kind === 'existing') {
      if (!existing) throw new DesignFailure('NOT_FOUND', '找不到该自定义流程预设');
      if (existing.rev !== target.baseRev) throw new DesignFailure('CONFLICT', '流程预设已变更，请刷新后再保存', true);
    } else if (customs.length >= 100) invalid('最多可保存 100 条自定义流程预设');
    const preset = { ...data.data, steps, kind: 'custom' as const, id: existing?.id ?? randomUUID(), rev: existing ? existing.rev + 1 : 0 };
    writeJsonAtomic(this.file, existing ? customs.map((item) => item.id === existing.id ? preset : item) : [...customs, preset]);
    return preset;
  }

  remove(id: string, baseRev: number): true {
    if ((BUILTIN_WORKFLOW_IDS as readonly string[]).includes(id)) invalid('内置流程预设不可删除');
    const customs = this.custom();
    const preset = customs.find((item) => item.id === id);
    if (!preset) throw new DesignFailure('NOT_FOUND', '找不到该自定义流程预设');
    if (preset.rev !== baseRev) throw new DesignFailure('CONFLICT', '流程预设已变更，请刷新后再删除', true);
    writeJsonAtomic(this.file, customs.filter((item) => item.id !== id));
    return true;
  }
}
