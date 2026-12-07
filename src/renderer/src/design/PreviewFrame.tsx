import { memo, useEffect, useRef, useState } from 'react';
import type { DesignSpec, MockData } from '@shared/design/types';
import { PREVIEW_H, PREVIEW_W } from './ops';
import { acceptPreviewMessage, type PickRect, type RenderMessage } from './previewMessages';

/** preview.html 与 index.html 同目录：dev 下是 Vite 服务器，生产环境是 out/renderer/ */
export const previewUrl = (): string => new URL('preview.html', document.baseURI).toString();

export interface PreviewFrameProps {
  spec: DesignSpec;
  mockData?: MockData;
  pageId?: string;
  highlights?: string[];
  pickable?: boolean;
  bare?: boolean;
  /** 显示宽度（px）；内部按 1280 宽的视口渲染后缩放 */
  width: number;
  height?: number;
  title?: string;
  /** rect 已换算到本组件坐标（缩放后） */
  onPick?(path: string, rect: PickRect): void;
  onPage?(pageId: string): void;
}

/**
 * 沙箱预览：sandbox="allow-scripts"（不加 allow-same-origin），iframe 拿不到 window.hub。
 * 只处理 event.source 为本 iframe 的消息。
 */
export const PreviewFrame = memo(function PreviewFrame(props: PreviewFrameProps): React.JSX.Element {
  const { spec, mockData, pageId, highlights, pickable, bare, width, title } = props;
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const scale = width / PREVIEW_W;
  const viewH = props.height ? props.height / scale : PREVIEW_H;
  const cb = useRef(props);
  cb.current = props;

  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const m = acceptPreviewMessage(e, ref.current?.contentWindow);
      if (!m) return;
      if (m.type === 'ready') setReady(true);
      else if (m.type === 'pick') {
        const s = cb.current.width / PREVIEW_W;
        cb.current.onPick?.(m.path, { x: m.rect.x * s, y: m.rect.y * s, w: m.rect.w * s, h: m.rect.h * s });
      } else if (m.type === 'page') cb.current.onPage?.(m.pageId);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const msg: RenderMessage = { type: 'render', spec, mockData, pageId, highlights, pickable, bare };
    // iframe 是不透明源，只能用 '*'；内容是规格本身，不含敏感信息
    ref.current?.contentWindow?.postMessage(msg, '*');
  }, [ready, spec, mockData, pageId, highlights, pickable, bare]);

  return (
    <div className="dz-preview" style={{ width, height: viewH * scale }}>
      <iframe
        ref={ref}
        title={title ?? '设计预览'}
        src={previewUrl()}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        style={{ width: PREVIEW_W, height: viewH, transform: `scale(${scale})` }}
      />
    </div>
  );
});
