import { memo, useEffect, useRef, useState } from 'react';
import type { ImageComposition, ImageRect } from '@shared/design/types';
import { previewUrl } from './PreviewFrame';
import { acceptPreviewMessage, type ImageTool, type RenderImageMessage } from './previewMessages';

export interface ImagePreviewFrameProps {
  composition: ImageComposition;
  /** 资产 ID → data URL（主窗口解析后传入） */
  assets: Record<string, string>;
  /** 显示宽度；iframe 内按构图原尺寸渲染后缩放 */
  width: number;
  tool?: ImageTool;
  selectedLayerId?: string | null;
  region?: ImageRect | null;
  title?: string;
  onPickLayer?(layerId: string | null): void;
  onRegion?(layerId: string, rect: ImageRect): void;
  onRendered?(): void;
}

/**
 * 图片构图的沙箱预览：与 PreviewFrame 同一个 preview.html（sandbox="allow-scripts"，不透明源）。
 * ready 之后发送 render-image；只处理 event.source 为本 iframe 的消息。回传坐标都是构图像素。
 */
export const ImagePreviewFrame = memo(function ImagePreviewFrame(props: ImagePreviewFrameProps): React.JSX.Element {
  const { composition, assets, width, tool = 'none', selectedLayerId, region, title } = props;
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const cw = Math.max(1, composition.width);
  const ch = Math.max(1, composition.height);
  const scale = width / cw;
  const cb = useRef(props);
  cb.current = props;

  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const m = acceptPreviewMessage(e, ref.current?.contentWindow);
      if (!m) return;
      if (m.type === 'ready') setReady(true);
      else if (m.type === 'pick-layer') cb.current.onPickLayer?.(m.layerId);
      else if (m.type === 'region') cb.current.onRegion?.(m.layerId, m.rect);
      else if (m.type === 'image-rendered') cb.current.onRendered?.();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const msg: RenderImageMessage = { type: 'render-image', composition, assets, tool, selectedLayerId: selectedLayerId ?? null, region: region ?? null };
    // iframe 是不透明源，只能用 '*'；内容是构图与本项目资产，不含密钥等敏感信息
    ref.current?.contentWindow?.postMessage(msg, '*');
  }, [ready, composition, assets, tool, selectedLayerId, region]);

  return (
    <div className="dz-preview dz-image-preview" style={{ width, height: ch * scale }}>
      <iframe
        ref={ref}
        title={title ?? '图片预览'}
        src={previewUrl()}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        style={{ width: cw, height: ch, transform: `scale(${scale})` }}
      />
    </div>
  );
});
