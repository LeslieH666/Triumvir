/**
 * 预览 iframe 与应用之间的 postMessage 协议。
 * iframe 是不透明源（sandbox="allow-scripts"，无 allow-same-origin），
 * 双方都不能依赖 origin，只能校验 event.source 是否为预期的窗口。
 * 注意：renderer 只能从这里 import type；运行时代码不能被主界面引用，否则构建会拆出共享 chunk，
 * preview 脚本就不再是自包含的普通脚本。iframe → 应用方向的校验在 renderer/design/previewMessages.ts。
 */
import type { BrandSpec, SlidesRenderInput, DesignSpec, ImageComposition, ImageRect, MockData, VideoFormat, VideoShot } from '@shared/design/types';

export interface RenderMessage {
  type: 'render';
  spec: DesignSpec;
  mockData?: MockData;
  pageId?: string;
  highlights?: string[];
  pickable?: boolean;
  /** 只渲染区块，不画导航外壳（组件卡片） */
  bare?: boolean;
}

export interface PickRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 图片卡片的交互工具：none 只看；pick 点选图层；region 在选中图层内框选局部重绘区域 */
export type ImageTool = 'none' | 'pick' | 'region';

/**
 * 父 → 子：渲染图片构图。assets 为已解析的资产（data:image URL 或 Blob，Blob 由 iframe 自行转换）。
 * selectedLayerId / region 只用于在预览上画选中框，不进入合成结果。
 */
export interface RenderImageMessage {
  type: 'render-image';
  composition: ImageComposition;
  assets: Record<string, string | Blob>;
  tool?: ImageTool;
  selectedLayerId?: string | null;
  region?: ImageRect | null;
}

/** 父 → 子：导出当前构图（svg 为 SVG 文本，png 为 data:image/png URL，均为构图原尺寸） */
export interface ExportImageMessage {
  type: 'export-image';
  requestId: string;
  format: 'svg' | 'png';
}

/**
 * 父 → 子：渲染视频镜头的某一帧（虚拟时钟，确定性）。playing 时从 frame 开始在镜头内循环播放，每帧回传 video-frame。
 * overlays 省略或 true 时画字幕 / 文字 / 图表；镜头 clip 与静帧不含叠加层（主进程渲染时传 false）。
 */
export interface RenderVideoMessage {
  type: 'render-video';
  format: VideoFormat;
  shot: VideoShot;
  assets: Record<string, string | Blob>;
  frame: number;
  playing?: boolean;
  overlays?: boolean;
}

export type RenderSlidesMessage = { type: 'render-slides' } & Extract<SlidesRenderInput, { mode: 'preview' }>;

export interface RenderBrandMessage {
  type: 'render-brand';
  spec: BrandSpec;
  assets: Record<string, string>;
}

export type ParentMessage = RenderMessage | RenderImageMessage | ExportImageMessage | RenderVideoMessage | RenderSlidesMessage | RenderBrandMessage;

export type PreviewMessage =
  | { type: 'ready' }
  | { type: 'pick'; path: string; rect: PickRect }
  | { type: 'page'; pageId: string }
  /** 构图里的位图都已加载（或超时），此时截图 / 导出与最终结果一致 */
  | { type: 'image-rendered'; width: number; height: number }
  /** 点选图层；点到空白处为 null。坐标单位均为构图像素 */
  | { type: 'pick-layer'; layerId: string | null }
  | { type: 'region'; layerId: string; rect: ImageRect }
  | { type: 'export-result'; requestId: string; format: 'svg' | 'png'; data?: string; error?: string }
  /** 视频镜头已绘制到某帧（frames 为镜头总帧数） */
  | { type: 'video-frame'; shotId: string; frame: number; frames: number; playing: boolean };

export interface DesignBoot {
  spec?: DesignSpec;
  slides?: SlidesRenderInput;
  mockData?: MockData;
  pageId?: string;
  /** 图片：主进程在隔离窗口里按原尺寸渲染，再调用 window.__DESIGN_IMAGE__ 取得 SVG / PNG */
  image?: { composition: ImageComposition; assets: Record<string, string> };
  /**
   * 视频：主进程在隐藏窗口里渲染单个镜头，等 window.__DESIGN_VIDEO__.ready 后逐帧 seek(frame) 再取像素。
   * overlays 默认 false（clip / 静帧不含叠加层，叠加层在合成时用 overlaySvg 画）；frame 为 ready 时所在帧，默认 0。
   */
  video?: { format: VideoFormat; shot: VideoShot; assets?: Record<string, string>; frame?: number; overlays?: boolean };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

export function isRenderMessage(d: unknown): d is RenderMessage {
  return isObj(d) && d.type === 'render' && isObj(d.spec) && Array.isArray((d.spec as { pages?: unknown }).pages);
}

const isRect = (r: unknown): r is ImageRect =>
  isObj(r) && ['x', 'y', 'width', 'height'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]));

export function isRenderImageMessage(d: unknown): d is RenderImageMessage {
  if (!isObj(d) || d.type !== 'render-image' || !isObj(d.composition) || !isObj(d.assets)) return false;
  const c = d.composition as Record<string, unknown>;
  if (typeof c.width !== 'number' || typeof c.height !== 'number' || !Array.isArray(c.layers)) return false;
  if (d.tool !== undefined && d.tool !== 'none' && d.tool !== 'pick' && d.tool !== 'region') return false;
  if (d.region != null && !isRect(d.region)) return false;
  return d.selectedLayerId == null || typeof d.selectedLayerId === 'string';
}

export function isExportImageMessage(d: unknown): d is ExportImageMessage {
  return isObj(d) && d.type === 'export-image' && typeof d.requestId === 'string' && (d.format === 'svg' || d.format === 'png');
}

const ASPECTS = new Set(['16:9', '9:16']);

export function isRenderVideoMessage(d: unknown): d is RenderVideoMessage {
  if (!isObj(d) || d.type !== 'render-video' || !isObj(d.format) || !isObj(d.shot) || !isObj(d.assets)) return false;
  if (!ASPECTS.has(d.format.aspectRatio as string) || d.format.fps !== 30) return false;
  const s = d.shot as Record<string, unknown>;
  if (typeof s.id !== 'string' || (s.kind !== 'code' && s.kind !== 'ai') || typeof s.durationFrames !== 'number' || !Array.isArray(s.overlays)) return false;
  if (typeof d.frame !== 'number' || !Number.isFinite(d.frame)) return false;
  if (d.playing !== undefined && typeof d.playing !== 'boolean') return false;
  return d.overlays === undefined || typeof d.overlays === 'boolean';
}

export { isRect as isImageRect };

export function isSlidesInput(d: unknown): d is SlidesRenderInput {
  if (!isObj(d) || !isObj(d.spec) || !isObj(d.assets)) return false;
  if (d.spec.aspectRatio !== '16:9' && d.spec.aspectRatio !== '4:3') return false;
  if (!Array.isArray(d.spec.slides) || !d.spec.slides.every((page) =>
    isObj(page) && typeof page.id === 'string' && typeof page.title === 'string' && Array.isArray(page.blocks))) return false;
  return d.mode === 'document' || d.mode === 'print' || (d.mode === 'preview' && typeof d.slideId === 'string');
}

export function isRenderBrandMessage(d: unknown): d is RenderBrandMessage {
  if (!isObj(d) || d.type !== 'render-brand' || !isObj(d.spec) || !isObj(d.assets)) return false;
  const { spec } = d;
  return typeof spec.name === 'string' && isObj(spec.logo) &&
    ((spec.logo.kind === 'asset' && typeof spec.logo.assetId === 'string') || (spec.logo.kind === 'svg' && typeof spec.logo.svg === 'string')) &&
    isObj(spec.palette) && isObj(spec.fonts) &&
    Array.isArray(spec.examples) && spec.examples.every((example) => isObj(example) && isObj(example.composition) && Array.isArray(example.composition.layers));
}
