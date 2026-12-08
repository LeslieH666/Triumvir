import { BrowserWindow, session, type NativeImage } from 'electron';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sanitizeCss, sanitizeCustomHtml } from '@shared/design/sanitize';
import type { VideoCard, VideoFormat, VideoShot } from '@shared/design/types';
import { DesignFailure } from './errors';
import { bootDesignRuntime } from './export';
import type { RasterImage } from './image-bytes';
import { videoBrowser, type OverlayChange } from './video-browser';
import { videoBytes } from './video-bytes';
import type { VideoRenderer } from './video-generate';
import { registerVideoProtocol, VIDEO_SCHEME } from './video-protocol';
import { videoSize, videoTimeline } from './video-timeline';
import type { DesignStore } from './store';

type CodeShot = Extract<VideoShot, { kind: 'code' }>;
type Size = ReturnType<typeof videoSize>;
const CODE_PARTITION = 'design-video-preview';
const ENCODER_PARTITION = 'design-video-encoder';
const workerPage = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; connect-src ${VIDEO_SCHEME}:">`;
const nodeRequire = createRequire(import.meta.url);

async function withWindow<T>(html: string, size: Size, partition: string, signal: AbortSignal,
  work: (window: BrowserWindow) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'triumvir-design-video-'));
  let window: BrowserWindow | undefined;
  const stop = () => { if (window && !window.isDestroyed()) window.destroy(); };
  try {
    const path = join(dir, 'video.html');
    await writeFile(path, html, { flag: 'wx', mode: 0o600, signal });
    signal.throwIfAborted();
    window = new BrowserWindow({
      ...size, useContentSize: true, frame: false, show: false, backgroundColor: '#000000',
      webPreferences: { partition, offscreen: partition === CODE_PARTITION, sandbox: true, contextIsolation: true,
        nodeIntegration: false, backgroundThrottling: false, webSecurity: true },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    signal.addEventListener('abort', stop, { once: true });
    const target = window;
    const result = await new Promise<T>((resolve, reject) => {
      const rejectOnClose = () => reject(signal.reason ?? new DesignFailure('VIDEO_RENDER_FAILED', '视频渲染窗口意外关闭，请重试', true));
      target.once('closed', rejectOnClose);
      void target.loadFile(path).then(() => work(target)).then(resolve, reject).finally(() => {
        target.removeListener('closed', rejectOnClose);
      });
    });
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DesignFailure) throw error;
    if (String(error).includes('VIDEO_DECODER_UNAVAILABLE')) {
      throw new DesignFailure('VIDEO_CODEC_UNAVAILABLE', '当前设备不支持解码部分镜头的视频格式，无法完成合成');
    }
    if (String(error).includes('VIDEO_SIZE_LIMIT')) {
      throw new DesignFailure('INVALID_ASSET', '编码后的视频超过 120 MB 限制，请缩短总时长或减少镜头后重试');
    }
    throw new DesignFailure('VIDEO_RENDER_FAILED', '视频渲染失败，请检查镜头内容及预览运行时后重试', true);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function capture(window: BrowserWindow, format: VideoFormat, frame: number): Promise<NativeImage> {
  await window.webContents.executeJavaScript(`window.__DESIGN_VIDEO__.seek(${frame})`);
  const size = videoSize(format);
  const image = await window.webContents.capturePage({ x: 0, y: 0, ...size }, { stayHidden: true, stayAwake: true });
  if (image.isEmpty()) throw new DesignFailure('VIDEO_RENDER_FAILED', '未能捕获到镜头画面，请重试', true);
  const actual = image.getSize();
  return actual.width === size.width && actual.height === size.height ? image : image.resize(size);
}

function raster(image: NativeImage): RasterImage {
  return { bytes: image.toPNG(), mime: 'image/png', extension: 'png' };
}

let engineScript: Promise<string> | undefined;
function browserScript() {
  engineScript ??= Promise.all([
    readFile(nodeRequire.resolve('mp4-muxer'), 'utf8'),
    readFile(join(dirname(nodeRequire.resolve('mediabunny')), 'mediabunny.min.cjs'), 'utf8'),
  ]).then(([mp4, media]) =>
    `(() => { ${mp4}\n${media}\nwindow.designEncoder = (${videoBrowser.toString()})(Mediabunny, Mp4Muxer); })()`);
  return engineScript;
}

export class ChromiumVideoRenderer implements VideoRenderer {
  constructor(private readonly runtimeDir: string, store: DesignStore, private readonly forceWebm = false) {
    registerVideoProtocol(session.fromPartition(ENCODER_PARTITION).protocol, store);
  }

  private async preview<T>(format: VideoFormat, shot: CodeShot, signal: AbortSignal,
    run: (window: BrowserWindow) => Promise<T>,
  ): Promise<T> {
    const { clip, poster, ...content } = shot;
    const clean = { ...content, html: sanitizeCustomHtml(shot.html), css: sanitizeCss(shot.css), overlays: [] };
    const html = await bootDesignRuntime(this.runtimeDir, { video: { format, shot: clean } });
    return withWindow(html, videoSize(format), CODE_PARTITION, signal, async (window) => {
      const ready = await window.webContents.executeJavaScript(`(async () => {
        const runtime = window.__DESIGN_VIDEO__;
        if (typeof runtime?.seek !== 'function' || !runtime.ready) return false;
        await runtime.ready;
        await document.fonts.ready;
        return true;
      })()`);
      if (!ready) throw new DesignFailure('RUNTIME_INVALID', '预览运行时缺少视频渲染入口，请重新构建或更新应用', true);
      return run(window);
    });
  }

  private encode<T>(format: VideoFormat, signal: AbortSignal, run: (window: BrowserWindow) => Promise<T>): Promise<T> {
    const size = videoSize(format);
    return withWindow(workerPage, size, ENCODER_PARTITION, signal, async (window) => {
      await window.webContents.executeJavaScript(await browserScript());
      const ready = await window.webContents.executeJavaScript(
        `window.designEncoder.init(${JSON.stringify({ ...size, fps: format.fps })}, ${this.forceWebm})`,
      );
      if (!ready) throw new DesignFailure('VIDEO_CODEC_UNAVAILABLE', '当前设备不支持 H.264 与 VP9 视频编码，无法在本地渲染视频');
      return run(window);
    });
  }

  private async finish(window: BrowserWindow) {
    const size: number = await window.webContents.executeJavaScript(
      '(async () => { window.designVideoBytes = await window.designEncoder.finish(); return window.designVideoBytes.length; })()',
    );
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < size; offset += 4 * 1024 * 1024) {
      const end = Math.min(size, offset + 4 * 1024 * 1024);
      const bytes: Uint8Array = await window.webContents.executeJavaScript(`window.designVideoBytes.slice(${offset}, ${end})`);
      chunks.push(Buffer.from(bytes));
    }
    return videoBytes(Buffer.concat(chunks, size));
  }

  poster(format: VideoFormat, shot: CodeShot, signal: AbortSignal): Promise<RasterImage> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    return this.preview(format, shot, deadline, async (window) => raster(await capture(window, format, 0)));
  }

  render(format: VideoFormat, shot: CodeShot, signal: AbortSignal, progress: (completed: number, total: number) => void) {
    return this.preview(format, shot, signal, (preview) => this.encode(format, signal, async (encoder) => {
      const frames = shot.durationFrames;
      let poster: RasterImage | undefined;
      for (let index = 0; index < frames; index++) {
        signal.throwIfAborted();
        const frame = await capture(preview, format, index);
        if (!poster) poster = raster(frame);
        await encoder.webContents.executeJavaScript(`window.designEncoder.image(${JSON.stringify(frame.toDataURL())}, ${index})`);
        if ((index + 1) % 6 === 0 || index + 1 === frames) progress(index + 1, frames);
      }
      return { video: await this.finish(encoder), poster: poster! };
    }));
  }

  compose(card: VideoCard, urls: string[], signal: AbortSignal, progress: (completed: number, total: number) => void) {
    const { shots, totalFrames } = videoTimeline(card.timeline);
    // The preview stage supplies a single SVG renderer for either code or AI clip overlays.
    const blank: CodeShot = { id: 'overlays', name: 'Overlays', kind: 'code', durationFrames: 1, html: '<div></div>', css: '', overlays: [] };
    return this.preview({ aspectRatio: card.timeline.aspectRatio, fps: card.timeline.fps }, blank, signal, async (preview) => {
      const overlayTracks = shots.map(({ shot, start }) => ({ overlays: shot.overlays, start }));
      const ready = await preview.webContents.executeJavaScript(`(() => {
        if (typeof window.__DESIGN_VIDEO__.overlaySvg !== 'function') return false;
        window.designOverlayTracks = ${JSON.stringify(overlayTracks)};
        return true;
      })()`);
      if (!ready) throw new DesignFailure('RUNTIME_INVALID', '预览运行时缺少视频叠加层入口，请重新构建或更新应用', true);
      // SVG output changes only when an overlay enters or leaves its half-open frame interval.
      const changes = shots.flatMap(({ shot, start, end }, shotIndex) => {
        const boundaries = new Set([0, ...shot.overlays.flatMap(({ startFrame, endFrame }) => [startFrame, endFrame])]);
        return [...boundaries].filter((offset) => start + offset < end).map((offset) => ({ frame: start + offset, shotIndex }));
      }).sort((a, b) => a.frame - b.frame);
      return this.encode(card.timeline, signal, async (window) => {
        const plan = shots.map(({ start, end, fade }, index) => ({ url: urls[index], start, end, fade }));
        await window.webContents.executeJavaScript(`window.designEncoder.compose(${JSON.stringify(plan)})`);
        let changeIndex = 0;
        for (let frame = 0; frame < totalFrames; frame += 6) {
          signal.throwIfAborted();
          const end = Math.min(totalFrames, frame + 6);
          const batchStart = changeIndex;
          while (changes[changeIndex]?.frame < end) changeIndex++;
          const batch = changes.slice(batchStart, changeIndex);
          const overlays: OverlayChange[] = batch.length ? await preview.webContents.executeJavaScript(`
            ${JSON.stringify(batch)}.map(({ frame, shotIndex }) => {
              const { start, overlays } = window.designOverlayTracks[shotIndex];
              return { frame, shotIndex, svg: window.__DESIGN_VIDEO__.overlaySvg(frame - start, overlays) };
            })
          `) : [];
          await window.webContents.executeJavaScript(`window.designEncoder.step(${frame}, ${end}, ${JSON.stringify(overlays)})`);
          progress(end, totalFrames);
        }
        return this.finish(window);
      });
    });
  }
}
