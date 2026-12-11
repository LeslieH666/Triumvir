import { createContext, useContext } from 'react';
import { AGENT_LABELS } from '@shared/types';
import type { DesignProject, DesignRoute, ImageRect } from '@shared/design/types';
import type { ImageTool, PickRect } from './previewMessages';

/** 点选的区块：收敛（refine）和批注的目标 */
export interface DesignTarget {
  cardId: string;
  path: string;
  rect?: PickRect;
  /** 是否显示批注浮层 */
  open?: boolean;
}

/** 图片卡片里选中的图层与局部重绘区域（构图像素） */
export interface ImageTarget {
  cardId: string;
  layerId: string | null;
  region?: ImageRect | null;
}

export type GenMedia = 'ui' | 'image' | 'video' | 'slides' | 'brand';
export type ImageGenMode = 'diverge' | 'redo' | 'inpaint';
export type VideoGenMode = 'diverge' | 'redo';

/** 视频卡片里选中的镜头（时间轴面板与「重做镜头」的目标） */
export interface VideoTarget {
  cardId: string;
  shotId: string;
}

/** 生成操作坞的媒介与图片模式：图层面板的「重做」「局部重绘」入口会切换它 */
export interface GenState {
  media: GenMedia;
  imageMode: ImageGenMode;
  /** 省略为 diverge */
  videoMode?: VideoGenMode;
  slidesMode?: 'diverge' | 'refine';
}

export interface DesignCtxValue {
  project: DesignProject;
  selectedId: string | null;
  select(id: string | null): void;
  target: DesignTarget | null;
  setTarget(t: DesignTarget | null): void;
  imageTarget: ImageTarget | null;
  setImageTarget(t: ImageTarget | null): void;
  /** 图片卡片预览上的交互工具 */
  imageTool: ImageTool;
  setImageTool(t: ImageTool): void;
  gen: GenState;
  setGen(g: Partial<GenState>): void;
  slideTarget?: { cardId: string; slideId: string } | null;
  setSlideTarget?(target: { cardId: string; slideId: string } | null): void;
  videoTarget?: VideoTarget | null;
  setVideoTarget?(t: VideoTarget | null): void;
  /** 打开设置页的「图片 API」（填写 Gemini Key）；嵌在 App 里时才有 */
  openApiSettings?(): void;
}

export const DesignCtx = createContext<DesignCtxValue | null>(null);

export function useDesignCtx(): DesignCtxValue {
  const v = useContext(DesignCtx);
  if (!v) throw new Error('DesignCtx 缺失');
  return v;
}

export const CHANNEL_LABELS = { subscription: '订阅', api: 'API' } as const;

/** 通道徽标文案：「Claude · 订阅 · sonnet」 */
export function routeLabel(r: DesignRoute): string {
  return `${AGENT_LABELS[r.agent]} · ${CHANNEL_LABELS[r.channel]} · ${r.model || '默认模型'}`;
}

export const ORIGIN_LABELS = { diverge: '发散', refine: '收敛', expand: '补页', local: '本地调整', mix: '混搭' } as const;
