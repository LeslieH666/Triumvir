/**
 * 图片卡片的本地修改（图层位置、尺寸、不透明度、混合模式、文字、顺序、素材替换）。
 * 都是纯函数，生成相对项目根的 JSON Patch，由 designStore 先本地应用再 save，不调用任何 Agent。
 */
import type { AssetRef, DesignEdge, DesignProject, ImageBlendMode, ImageCard, ImageLayer, Patch } from '@shared/design/types';
import { IMAGE_CARD_W, addCardPatch, addEdgePatch, cardIndex, freeSpot, newId } from './ops';

export { IMAGE_CARD_W };

export const BLEND_LABELS: Record<ImageBlendMode, string> = {
  normal: '正常',
  multiply: '正片叠底',
  screen: '滤色',
  overlay: '叠加',
  darken: '变暗',
  lighten: '变亮',
};

export const LAYER_KIND_LABELS: Record<ImageLayer['kind'], string> = { ai: 'AI 图层', svg: '代码图形', text: '文字', image: '素材' };

export const IMAGE_ORIGIN_LABELS: Record<ImageCard['origin'], string> = { diverge: '发散', 'redo-layer': '重做图层', inpaint: '局部重绘', local: '本地调整' };

export function findImage(p: DesignProject | null, id: string | null | undefined): ImageCard | undefined {
  const c = id ? p?.cards.find((x) => x.id === id) : undefined;
  return c?.kind === 'image' ? c : undefined;
}

function locate(p: DesignProject, cardId: string, layerId: string): { ci: number; li: number; card: ImageCard; layer: ImageLayer } {
  const ci = cardIndex(p, cardId);
  const card = p.cards[ci];
  if (card.kind !== 'image') throw new Error('不是图片卡片');
  const li = card.composition.layers.findIndex((l) => l.id === layerId);
  if (li < 0) throw new Error(`图层不存在：${layerId}`);
  return { ci, li, card, layer: card.composition.layers[li] };
}

/** 本地可调的图层字段 */
export interface LayerChanges {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  opacity?: number;
  blendMode?: ImageBlendMode;
  text?: string;
  fontSize?: number;
  color?: string;
}

const isHex = (v: string): boolean => /^#[0-9a-f]{6}$/i.test(v);

/** 规范化并校验修改值；非法值抛错（不生成补丁） */
function normalize(layer: ImageLayer, k: keyof LayerChanges, v: unknown): unknown {
  switch (k) {
    case 'x':
    case 'y':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('位置必须是数字');
      return Math.round(v);
    case 'width':
    case 'height':
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) throw new Error('尺寸至少为 1 像素');
      return Math.round(v);
    case 'opacity':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('不透明度必须是数字');
      return Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
    case 'blendMode':
      if (typeof v !== 'string' || !(v in BLEND_LABELS)) throw new Error('不支持的混合模式');
      return v;
    case 'text':
      if (layer.kind !== 'text' || typeof v !== 'string') throw new Error('只有文字图层可以改文字');
      return v;
    case 'fontSize':
      if (layer.kind !== 'text' || typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error('字号必须大于 0');
      return Math.round(v);
    case 'color':
      if (layer.kind !== 'text' || typeof v !== 'string' || !isHex(v)) throw new Error('颜色必须是 #rrggbb');
      return v.toLowerCase();
  }
}

/** 修改图层字段；值未变化的字段不出补丁 */
export function setLayerPatch(p: DesignProject, cardId: string, layerId: string, changes: LayerChanges): Patch {
  const { ci, li, layer } = locate(p, cardId, layerId);
  const base = `/cards/${ci}/composition/layers/${li}`;
  const out: Patch = [];
  for (const [k, raw] of Object.entries(changes) as [keyof LayerChanges, unknown][]) {
    if (raw === undefined) continue;
    const v = normalize(layer, k, raw);
    const cur = (layer as unknown as Record<string, unknown>)[k];
    if (cur === v) continue;
    out.push({ op: cur === undefined ? 'add' : 'replace', path: `${base}/${k}`, value: v });
  }
  return out;
}

/** 调整图层顺序：up 往上（更靠前显示），down 往下 */
export function moveLayerPatch(p: DesignProject, cardId: string, layerId: string, dir: 'up' | 'down'): Patch {
  const { ci, li, card, layer } = locate(p, cardId, layerId);
  const to = dir === 'up' ? li + 1 : li - 1;
  if (to < 0 || to >= card.composition.layers.length) return [];
  const base = `/cards/${ci}/composition/layers`;
  return [
    { op: 'remove', path: `${base}/${li}` },
    { op: 'add', path: `${base}/${to}`, value: layer },
  ];
}

export function removeLayerPatch(p: DesignProject, cardId: string, layerId: string): Patch {
  const { ci, li } = locate(p, cardId, layerId);
  return [{ op: 'remove', path: `/cards/${ci}/composition/layers/${li}` }];
}

const registerAsset = (p: DesignProject, asset: AssetRef): Patch =>
  p.assets.some((a) => a.id === asset.id) ? [] : [{ op: 'add', path: '/assets/-', value: asset }];

/**
 * 把资产作为新的素材图层放到构图最上层。at 为构图像素坐标（拖放位置，作为图层中心）；
 * 默认尺寸取画布短边的 40%（图片原始宽高比未知，之后可在图层面板里调）。
 */
export function addAssetLayerPatch(
  p: DesignProject,
  cardId: string,
  asset: AssetRef,
  at?: { x: number; y: number },
): { patch: Patch; layerId: string } {
  const ci = cardIndex(p, cardId);
  const card = p.cards[ci];
  if (card.kind !== 'image') throw new Error('只能把素材拖到图片卡片上');
  const { width: W, height: H } = card.composition;
  const size = Math.max(1, Math.round(Math.min(W, H) * 0.4));
  const cx = at?.x ?? W / 2;
  const cy = at?.y ?? H / 2;
  const layerId = newId('layer');
  const layer: ImageLayer = {
    id: layerId,
    kind: 'image',
    assetId: asset.id,
    x: Math.round(cx - size / 2),
    y: Math.round(cy - size / 2),
    width: size,
    height: size,
    opacity: 1,
    blendMode: 'normal',
  };
  return { layerId, patch: [...registerAsset(p, asset), { op: 'add', path: `/cards/${ci}/composition/layers/-`, value: layer }] };
}

/** 用资产替换图层内容：素材图层换 assetId，AI 图层换 resultAssetId；其他图层不支持 */
export function replaceLayerAssetPatch(p: DesignProject, cardId: string, layerId: string, asset: AssetRef): Patch {
  const { ci, li, layer } = locate(p, cardId, layerId);
  const base = `/cards/${ci}/composition/layers/${li}`;
  if (layer.kind === 'image') {
    return layer.assetId === asset.id ? [] : [...registerAsset(p, asset), { op: 'replace', path: `${base}/assetId`, value: asset.id }];
  }
  if (layer.kind === 'ai') {
    if (layer.resultAssetId === asset.id) return [];
    return [...registerAsset(p, asset), { op: layer.resultAssetId === undefined ? 'add' : 'replace', path: `${base}/resultAssetId`, value: asset.id }];
  }
  throw new Error('只能替换素材图层或 AI 图层的图片');
}

/** 本地派生图片卡片副本（origin: local），后续调整互不影响 */
export function forkImagePatch(p: DesignProject, sourceId: string): { patch: Patch; cardId: string } {
  const src = findImage(p, sourceId);
  if (!src) throw new Error('只能从图片卡片派生');
  const id = newId('img');
  const h = Math.round((IMAGE_CARD_W * src.composition.height) / src.composition.width) + 36;
  const card: ImageCard = {
    id,
    kind: 'image',
    ...freeSpot(p, src, IMAGE_CARD_W, h),
    createdAt: Date.now(),
    name: `${src.name} 副本`,
    composition: structuredClone(src.composition),
    origin: 'local',
  };
  const edge: DesignEdge = { id: newId('edge'), from: src.id, to: id, label: '本地调整' };
  return { cardId: id, patch: [...addCardPatch(card), ...addEdgePatch(edge)] };
}

/** 图层引用的资产（传给运行时解析） */
export function compositionAssetIds(card: ImageCard): string[] {
  return card.composition.layers.flatMap((l) =>
    l.kind === 'image' ? [l.assetId] : l.kind === 'ai' && l.resultAssetId ? [l.resultAssetId] : [],
  );
}

export function layerLabel(l: ImageLayer): string {
  if (l.kind === 'text') return l.text.trim().slice(0, 16) || '空文字';
  if (l.kind === 'ai') return l.prompt.trim().slice(0, 16) || LAYER_KIND_LABELS.ai;
  return LAYER_KIND_LABELS[l.kind];
}
