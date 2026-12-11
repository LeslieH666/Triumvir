import { useEffect, useRef, useState } from 'react';
import type { RenderBrandMessage, RenderSlidesMessage } from '../../../design-runtime/protocol';
import { previewUrl } from './PreviewFrame';
import { acceptPreviewMessage } from './previewMessages';

export function MediaPreviewFrame({ message, width, height, title, lazy }: {
  message: RenderSlidesMessage | RenderBrandMessage;
  width: number;
  height: number;
  title: string;
  lazy?: boolean;
}): React.JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const receive = (event: MessageEvent): void => {
      if (acceptPreviewMessage(event, frame.current?.contentWindow)?.type === 'ready') setReady(true);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  useEffect(() => {
    if (ready) frame.current?.contentWindow?.postMessage(message, '*');
  }, [ready, message]);
  const sourceWidth = message.type === 'render-brand' ? 800 : message.spec.aspectRatio === '4:3' ? 960 : 1280;
  const sourceHeight = message.type === 'render-brand' ? 560 : 720;
  return (
    <div className="dz-preview dz-p4-preview" style={{ width, height }}>
      <iframe
        ref={frame}
        src={previewUrl()}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        loading={lazy ? 'lazy' : 'eager'}
        tabIndex={-1}
        style={{ width: sourceWidth, height: sourceHeight, transform: `scale(${width / sourceWidth})` }}
      />
    </div>
  );
}
