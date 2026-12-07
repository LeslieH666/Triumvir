import type { PreviewMessage } from '../../../design-runtime/protocol';

export type { PreviewMessage, RenderMessage, PickRect } from '../../../design-runtime/protocol';

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/**
 * 校验 iframe 发来的消息。iframe 是不透明源（event.origin 为 'null'），origin 不可信，
 * 调用方还必须先确认 event.source 就是自己那个 iframe 的 contentWindow。
 */
export function isPreviewMessage(d: unknown): d is PreviewMessage {
  if (!isObj(d)) return false;
  if (d.type === 'ready') return true;
  if (d.type === 'page') return typeof d.pageId === 'string';
  if (d.type !== 'pick' || typeof d.path !== 'string' || !d.path.startsWith('/pages/')) return false;
  const r = d.rect;
  return isObj(r) && ['x', 'y', 'w', 'h'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]));
}

/** 只接受来自指定 iframe 的合法消息（防伪） */
export function acceptPreviewMessage(e: MessageEvent, frame: Window | null | undefined): PreviewMessage | null {
  if (!frame || e.source !== frame) return null;
  return isPreviewMessage(e.data) ? e.data : null;
}
