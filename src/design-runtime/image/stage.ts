/**
 * 图片卡片的预览舞台：在 iframe 里按构图原尺寸渲染合成后的 SVG，上面叠一层交互层（选中框、框选区域）。
 * 交互层不进入合成结果，导出的 SVG / PNG 与预览像素一致。
 */
import type { ImageComposition, ImageRect } from '@shared/design/types';
import type { ImageTool, PreviewMessage, RenderImageMessage } from '../protocol';
import { approxMeasure, compositionToSvg, hitLayer, isSafeAssetUrl, layerRect, normalizeComposition, regionRect, type AssetUrls, type MeasureText } from './compose';

const STYLE_ID = 'di-style';
const LOAD_TIMEOUT = 4000;

const CSS = `
body.di-body { margin: 0; overflow: hidden; background: transparent; }
.di-stage { position: relative; overflow: hidden; user-select: none; }
.di-art { position: absolute; inset: 0; }
.di-art svg { display: block; }
.di-stage[data-transparent] .di-art {
  background-color: #fff;
  background-image: linear-gradient(45deg, #d9dce1 25%, transparent 25%, transparent 75%, #d9dce1 75%),
    linear-gradient(45deg, #d9dce1 25%, transparent 25%, transparent 75%, #d9dce1 75%);
  background-size: 32px 32px; background-position: 0 0, 16px 16px;
}
.di-overlay { position: absolute; inset: 0; }
.di-stage[data-tool="pick"] .di-overlay { cursor: pointer; }
.di-stage[data-tool="region"] .di-overlay { cursor: crosshair; }
.di-box { position: absolute; box-sizing: border-box; pointer-events: none; }
.di-sel { outline: 2px solid #4f7cff; outline-offset: 0; box-shadow: 0 0 0 9999px rgba(10, 14, 22, 0.08); }
.di-region { border: 2px dashed #ff8a3d; background: rgba(255, 138, 61, 0.16); }
`;

/** 浏览器里用 canvas 测量文字；拿不到 2d 上下文时退回近似值 */
export function canvasMeasure(doc: Document): MeasureText {
  let ctx: CanvasRenderingContext2D | null | undefined;
  return (text, font) => {
    if (ctx === undefined) {
      try {
        ctx = doc.createElement('canvas').getContext('2d');
      } catch {
        ctx = null;
      }
    }
    if (!ctx) return approxMeasure(text, font);
    ctx.font = font;
    return ctx.measureText(text).width;
  };
}

function blobToDataUrl(b: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === 'string' ? r.result : null);
    r.onerror = () => resolve(null);
    r.readAsDataURL(b);
  });
}

/** 只保留安全的 data:image 资产；Blob 转成 data URL（导出的 SVG 需要自包含） */
export async function resolveAssets(raw: Record<string, string | Blob>): Promise<AssetUrls> {
  const out: AssetUrls = {};
  for (const [id, v] of Object.entries(raw ?? {})) {
    const url = typeof Blob !== 'undefined' && v instanceof Blob ? await blobToDataUrl(v) : v;
    if (isSafeAssetUrl(url)) out[id] = url;
  }
  return out;
}

export interface ImageStage {
  /** 位图加载完（或超时）后 resolve */
  render(m: RenderImageMessage): Promise<void>;
  /** 当前构图的 SVG 文本（与预览相同） */
  svg(): string;
  /** 当前构图按原尺寸栅格化的 data:image/png URL */
  png(): Promise<string>;
  destroy(): void;
}

export interface StageOptions {
  post(m: PreviewMessage): void;
  measure?: MeasureText;
}

export function createImageStage(root: HTMLElement, opts: StageOptions): ImageStage {
  const doc = root.ownerDocument;
  const measure = opts.measure ?? canvasMeasure(doc);
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.appendChild(style);
  }
  doc.body?.classList.add('di-body');

  let comp: ImageComposition = { width: 1, height: 1, layers: [] };
  let assets: AssetUrls = {};
  let svgText = '';
  let tool: ImageTool = 'none';
  let selected: string | null = null;
  let region: ImageRect | null = null;
  let seq = 0;
  let drag: { layerId: string; a: { x: number; y: number }; id: number } | null = null;

  root.replaceChildren();
  root.className = 'di-root';
  root.removeAttribute('style');
  const stage = doc.createElement('div');
  stage.className = 'di-stage';
  const art = doc.createElement('div');
  art.className = 'di-art';
  const overlay = doc.createElement('div');
  overlay.className = 'di-overlay';
  const selBox = doc.createElement('div');
  selBox.className = 'di-box di-sel';
  const regionBox = doc.createElement('div');
  regionBox.className = 'di-box di-region';
  overlay.append(selBox, regionBox);
  stage.append(art, overlay);
  root.appendChild(stage);

  const place = (el: HTMLElement, r: ImageRect | null): void => {
    if (!r) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
  };

  const drawOverlay = (): void => {
    stage.dataset.tool = tool;
    const layer = selected ? comp.layers.find((l) => l.id === selected) : undefined;
    place(selBox, tool !== 'none' && layer ? layerRect(layer) : null);
    place(regionBox, tool === 'region' ? region : null);
  };

  /** 事件坐标 → 构图像素 */
  const toPx = (e: PointerEvent): { x: number; y: number } => {
    const r = stage.getBoundingClientRect();
    const sx = r.width ? comp.width / r.width : 1;
    const sy = r.height ? comp.height / r.height : 1;
    return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
  };

  const onDown = (e: PointerEvent): void => {
    if (tool === 'none' || e.button !== 0) return;
    e.preventDefault();
    const p = toPx(e);
    if (tool === 'pick') {
      const hit = hitLayer(comp, p.x, p.y);
      selected = hit?.id ?? null;
      drawOverlay();
      opts.post({ type: 'pick-layer', layerId: selected });
      return;
    }
    // 框选：起点落在选中图层内时沿用该图层，否则取命中的最上层图层
    const cur = selected ? comp.layers.find((l) => l.id === selected) : undefined;
    const inCur = cur && (() => {
      const r = layerRect(cur);
      return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
    })();
    const layer = inCur ? cur : hitLayer(comp, p.x, p.y);
    if (!layer) return;
    if (layer.id !== selected) {
      selected = layer.id;
      opts.post({ type: 'pick-layer', layerId: selected });
    }
    drag = { layerId: layer.id, a: p, id: e.pointerId };
    region = null;
    try {
      overlay.setPointerCapture?.(e.pointerId);
    } catch {
      /* 测试环境没有 pointer capture */
    }
    drawOverlay();
  };

  const current = (e: PointerEvent): ImageRect | null => {
    const layer = drag && comp.layers.find((l) => l.id === drag!.layerId);
    return layer && drag ? regionRect(comp, layer, drag.a, toPx(e)) : null;
  };

  const onMove = (e: PointerEvent): void => {
    if (!drag) return;
    region = current(e);
    drawOverlay();
  };

  const onUp = (e: PointerEvent): void => {
    if (!drag) return;
    const r = current(e);
    const layerId = drag.layerId;
    drag = null;
    region = r;
    drawOverlay();
    if (r) opts.post({ type: 'region', layerId, rect: r });
  };

  overlay.addEventListener('pointerdown', onDown);
  overlay.addEventListener('pointermove', onMove);
  overlay.addEventListener('pointerup', onUp);
  overlay.addEventListener('pointercancel', () => {
    drag = null;
  });

  /** 等构图里的位图都加载完（或超时）再回传 image-rendered；被更新的渲染取代时不回传 */
  const waitImages = (id: number): Promise<void> =>
    new Promise((resolve) => {
      const imgs = [...art.querySelectorAll('image')];
      let left = imgs.length;
      let sent = false;
      const done = (): void => {
        if (sent) return;
        sent = true;
        if (id === seq) opts.post({ type: 'image-rendered', width: comp.width, height: comp.height });
        resolve();
      };
      if (!left) return done();
      const one = (): void => {
        if (--left <= 0) done();
      };
      imgs.forEach((img) => {
        img.addEventListener('load', one, { once: true });
        img.addEventListener('error', one, { once: true });
      });
      setTimeout(done, LOAD_TIMEOUT);
    });

  const stageApi: ImageStage = {
    async render(m) {
      const id = ++seq;
      const resolved = await resolveAssets(m.assets);
      if (id !== seq) return; // 已有更新的渲染
      comp = normalizeComposition(m.composition);
      assets = resolved;
      tool = m.tool ?? 'none';
      selected = m.selectedLayerId ?? null;
      region = m.region ?? null;
      svgText = compositionToSvg(comp, assets, measure);
      Object.assign(stage.style, { width: `${comp.width}px`, height: `${comp.height}px` });
      if (comp.background) stage.removeAttribute('data-transparent');
      else stage.setAttribute('data-transparent', '');
      // svgText 由 compositionToSvg 生成：所有文本与属性都已转义，位图只允许 data:image
      art.innerHTML = svgText;
      drawOverlay();
      await waitImages(id);
    },
    svg: () => svgText,
    png() {
      const w = comp.width;
      const h = comp.height;
      const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          try {
            const canvas = doc.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('无法创建画布');
            ctx.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/png'));
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        };
        img.onerror = () => reject(new Error('构图栅格化失败'));
        img.src = src;
      });
    },
    destroy() {
      seq++;
      overlay.removeEventListener('pointerdown', onDown);
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', onUp);
      root.replaceChildren();
    },
  };
  return stageApi;
}
