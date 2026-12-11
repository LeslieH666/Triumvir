/**
 * 预览运行时入口（preview.html）。
 * - 嵌在应用里：先回传 ready，之后只接受父窗口发来的 render 消息；点击区块回传 pick。
 * - 导出的独立 HTML：boot.js 先设置 window.__DESIGN_BOOT__，这里检测到后直接渲染。
 */
import {
  isExportImageMessage,
  isRenderImageMessage,
  isRenderMessage,
  isRenderVideoMessage,
  isSlidesInput,
  isRenderBrandMessage,
  type DesignBoot,
  type PreviewMessage,
  type RenderMessage,
} from './protocol';
import { renderSpec } from './render';
import type { MeasureText } from './image/compose';
import { createImageStage, type ImageStage } from './image/stage';
import { installVirtualClock, type VirtualClock } from './video/clock';
import { createVideoStage, type VideoStage } from './video/stage';
import { renderSlides } from './slides';
import { renderBrand } from './brand';

/** 主进程在隔离窗口里导出图片时调用（executeJavaScript）：等 ready 后取 svg() / png() */
export interface DesignImageHandle {
  ready: Promise<void>;
  svg(): string;
  png(): Promise<string>;
}

/**
 * 主进程在隐藏窗口里渲染视频镜头时调用：等 ready 后逐帧 await seek(n)（n = 0…frames-1）再取像素。
 * overlaySvg(frame, overlays?) 返回叠加层的透明 SVG（合成时画到 canvas 上，与预览一致）。
 */
export interface DesignVideoHandle {
  ready: Promise<void>;
  width: number;
  height: number;
  fps: number;
  frames: number;
  seek(frame: number): Promise<void>;
  overlaySvg(frame: number, overlays?: import('@shared/design/types').VideoOverlay[]): string;
}

declare global {
  interface Window {
    __DESIGN_BOOT__?: DesignBoot;
    __DESIGN_IMAGE__?: DesignImageHandle;
    __DESIGN_VIDEO__?: DesignVideoHandle;
    __DESIGN_SLIDES__?: { ready: Promise<void> };
  }
}

export interface PreviewOptions {
  /** 文字测量（测试注入确定性实现；默认用 canvas） */
  measure?: MeasureText;
}

export function startPreview(win: Window, root: HTMLElement, opts: PreviewOptions = {}): () => void {
  const embedded = win.parent !== win;
  let last: RenderMessage | null = null;
  let pageId: string | undefined;
  let picked: string | null = null;

  const post = (m: PreviewMessage): void => {
    // 父窗口与本页都是不同源（本页为不透明源），只能用 '*'；消息里不含敏感信息
    if (embedded) win.parent.postMessage(m, '*');
  };

  const markPicked = (): void => {
    root.querySelectorAll('[data-picked]').forEach((el) => el.removeAttribute('data-picked'));
    if (!picked) return;
    root.querySelector(`[data-spec-path="${CSS.escape(picked)}"]`)?.setAttribute('data-picked', '');
  };

  let stage: ImageStage | null = null;
  let video: VideoStage | null = null;
  let clock: VirtualClock | null = null;
  const dropVideo = (): void => {
    video?.destroy();
    video = null;
    clock?.uninstall();
    clock = null;
  };
  const dropImage = (): void => {
    stage?.destroy();
    stage = null;
  };
  const imageStage = (): ImageStage => {
    if (video) dropVideo();
    return (stage ??= createImageStage(root, { post, measure: opts.measure }));
  };
  const videoStage = (): VideoStage => {
    if (stage) dropImage();
    // 虚拟时钟只在渲染视频时安装，界面 / 图片预览不受影响
    clock ??= installVirtualClock(win as Window & typeof globalThis);
    return (video ??= createVideoStage(root, { post, clock, measure: opts.measure }));
  };

  const draw = (): void => {
    if (!last) return;
    dropImage();
    dropVideo();
    renderSpec(root, last.spec, { mockData: last.mockData, pageId, highlights: last.highlights, pickable: last.pickable, bare: last.bare });
    markPicked();
  };

  const onMessage = (e: MessageEvent): void => {
    // 防伪：只接受父窗口（应用）发来的消息
    if (!embedded || e.source !== win.parent) return;
    if (e.data?.type === 'render-slides' && isSlidesInput(e.data) && e.data.mode === 'preview') {
      last = null;
      dropImage();
      dropVideo();
      void renderSlides(root, e.data);
      return;
    }
    if (isRenderBrandMessage(e.data)) {
      last = null;
      dropImage();
      dropVideo();
      renderBrand(root, e.data.spec, e.data.assets);
      return;
    }
    if (isRenderVideoMessage(e.data)) {
      last = null;
      void videoStage().render(e.data);
      return;
    }
    if (isRenderImageMessage(e.data)) {
      last = null;
      void imageStage().render(e.data);
      return;
    }
    if (isExportImageMessage(e.data)) {
      const { requestId, format } = e.data;
      if (!stage) return post({ type: 'export-result', requestId, format, error: '还没有渲染图片' });
      const s = stage;
      void (format === 'svg' ? Promise.resolve(s.svg()) : s.png()).then(
        (data) => post({ type: 'export-result', requestId, format, data }),
        (err: unknown) => post({ type: 'export-result', requestId, format, error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
    if (!isRenderMessage(e.data)) return;
    const pageChanged = e.data.pageId !== last?.pageId;
    last = e.data;
    if (pageChanged || pageId === undefined) pageId = e.data.pageId;
    if (pageChanged) picked = null;
    draw();
  };

  const onClick = (e: MouseEvent): void => {
    const target = e.target as Element | null;
    if (!target?.closest) return;
    const nav = target.closest('[data-nav-page]');
    if (nav) {
      pageId = nav.getAttribute('data-nav-page') ?? undefined;
      picked = null;
      draw();
      if (pageId) post({ type: 'page', pageId });
      return;
    }
    if (!last?.pickable) return;
    const block = target.closest('[data-spec-path]');
    if (!block) return;
    e.preventDefault();
    e.stopPropagation();
    picked = block.getAttribute('data-spec-path');
    markPicked();
    const r = block.getBoundingClientRect();
    if (picked) post({ type: 'pick', path: picked, rect: { x: r.left, y: r.top, w: r.width, h: r.height } });
  };

  win.addEventListener('message', onMessage);
  root.addEventListener('click', onClick, true);

  const boot = win.__DESIGN_BOOT__;
  if (boot && isSlidesInput(boot.slides)) {
    win.__DESIGN_SLIDES__ = { ready: renderSlides(root, boot.slides) };
  } else if (boot && typeof boot === 'object' && boot.video && typeof boot.video === 'object') {
    const v = boot.video;
    const msg = { type: 'render-video' as const, format: v.format, shot: v.shot, assets: v.assets ?? {}, frame: v.frame ?? 0, overlays: v.overlays === true };
    if (isRenderVideoMessage(msg)) {
      const s = videoStage();
      const ready = s.render(msg);
      win.__DESIGN_VIDEO__ = {
        ready,
        get width() {
          return s.size.width;
        },
        get height() {
          return s.size.height;
        },
        fps: 30,
        get frames() {
          return s.frames;
        },
        seek: (f) => s.seek(f),
        overlaySvg: (f, overlays) => s.overlaySvg(f, overlays),
      };
    }
  } else if (boot && typeof boot === 'object' && boot.image && typeof boot.image === 'object') {
    const s = imageStage();
    const ready = s.render({ type: 'render-image', composition: boot.image.composition, assets: boot.image.assets ?? {} });
    win.__DESIGN_IMAGE__ = { ready, svg: () => s.svg(), png: () => s.png() };
  } else if (boot && typeof boot === 'object' && boot.spec) {
    last = { type: 'render', spec: boot.spec, mockData: boot.mockData, pageId: boot.pageId };
    pageId = boot.pageId;
    draw();
  }
  post({ type: 'ready' });

  return () => {
    win.removeEventListener('message', onMessage);
    root.removeEventListener('click', onClick, true);
    dropImage();
    dropVideo();
  };
}

/** 浏览器里自动启动；测试环境下由用例手动调用 startPreview */
export function autoStart(): void {
  const root = document.getElementById('app');
  if (root) startPreview(window, root);
}
