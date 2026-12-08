/**
 * 借用沙箱运行时把构图导出成 SVG / PNG：临时创建一个隐藏的 preview.html iframe，
 * ready 后发送 render-image，等 image-rendered 再请求 export-image，拿到结果即移除。
 * 主界面不能直接 import 运行时代码（preview 必须是自包含的单脚本），所以走消息。
 * 用途：草图精绘（sketch-to-image）方向的 sketchSvg 取自选中图片卡片的合成结果。
 */
import type { ImageComposition } from '@shared/design/types';
import { previewUrl } from './PreviewFrame';
import { acceptPreviewMessage, type ExportImageMessage, type RenderImageMessage } from './previewMessages';

export function exportViaRuntime(
  composition: ImageComposition,
  assets: Record<string, string>,
  format: 'svg' | 'png',
  timeoutMs = 15000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    Object.assign(frame.style, { position: 'fixed', left: '-100000px', top: '0', width: `${composition.width}px`, height: `${composition.height}px`, border: '0', visibility: 'hidden' });
    const requestId = `x-${crypto.randomUUID()}`;
    let settled = false;
    const finish = (err: Error | null, data?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      frame.remove();
      if (err) reject(err);
      else resolve(data!);
    };
    const onMessage = (e: MessageEvent): void => {
      const m = acceptPreviewMessage(e, frame.contentWindow);
      if (!m) return;
      if (m.type === 'ready') {
        const msg: RenderImageMessage = { type: 'render-image', composition, assets };
        frame.contentWindow?.postMessage(msg, '*');
      } else if (m.type === 'image-rendered') {
        const msg: ExportImageMessage = { type: 'export-image', requestId, format };
        frame.contentWindow?.postMessage(msg, '*');
      } else if (m.type === 'export-result' && m.requestId === requestId) {
        if (m.error || !m.data) finish(new Error(m.error || '导出失败'));
        else finish(null, m.data);
      }
    };
    const timer = setTimeout(() => finish(new Error('导出超时')), timeoutMs);
    window.addEventListener('message', onMessage);
    frame.src = previewUrl();
    document.body.appendChild(frame);
  });
}
