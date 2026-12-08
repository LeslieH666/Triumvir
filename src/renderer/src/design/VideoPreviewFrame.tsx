import { memo, useEffect, useRef, useState } from 'react';
import type { VideoFormat, VideoShot } from '@shared/design/types';
import { previewUrl } from './PreviewFrame';
import { acceptPreviewMessage, type RenderVideoMessage } from './previewMessages';
import { videoDims } from './videoOps';

export interface VideoPreviewFrameProps {
  format: VideoFormat;
  shot: VideoShot;
  /** 资产 ID → data URL（静帧、参考图） */
  assets: Record<string, string>;
  /** 显示宽度；iframe 内按 720p 原尺寸渲染后缩放 */
  width: number;
  /** 暂停时显示的帧；播放时作为起点 */
  frame: number;
  playing?: boolean;
  /** 是否画字幕 / 文字 / 图表（默认画） */
  overlays?: boolean;
  title?: string;
  /** iframe 已绘制到某帧（播放时每帧一次） */
  onFrame?(frame: number, playing: boolean): void;
}

/**
 * 视频镜头的沙箱预览：与界面 / 图片同一个 preview.html（sandbox="allow-scripts"，不透明源）。
 * ready 之后发送 render-video，由运行时的虚拟时钟逐帧渲染；只处理 event.source 为本 iframe 的消息。
 * 播放中 iframe 自己推进帧并回传 video-frame，这里不再重发帧号，避免两边同时驱动。
 */
export const VideoPreviewFrame = memo(function VideoPreviewFrame(props: VideoPreviewFrameProps): React.JSX.Element {
  const { format, shot, assets, width, frame, playing = false, overlays = true, title } = props;
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const { width: cw, height: ch } = videoDims(format);
  const scale = width / cw;
  const cb = useRef(props);
  cb.current = props;

  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const m = acceptPreviewMessage(e, ref.current?.contentWindow);
      if (!m) return;
      if (m.type === 'ready') setReady(true);
      else if (m.type === 'video-frame' && m.shotId === cb.current.shot.id) cb.current.onFrame?.(m.frame, m.playing);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const seekFrame = playing ? null : frame;
  useEffect(() => {
    if (!ready) return;
    const msg: RenderVideoMessage = {
      type: 'render-video',
      format: { aspectRatio: format.aspectRatio, fps: 30 },
      shot,
      assets,
      frame: seekFrame ?? cb.current.frame,
      playing,
      overlays,
    };
    // iframe 是不透明源，只能用 '*'；内容是镜头规格与本项目资产，不含密钥等敏感信息
    ref.current?.contentWindow?.postMessage(msg, '*');
  }, [ready, format.aspectRatio, shot, assets, seekFrame, playing, overlays]);

  return (
    <div className="dz-preview dz-video-preview" style={{ width, height: ch * scale }}>
      <iframe
        ref={ref}
        title={title ?? '镜头预览'}
        src={previewUrl()}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        style={{ width: cw, height: ch, transform: `scale(${scale})` }}
      />
    </div>
  );
});
