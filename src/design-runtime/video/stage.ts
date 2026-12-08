/**
 * 视频镜头舞台：在 preview.html 里按镜头画布原尺寸（720p 横 / 竖屏）渲染单个镜头的某一帧。
 *
 * 结构：.dv-stage（黑底，裁切）> .dv-shot（shadow root，镜头内容）+ .dv-overlay（叠加层 SVG）。
 * - code 镜头：作者 HTML 经共享白名单净化（不允许脚本、图片、外链），CSS 经共享 sanitizeCss（含 url( / @import 等整段丢弃）
 *   并额外拒绝引号内换行；样式放进 shadow root，不影响舞台和叠加层，CSS keyframes 照常生效。
 * - ai 镜头：显示静帧（poster）或首张参考图，都没有时画「AI 镜头待生成」占位；成片里的 AI 画面来自 clip（主窗口用 <video> 播放）。
 * - 时间：所有动画由虚拟时钟驱动，seek(frame) 之后的像素只取决于镜头规格和帧号。
 */
import type { VideoFormat, VideoShot } from '@shared/design/types';
import { sanitizeCss as sharedSanitizeCss, sanitizeCustomHtml } from '@shared/design/sanitize';
import type { PreviewMessage, RenderVideoMessage } from '../protocol';
import { hasBrokenString } from '../sanitize';
import { isSafeAssetUrl, type MeasureText } from '../image/compose';
import { canvasMeasure, resolveAssets } from '../image/stage';
import { frameToMs, type VirtualClock } from './clock';
import { overlayKey, overlaySvg } from './overlays';

export const VIDEO_SIZES: Record<VideoFormat['aspectRatio'], { width: number; height: number }> = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
};
export const videoSize = (aspect: VideoFormat['aspectRatio'] | undefined): { width: number; height: number } =>
  VIDEO_SIZES[aspect === '9:16' ? '9:16' : '16:9'];

/** 镜头帧数：取整，限制在 1–450 */
export const shotFrames = (shot: Pick<VideoShot, 'durationFrames'>): number =>
  Math.min(450, Math.max(1, Math.floor(Number.isFinite(shot?.durationFrames) ? shot.durationFrames : 1)));

const STYLE_ID = 'dv-style';
const LOAD_TIMEOUT = 4000;
const PAINT_TIMEOUT = 50;

const CSS = `
body.dv-body { margin: 0; overflow: hidden; background: #000; }
.dv-stage { position: relative; overflow: hidden; background: #000; }
.dv-shot { position: absolute; inset: 0; overflow: hidden; }
.dv-overlay { position: absolute; inset: 0; pointer-events: none; }
.dv-overlay svg { display: block; }
`;

/** shadow root 内的基础样式：作者样式写在它之后，可覆盖 .shot-root 以外的默认值 */
const SHOT_BASE = `
:host { all: initial; position: absolute; inset: 0; overflow: hidden; contain: strict; }
.shot-root { position: absolute; inset: 0; overflow: hidden; font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: #fff; }
.shot-ai { position: absolute; inset: 0; background: #14161c; }
.shot-ai img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.shot-ph { position: absolute; inset: 6%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px;
  border: 3px dashed rgba(160, 166, 178, 0.55); border-radius: 18px; color: #a0a6b2; text-align: center; padding: 0 8%; }
.shot-ph b { font-size: 40px; letter-spacing: 0.04em; }
.shot-ph span { font-size: 24px; line-height: 1.5; max-height: 4.5em; overflow: hidden; }
`;

/** code 镜头的样式：危险片段或引号内换行时整段丢弃 */
export function shotCss(css: unknown): string {
  if (typeof css !== 'string' || !css) return '';
  const clean = sharedSanitizeCss(css);
  return clean && !hasBrokenString(clean) ? clean : '';
}

/** code 镜头的 HTML：共享白名单净化后的字符串 */
export const shotHtml = (html: unknown): string => (typeof html === 'string' && html ? sanitizeCustomHtml(html) : '');

/** ai 镜头显示的图片：静帧优先，其次首张参考图 */
export function aiStillAsset(shot: VideoShot): string | undefined {
  if (shot.kind !== 'ai') return shot.poster?.assetId;
  return shot.poster?.assetId ?? shot.referenceAssetIds?.[0];
}

/** 把镜头内容挂到 host 的 shadow root（重复调用会替换内容） */
export function mountShot(host: HTMLElement, shot: VideoShot, assets: Record<string, string>): ShadowRoot {
  const doc = host.ownerDocument;
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  root.replaceChildren();
  const style = doc.createElement('style');
  const wrap = doc.createElement('div');
  wrap.className = 'shot-root';
  if (shot.kind === 'code') {
    style.textContent = `${SHOT_BASE}\n${shotCss(shot.css)}`;
    // 共享白名单净化后的结构（惰性 template 解析，不执行脚本、不加载资源）
    const tpl = doc.createElement('template');
    tpl.innerHTML = shotHtml(shot.html);
    wrap.appendChild(tpl.content);
  } else {
    style.textContent = SHOT_BASE;
    const ai = doc.createElement('div');
    ai.className = 'shot-ai';
    const id = aiStillAsset(shot);
    const url = id ? assets[id] : undefined;
    if (isSafeAssetUrl(url)) {
      const img = doc.createElement('img');
      img.alt = '';
      img.src = url;
      ai.appendChild(img);
    } else {
      const ph = doc.createElement('div');
      ph.className = 'shot-ph';
      const b = doc.createElement('b');
      b.textContent = shot.clip ? 'AI 镜头' : 'AI 镜头待生成';
      const span = doc.createElement('span');
      span.textContent = typeof shot.prompt === 'string' ? shot.prompt : '';
      ph.append(b, span);
      ai.appendChild(ph);
    }
    wrap.appendChild(ai);
  }
  root.append(style, wrap);
  return root;
}

export interface VideoStage {
  /** 挂载（镜头变化时）并跳到指定帧；playing 时从该帧开始循环播放 */
  render(m: RenderVideoMessage): Promise<void>;
  /** 跳到指定帧，等绘制完成后 resolve */
  seek(frame: number): Promise<void>;
  /** 当前镜头某帧的叠加层 SVG（overlays 省略时用当前镜头的） */
  overlaySvg(frame: number, overlays?: VideoShot['overlays']): string;
  readonly frames: number;
  readonly size: { width: number; height: number };
  readonly frame: number;
  destroy(): void;
}

export interface VideoStageOptions {
  post(m: PreviewMessage): void;
  clock: VirtualClock;
  measure?: MeasureText;
}

export function createVideoStage(root: HTMLElement, opts: VideoStageOptions): VideoStage {
  const doc = root.ownerDocument;
  const { clock } = opts;
  const measure = opts.measure ?? canvasMeasure(doc);
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.appendChild(style);
  }
  doc.body?.classList.add('dv-body');

  root.replaceChildren();
  root.className = 'dv-root';
  root.removeAttribute('style');
  const stage = doc.createElement('div');
  stage.className = 'dv-stage';
  const host = doc.createElement('div');
  host.className = 'dv-shot';
  const overlay = doc.createElement('div');
  overlay.className = 'dv-overlay';
  stage.append(host, overlay);
  root.appendChild(stage);

  let shot: VideoShot | null = null;
  let shotKey = '';
  let fps: number = 30;
  let size = videoSize('16:9');
  let frame = 0;
  let showOverlays = true;
  let lastOverlay = '\u0000';
  let playing = false;
  let playSeq = 0;
  let seq = 0;
  let destroyed = false;

  const frames = (): number => (shot ? shotFrames(shot) : 1);

  const paint = (): Promise<void> =>
    new Promise((resolve) => {
      // 两次真实 rAF：样式与动画时间生效并完成一次绘制后再回传。
      // 主进程的隐藏窗口可能在运行时加载前就接管了 rAF（回调不再自动触发），所以用定时器兜底，seek 总会完成。
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      clock.realRaf(() => clock.realRaf(finish));
      clock.realSetTimeout(finish, PAINT_TIMEOUT);
    });

  const applyFrame = (f: number): void => {
    frame = Math.min(frames() - 1, Math.max(0, Math.floor(Number.isFinite(f) ? f : 0)));
    clock.setTime(frameToMs(frame, fps));
    const key = showOverlays && shot ? overlayKey(shot.overlays, frame) : '';
    if (key !== lastOverlay) {
      lastOverlay = key;
      // overlaySvg 生成的文本与属性都已转义
      overlay.innerHTML = key && shot ? overlaySvg(shot.overlays, frame, size, measure) : '';
    }
  };

  const seek = async (f: number): Promise<void> => {
    applyFrame(f);
    await paint();
    if (!destroyed && shot) opts.post({ type: 'video-frame', shotId: shot.id, frame, frames: frames(), playing });
  };

  const waitAssets = (sr: ShadowRoot): Promise<void> =>
    new Promise((resolve) => {
      const imgs = [...sr.querySelectorAll('img')];
      let left = imgs.length;
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      const fonts = (doc as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready;
      const afterImages = (): void => {
        if (fonts) void fonts.then(finish, finish);
        else finish();
      };
      if (!left) return afterImages();
      imgs.forEach((img) => {
        const one = (): void => {
          if (--left <= 0) afterImages();
        };
        if (img.complete && img.naturalWidth) one();
        else {
          img.addEventListener('load', one, { once: true });
          img.addEventListener('error', one, { once: true });
        }
      });
      clock.realSetTimeout(finish, LOAD_TIMEOUT);
    });

  const loop = (id: number): void => {
    if (!playing || id !== playSeq || destroyed) return;
    clock.realSetTimeout(() => {
      if (!playing || id !== playSeq || destroyed) return;
      void seek((frame + 1) % frames()).then(() => loop(id));
    }, 1000 / fps);
  };

  const api: VideoStage = {
    async render(m) {
      const id = ++seq;
      const resolved = await resolveAssets(m.assets);
      if (id !== seq || destroyed) return;
      const nextSize = videoSize(m.format?.aspectRatio);
      const key = JSON.stringify([m.format?.aspectRatio, m.shot, Object.keys(resolved).sort().map((k) => [k, resolved[k].length])]);
      fps = 30; // 契约首版固定 30 fps
      showOverlays = m.overlays !== false;
      lastOverlay = '\u0000';
      if (key !== shotKey) {
        shotKey = key;
        shot = m.shot;
        size = nextSize;
        Object.assign(stage.style, { width: `${size.width}px`, height: `${size.height}px` });
        const sr = mountShot(host, m.shot, resolved);
        clock.addRoot(sr);
        // 新挂载的动画从第 0 帧开始；先同步一次时间再等素材
        clock.setTime(0);
        await waitAssets(sr);
        if (id !== seq || destroyed) return;
      }
      playing = !!m.playing;
      playSeq++;
      await seek(m.frame);
      if (playing) loop(playSeq);
    },
    seek(f) {
      playing = false;
      playSeq++;
      return seek(f);
    },
    overlaySvg(f, overlays) {
      return overlaySvg(overlays ?? shot?.overlays, f, size, measure);
    },
    get frames() {
      return frames();
    },
    get size() {
      return size;
    },
    get frame() {
      return frame;
    },
    destroy() {
      destroyed = true;
      playing = false;
      seq++;
      root.replaceChildren();
      doc.body?.classList.remove('dv-body');
    },
  };
  return api;
}
