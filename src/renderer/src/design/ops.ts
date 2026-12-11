/**
 * 前端对项目文档的本地修改：一律生成 JSON Patch（相对项目根），由 designStore 先本地应用再提交。
 * 这里都是纯函数，便于测试。
 */
import { readPointer } from '@shared/design/patch';
import { mixSpecs, type MixPart } from '@shared/design/mix';
import type {
  Annotation,
  Block,
  CandidateCard,
  ComponentCard,
  DesignCard,
  DesignEdge,
  DesignProject,
  DesignSpec,
  GroupCard,
  Patch,
  ReferenceCard,
  AssetRef,
} from '@shared/design/types';

export const CARD_W = 520;
/** 预览按 1280×800 的视口渲染，再按卡片宽度缩放 */
export const PREVIEW_W = 1280;
export const PREVIEW_H = 800;
export const CARD_HEAD_H = 36;
/** 图片卡片默认宽度（构图按比例缩放进去） */
export const IMAGE_CARD_W = 420;
export const cardWidth = (c: DesignCard): number =>
  c.w ?? (c.kind === 'reference' ? 280 : c.kind === 'component' ? 360 : c.kind === 'group' ? 800 : c.kind === 'image' ? IMAGE_CARD_W : CARD_W);
/** 视频卡片分镜条的列数：横屏 4 列，竖屏 6 列 */
export const storyboardCols = (aspect: '16:9' | '9:16'): number => (aspect === '9:16' ? 6 : 4);
/** 视频卡片的估算高度（分镜条网格 + 底部信息行），实际尺寸由 xyflow 测量 */
function videoCardHeight(c: Extract<DesignCard, { kind: 'video' }>): number {
  const cols = storyboardCols(c.timeline.aspectRatio);
  const tileW = (cardWidth(c) - 20 - (cols - 1) * 6) / cols;
  const tileH = (tileW * (c.timeline.aspectRatio === '9:16' ? 16 : 9)) / (c.timeline.aspectRatio === '9:16' ? 9 : 16) + 20;
  const rows = Math.max(1, Math.ceil(c.timeline.shots.length / cols));
  return CARD_HEAD_H + 20 + rows * tileH + (rows - 1) * 6 + 32;
}
export const cardHeight = (c: DesignCard): number =>
  c.h ??
  (c.kind === 'video'
    ? Math.round(videoCardHeight(c))
    : c.kind === 'slides'
    ? CARD_HEAD_H + 20 + Math.ceil(c.spec.slides.length / 3) * (((cardWidth(c) - 32) / 3) * (c.spec.aspectRatio === '4:3' ? 3 / 4 : 9 / 16) + 26)
    : c.kind === 'brand'
    ? CARD_HEAD_H + Math.round(cardWidth(c) * 0.7)
    : c.kind === 'candidate'
    ? CARD_HEAD_H + Math.round((PREVIEW_H * cardWidth(c)) / PREVIEW_W)
    : c.kind === 'image'
      ? CARD_HEAD_H + Math.round((c.composition.height * cardWidth(c)) / Math.max(1, c.composition.width))
      : c.kind === 'group'
        ? 520
        : c.kind === 'component'
          ? 216
          : 220);

export const newId = (prefix: string): string => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

export const MIX_PARTS: { part: MixPart; label: string; hint: string }[] = [
  { part: 'color', label: '配色', hint: '颜色与明暗模式' },
  { part: 'font', label: '字体', hint: '字体、字号与字阶' },
  { part: 'shape', label: '形状', hint: '圆角、阴影、密度、间距' },
  { part: 'components', label: '组件样式', hint: '导航、按钮、卡片、表格等风格' },
  { part: 'layout', label: '布局', hint: '页面与区块' },
];

export function cardIndex(p: DesignProject, id: string): number {
  const i = p.cards.findIndex((c) => c.id === id);
  if (i < 0) throw new Error(`卡片不存在：${id}`);
  return i;
}

export function findCandidate(p: DesignProject | null, id: string | null | undefined): CandidateCard | undefined {
  const c = id ? p?.cards.find((x) => x.id === id) : undefined;
  return c?.kind === 'candidate' ? c : undefined;
}

/** 把相对某个子文档的补丁转成项目级路径 */
export function prefixPatch(patch: Patch, prefix: string): Patch {
  return patch.map((op) => ({ ...op, path: `${prefix}${op.path}` }));
}

/** 卡片规格的补丁 → 项目补丁 */
export function specPatch(p: DesignProject, cardId: string, patch: Patch): Patch {
  return prefixPatch(patch, `/cards/${cardIndex(p, cardId)}/spec`);
}

/** 移动卡片；groupId 传 null 表示移出分组，undefined 表示不变 */
export function moveCardPatch(p: DesignProject, id: string, x: number, y: number, groupId?: string | null): Patch {
  const i = cardIndex(p, id);
  const c = p.cards[i];
  const out: Patch = [
    { op: 'replace', path: `/cards/${i}/x`, value: Math.round(x) },
    { op: 'replace', path: `/cards/${i}/y`, value: Math.round(y) },
  ];
  if (groupId !== undefined && (groupId ?? undefined) !== c.groupId) {
    if (groupId === null) out.push({ op: 'remove', path: `/cards/${i}/groupId` });
    else out.push({ op: c.groupId === undefined ? 'add' : 'replace', path: `/cards/${i}/groupId`, value: groupId });
  }
  return out;
}

export const addCardPatch = (card: DesignCard): Patch => [{ op: 'add', path: '/cards/-', value: card }];
export const addEdgePatch = (edge: DesignEdge): Patch => [{ op: 'add', path: '/edges/-', value: edge }];

/** 删除卡片，连带删除相关连线和指向它的组件卡片；分组被删时成员移出分组 */
export function removeCardPatch(p: DesignProject, id: string): Patch {
  const dependents = new Set([id, ...p.cards.filter((c) => c.kind === 'component' && c.sourceCardId === id).map((c) => c.id)]);
  const out: Patch = [];
  p.cards.forEach((c, i) => {
    if (c.groupId && dependents.has(c.groupId) && !dependents.has(c.id)) out.push({ op: 'remove', path: `/cards/${i}/groupId` });
  });
  // 从后往前删，前面的下标不受影响
  p.edges
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => dependents.has(e.from) || dependents.has(e.to))
    .reverse()
    .forEach(({ i }) => out.push({ op: 'remove', path: `/edges/${i}` }));
  p.cards
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => dependents.has(c.id))
    .reverse()
    .forEach(({ i }) => out.push({ op: 'remove', path: `/cards/${i}` }));
  return out;
}

/** 在 anchor 右侧找一个不与已有卡片重叠的位置 */
export function freeSpot(p: DesignProject, anchor: DesignCard, w = CARD_W, h = CARD_HEAD_H + 325): { x: number; y: number } {
  const x = anchor.x + cardWidth(anchor) + 60;
  let y = anchor.y;
  const hit = (yy: number): boolean =>
    p.cards.some((c) => c.kind !== 'group' && x < c.x + cardWidth(c) && x + w > c.x && yy < c.y + cardHeight(c) && yy + h > c.y);
  for (let n = 0; n < 50 && hit(y); n++) y += h + 40;
  return { x, y };
}

/** 本地派生：复制规格生成新卡片（origin: 'local'），并连线 */
export function forkCardPatch(p: DesignProject, sourceId: string, spec?: DesignSpec): { patch: Patch; cardId: string } {
  const src = findCandidate(p, sourceId);
  if (!src) throw new Error('只能从方案卡片派生');
  const id = newId('card');
  const pos = freeSpot(p, src);
  const card: CandidateCard = {
    id,
    kind: 'candidate',
    ...pos,
    createdAt: Date.now(),
    spec: structuredClone(spec ?? src.spec),
    origin: 'local',
    annotations: [],
  };
  return { cardId: id, patch: [...addCardPatch(card), ...addEdgePatch({ id: newId('edge'), from: src.id, to: id, label: '本地调整' })] };
}

/** 混搭：base 为底，各部分取自 sources 指定的卡片；生成 origin: 'mix' 的新卡片，并为每个来源连线 */
export function mixCardPatch(
  p: DesignProject,
  baseId: string,
  sources: Partial<Record<MixPart, string>>,
): { patch: Patch; cardId: string; spec: DesignSpec } {
  const base = findCandidate(p, baseId);
  if (!base) throw new Error('混搭的底稿必须是方案卡片');
  const specs: Partial<Record<MixPart, DesignSpec>> = {};
  const labels = new Map<string, string[]>();
  for (const { part, label } of MIX_PARTS) {
    const sid = sources[part];
    if (!sid || sid === baseId) continue;
    const src = findCandidate(p, sid);
    if (!src) continue;
    specs[part] = src.spec;
    labels.set(sid, [...(labels.get(sid) ?? []), label]);
  }
  const spec = mixSpecs(specs, base.spec);
  const names = [...labels.keys()].map((id) => findCandidate(p, id)!.spec.name);
  spec.name = names.length ? `${base.spec.name} × ${names.join(' × ')}` : base.spec.name;
  const id = newId('card');
  const card: CandidateCard = { id, kind: 'candidate', ...freeSpot(p, base), createdAt: Date.now(), spec, origin: 'mix', annotations: [] };
  const edges: DesignEdge[] = [
    { id: newId('edge'), from: base.id, to: id, label: '底稿' },
    ...[...labels].map(([from, parts]) => ({ id: newId('edge'), from, to: id, label: `${parts.join('、')} ← ${findCandidate(p, from)!.spec.name}` })),
  ];
  return { cardId: id, spec, patch: [...addCardPatch(card), ...edges.flatMap(addEdgePatch)] };
}

export function addAnnotationPatch(p: DesignProject, cardId: string, path: string, text: string): { patch: Patch; annotation: Annotation } {
  const i = cardIndex(p, cardId);
  const annotation: Annotation = { id: newId('note'), path, text: text.trim(), createdAt: Date.now() };
  return { annotation, patch: [{ op: 'add', path: `/cards/${i}/annotations/-`, value: annotation }] };
}

export function removeAnnotationPatch(p: DesignProject, cardId: string, annotationId: string): Patch {
  const i = cardIndex(p, cardId);
  const c = p.cards[i];
  const notes = 'annotations' in c ? c.annotations ?? [] : [];
  const j = notes.findIndex((a) => a.id === annotationId);
  return j < 0 ? [] : [{ op: 'remove', path: `/cards/${i}/annotations/${j}` }];
}

export function resolveAnnotationPatch(p: DesignProject, cardId: string, annotationId: string, resolved: boolean): Patch {
  const i = cardIndex(p, cardId);
  const c = p.cards[i];
  const notes = 'annotations' in c ? c.annotations ?? [] : [];
  const j = notes.findIndex((a) => a.id === annotationId);
  if (j < 0) return [];
  const has = notes[j].resolved !== undefined;
  return [{ op: has ? 'replace' : 'add', path: `/cards/${i}/annotations/${j}/resolved`, value: resolved }];
}

/** 从方案卡片截取一个区块，生成组件卡片 */
export function extractComponentPatch(p: DesignProject, sourceId: string, path: string): { patch: Patch; cardId: string } {
  const src = findCandidate(p, sourceId);
  if (!src) throw new Error('只能从方案卡片截取组件');
  readPointer(src.spec, path); // 路径无效时抛错
  const id = newId('comp');
  const card: ComponentCard = { id, kind: 'component', ...freeSpot(p, src, 360, 260), createdAt: Date.now(), sourceCardId: src.id, path };
  return { cardId: id, patch: [...addCardPatch(card), ...addEdgePatch({ id: newId('edge'), from: src.id, to: id, label: '组件' })] };
}

export function addReferencePatch(p: DesignProject, asset: AssetRef, x: number, y: number, note?: string): { patch: Patch; cardId: string } {
  const id = newId('ref');
  const card: ReferenceCard = { id, kind: 'reference', x: Math.round(x), y: Math.round(y), createdAt: Date.now(), asset, ...(note ? { note } : {}) };
  const patch: Patch = p.assets.some((a) => a.id === asset.id) ? [] : [{ op: 'add', path: '/assets/-', value: asset }];
  return { cardId: id, patch: [...patch, ...addCardPatch(card)] };
}

export function addGroupPatch(x: number, y: number, label = '分组'): { patch: Patch; cardId: string } {
  const id = newId('group');
  const card: GroupCard = { id, kind: 'group', x: Math.round(x), y: Math.round(y), w: 800, h: 520, createdAt: Date.now(), label };
  return { cardId: id, patch: addCardPatch(card) };
}

export function renameGroupPatch(p: DesignProject, id: string, label: string): Patch {
  return [{ op: 'replace', path: `/cards/${cardIndex(p, id)}/label`, value: label }];
}

export function togglePinPatch(p: DesignProject, id: string): Patch {
  const i = cardIndex(p, id);
  const c = p.cards[i] as CandidateCard;
  return [{ op: c.pinned === undefined ? 'add' : 'replace', path: `/cards/${i}/pinned`, value: !c.pinned }];
}

/** 组件卡片的预览规格：只保留截取的那个区块，不画导航外壳 */
export function componentSpec(src: CandidateCard, path: string): DesignSpec | null {
  try {
    const block = readPointer(src.spec, path) as Block;
    if (!block || typeof block !== 'object' || !('type' in block)) return null;
    return { ...src.spec, pages: [{ id: 'component', name: block.title ?? '组件', layout: 'topbar', blocks: [block] }] };
  } catch {
    return null;
  }
}

export const BLOCK_LABELS: Record<Block['type'], string> = {
  header: '页头',
  'kpi-row': '指标卡',
  'line-chart': '折线图',
  'area-chart': '面积图',
  'candle-chart': 'K 线图',
  'bar-chart': '柱状图',
  donut: '环形图',
  table: '表格',
  watchlist: '自选列表',
  'order-form': '下单表单',
  'news-list': '资讯列表',
  tabs: '标签页',
  'card-grid': '卡片网格',
  text: '文本',
  stack: '纵向容器',
  grid: '栅格容器',
  custom: '自定义组件',
};

/** 区块的可读名称（批注、收敛目标里显示） */
export function blockLabel(spec: DesignSpec, path: string): string {
  try {
    const b = readPointer(spec, path) as Block;
    const kind = BLOCK_LABELS[b.type] ?? b.type;
    return b.title ? `${b.title}（${kind}）` : kind;
  } catch {
    return path;
  }
}
