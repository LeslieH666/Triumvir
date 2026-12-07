/**
 * 预览 iframe 与应用之间的 postMessage 协议。
 * iframe 是不透明源（sandbox="allow-scripts"，无 allow-same-origin），
 * 双方都不能依赖 origin，只能校验 event.source 是否为预期的窗口。
 * 注意：renderer 只能从这里 import type；运行时代码不能被主界面引用，否则构建会拆出共享 chunk，
 * preview 脚本就不再是自包含的普通脚本。iframe → 应用方向的校验在 renderer/design/previewMessages.ts。
 */
import type { DesignSpec, MockData } from '@shared/design/types';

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

export type PreviewMessage = { type: 'ready' } | { type: 'pick'; path: string; rect: PickRect } | { type: 'page'; pageId: string };

export interface DesignBoot {
  spec: DesignSpec;
  mockData?: MockData;
  pageId?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

export function isRenderMessage(d: unknown): d is RenderMessage {
  return isObj(d) && d.type === 'render' && isObj(d.spec) && Array.isArray((d.spec as { pages?: unknown }).pages);
}
