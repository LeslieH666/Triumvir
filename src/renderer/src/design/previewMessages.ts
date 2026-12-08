import type { PreviewMessage } from '../../../design-runtime/protocol';

export type {
  ExportImageMessage,
  ImageTool,
  PreviewMessage,
  RenderImageMessage,
  RenderMessage,
  RenderVideoMessage,
  PickRect,
} from '../../../design-runtime/protocol';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/**
 * 校验 iframe 发来的消息。iframe 是不透明源（event.origin 为 'null'），origin 不可信，
 * 调用方还必须先确认 event.source 就是自己那个 iframe 的 contentWindow。
 */
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isImageRect = (r: unknown): boolean =>
  isObj(r) && ['x', 'y', 'width', 'height'].every((k) => Number.isInteger(r[k])) && (r.width as number) > 0 && (r.height as number) > 0;

export function isPreviewMessage(d: unknown): d is PreviewMessage {
  if (!isObj(d)) return false;
  if (d.type === 'ready') return true;
  if (d.type === 'page') return typeof d.pageId === 'string';
  if (d.type === 'image-rendered') return finite(d.width) && finite(d.height);
  if (d.type === 'pick-layer') return d.layerId === null || typeof d.layerId === 'string';
  if (d.type === 'region') return typeof d.layerId === 'string' && isImageRect(d.rect);
  if (d.type === 'video-frame') {
    return (
      typeof d.shotId === 'string' &&
      Number.isInteger(d.frame) && (d.frame as number) >= 0 &&
      Number.isInteger(d.frames) && (d.frames as number) > 0 &&
      typeof d.playing === 'boolean'
    );
  }
  if (d.type === 'export-result') {
    return (
      typeof d.requestId === 'string' &&
      (d.format === 'svg' || d.format === 'png') &&
      (d.data === undefined || typeof d.data === 'string') &&
      (d.error === undefined || typeof d.error === 'string')
    );
  }
  if (d.type !== 'pick' || typeof d.path !== 'string' || !d.path.startsWith('/pages/')) return false;
  const r = d.rect;
  return isObj(r) && ['x', 'y', 'w', 'h'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]));
}

/** 只接受来自指定 iframe 的合法消息（防伪） */
export function acceptPreviewMessage(e: MessageEvent, frame: Window | null | undefined): PreviewMessage | null {
  if (!frame || e.source !== frame) return null;
  return isPreviewMessage(e.data) ? e.data : null;
}
