/**
 * 图片构图的合成规则：ImageComposition → 一份自包含的 SVG 字符串。
 * 预览、PNG 导出（在同一运行时里把这份 SVG 画到 canvas）和 SVG 导出都用它，三者像素一致。
 *
 * 约定（与契约一致）：
 * - 坐标原点在构图左上，单位像素；图层按数组顺序从底到顶绘制，整体裁切到画布
 * - 图层尺寸就是显示尺寸：位图按图层矩形拉伸（preserveAspectRatio="none"）
 * - opacity 0–1；blendMode 用 mix-blend-mode，根组 isolation:isolate，混合只发生在画布内
 * - ai 图层显示 resultAssetId 对应的资产，缺结果时画占位；image 图层引用 assetId
 * - svg 图层净化后以 data:image/svg+xml 图片模式嵌入（不执行脚本、不加载外部资源），仍是矢量
 * - text 图层：按图层宽度断行（拉丁文按词、中日韩按字），行高 1.3 倍字号，超出图层的部分被裁掉；
 *   断行结果写死在 <tspan> 里，导出的 SVG 在别处打开时排版不变
 */
import type { ImageBlendMode, ImageComposition, ImageLayer } from '@shared/design/types';
import { sanitizeSvg } from './sanitizeSvg';

/** 资产 ID → 可嵌入的 data URL（主窗口按契约传入） */
export type AssetUrls = Record<string, string>;

/** 测量一段文字的宽度（px）；运行时用 canvas，测试里用确定性的近似值 */
export type MeasureText = (text: string, font: string) => number;

export const BLEND_MODES: readonly ImageBlendMode[] = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten'];
export const LINE_HEIGHT = 1.3;
export const MAX_SIDE = 8192;

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,]/i;
const HEX = /^#[0-9a-f]{6}$/i;

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const n = (v: number): string => String(Math.round(v * 100) / 100);
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** 只接受 data:image 资产（预览 CSP 也只放行 data: / blob:） */
export const isSafeAssetUrl = (u: unknown): u is string => typeof u === 'string' && DATA_IMAGE.test(u);

/** CSS font-family：去掉可打破属性或声明的字符 */
export function safeFontFamily(f: unknown): string {
  const v = typeof f === 'string' ? f.replace(/[;{}<>\\()&]/g, '').trim() : '';
  return v || 'system-ui, sans-serif';
}

const CJK_RANGE = '⺀-鿿가-힯＀-￯　-〿';
const CJK = new RegExp(`[${CJK_RANGE}]`);

/** 近似测量：中日韩及全角字符 1em，其余 0.56em（测试与无 canvas 环境使用） */
export const approxMeasure: MeasureText = (text, font) => {
  const size = Number(font.match(/(\d+(?:\.\d+)?)px/)?.[1] ?? 16);
  let w = 0;
  for (const ch of text) w += CJK.test(ch) ? size : size * 0.56;
  return w;
};

/** 断行：显式换行保留；拉丁文按词断（词本身超宽时按字断），中日韩按字断 */
export function wrapText(text: string, maxWidth: number, font: string, measure: MeasureText): string[] {
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    // 记号：连续的非空白非中日韩字符算一个词；空白和中日韩字符各自成一个记号
    const tokens = para.match(new RegExp(`\\s+|[^\\s${CJK_RANGE}]+|.`, 'gu')) ?? [];
    let line = '';
    const push = (): void => {
      out.push(line.replace(/\s+$/, ''));
      line = '';
    };
    // 单个记号就超宽（长单词）：按字拆
    const breakLong = (word: string): void => {
      for (const ch of word) {
        if (line && measure(line + ch, font) > maxWidth) push();
        line += ch;
      }
    };
    for (const tok of tokens) {
      if (/^\s+$/.test(tok)) {
        if (line) line += tok; // 行首空白丢弃
        continue;
      }
      if (measure(line + tok, font) <= maxWidth) {
        line += tok;
        continue;
      }
      if (line) push();
      if (measure(tok, font) <= maxWidth) line = tok;
      else breakLong(tok);
    }
    push();
  }
  return out;
}

export function fontString(fontSize: number, fontWeight: number | undefined, family: string): string {
  return `${fontWeight ?? 400} ${n(fontSize)}px ${family}`;
}

/** 构图的规范化：宽高取整并限制范围，丢弃形状不对的图层；不修改入参 */
export function normalizeComposition(c: ImageComposition): ImageComposition {
  const width = clamp(Math.round(finite(c?.width, 1024)), 1, MAX_SIDE);
  const height = clamp(Math.round(finite(c?.height, 1024)), 1, MAX_SIDE);
  const layers = (Array.isArray(c?.layers) ? c.layers : []).filter(
    (l): l is ImageLayer => !!l && typeof l === 'object' && typeof l.id === 'string' && ['ai', 'svg', 'text', 'image'].includes(l.kind),
  );
  return { width, height, ...(typeof c?.background === 'string' && HEX.test(c.background) ? { background: c.background } : {}), layers };
}

/** 图层矩形（与画布求交前）；宽高至少 1 */
export function layerRect(l: ImageLayer): { x: number; y: number; width: number; height: number } {
  return {
    x: finite(l.x, 0),
    y: finite(l.y, 0),
    width: Math.max(1, finite(l.width, 1)),
    height: Math.max(1, finite(l.height, 1)),
  };
}

function placeholder(id: string, x: number, y: number, w: number, h: number, label: string): string {
  const size = clamp(Math.min(w, h) / 10, 10, 28);
  return (
    `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" fill="#8a8f98" fill-opacity="0.18" ` +
    `stroke="#8a8f98" stroke-opacity="0.6" stroke-dasharray="8 6" stroke-width="2"/>` +
    `<text x="${n(x + w / 2)}" y="${n(y + h / 2)}" fill="#8a8f98" font-family="system-ui, sans-serif" font-size="${n(size)}" ` +
    `text-anchor="middle" dominant-baseline="middle" data-placeholder="${esc(id)}">${esc(label)}</text>`
  );
}

function imageEl(href: string, x: number, y: number, w: number, h: number): string {
  return `<image href="${esc(href)}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" preserveAspectRatio="none"/>`;
}

function layerBody(l: ImageLayer, i: number, assets: AssetUrls, measure: MeasureText, defs: string[]): string {
  const { x, y, width: w, height: h } = layerRect(l);
  switch (l.kind) {
    case 'image': {
      const url = assets[l.assetId];
      return isSafeAssetUrl(url) ? imageEl(url, x, y, w, h) : placeholder(l.id, x, y, w, h, '素材缺失');
    }
    case 'ai': {
      const url = l.resultAssetId ? assets[l.resultAssetId] : undefined;
      if (isSafeAssetUrl(url)) return imageEl(url, x, y, w, h);
      return placeholder(l.id, x, y, w, h, l.resultAssetId ? '图片加载中' : 'AI 图层待生成');
    }
    case 'svg': {
      const clean = sanitizeSvg(l.svg);
      if (!clean) return placeholder(l.id, x, y, w, h, 'SVG 无效');
      return imageEl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}`, x, y, w, h);
    }
    case 'text': {
      const size = clamp(finite(l.fontSize, 16), 1, 1000);
      const weight = typeof l.fontWeight === 'number' && Number.isFinite(l.fontWeight) ? clamp(Math.round(l.fontWeight), 1, 1000) : undefined;
      const family = safeFontFamily(l.fontFamily);
      const color = typeof l.color === 'string' && HEX.test(l.color) ? l.color : '#000000';
      const align = l.align === 'center' || l.align === 'right' ? l.align : 'left';
      const lh = size * LINE_HEIGHT;
      const lines = wrapText(typeof l.text === 'string' ? l.text : '', w, fontString(size, weight, family), measure);
      const tx = align === 'center' ? x + w / 2 : align === 'right' ? x + w : x;
      const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
      const clip = `dz-clip-${i}`;
      defs.push(`<clipPath id="${clip}"><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"/></clipPath>`);
      // 基线：半行距 + 0.8em 上升高度
      const first = y + (lh - size) / 2 + size * 0.8;
      const spans = lines
        .map((t, j) => `<tspan x="${n(tx)}" y="${n(first + j * lh)}">${esc(t)}</tspan>`)
        .join('');
      return (
        `<text clip-path="url(#${clip})" xml:space="preserve" font-family="${esc(family)}" font-size="${n(size)}"` +
        `${weight ? ` font-weight="${weight}"` : ''} fill="${color}" text-anchor="${anchor}">${spans}</text>`
      );
    }
  }
}

/** 合成为自包含的 SVG 字符串 */
export function compositionToSvg(input: ImageComposition, assets: AssetUrls, measure: MeasureText = approxMeasure): string {
  const c = normalizeComposition(input);
  const defs: string[] = [`<clipPath id="dz-canvas"><rect width="${c.width}" height="${c.height}"/></clipPath>`];
  const body = c.layers
    .map((l, i) => {
      const opacity = clamp(finite(l.opacity, 1), 0, 1);
      const blend = BLEND_MODES.includes(l.blendMode) ? l.blendMode : 'normal';
      const inner = layerBody(l, i, assets ?? {}, measure, defs);
      const attrs = `${opacity < 1 ? ` opacity="${n(opacity)}"` : ''}${blend !== 'normal' ? ` style="mix-blend-mode:${blend}"` : ''}`;
      return `<g data-layer-id="${esc(l.id)}" data-kind="${l.kind}"${attrs}>${inner}</g>`;
    })
    .join('');
  const bg = c.background ? `<rect width="${c.width}" height="${c.height}" fill="${c.background}"/>` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${c.width}" height="${c.height}" viewBox="0 0 ${c.width} ${c.height}">` +
    `<defs>${defs.join('')}</defs>` +
    `<g clip-path="url(#dz-canvas)" style="isolation:isolate">${bg}${body}</g></svg>`
  );
}

/** 坐标命中的最上层图层（只看与画布相交的矩形，opacity 为 0 的图层也可选中） */
export function hitLayer(input: ImageComposition, px: number, py: number): ImageLayer | null {
  const c = normalizeComposition(input);
  if (px < 0 || py < 0 || px > c.width || py > c.height) return null;
  for (let i = c.layers.length - 1; i >= 0; i--) {
    const r = layerRect(c.layers[i]);
    if (px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height) return c.layers[i];
  }
  return null;
}

/**
 * 局部重绘区域：两点框出的矩形，限定在目标图层与画布的交集内，取整数像素（向外取整后再裁切）。
 * 面积过小（任一边 < 4px）返回 null。
 */
export function regionRect(
  input: ImageComposition,
  layer: ImageLayer,
  a: { x: number; y: number },
  b: { x: number; y: number },
): { x: number; y: number; width: number; height: number } | null {
  const c = normalizeComposition(input);
  const r = layerRect(layer);
  const left = Math.max(0, Math.ceil(r.x));
  const top = Math.max(0, Math.ceil(r.y));
  const right = Math.min(c.width, Math.floor(r.x + r.width));
  const bottom = Math.min(c.height, Math.floor(r.y + r.height));
  const x0 = clamp(Math.floor(Math.min(a.x, b.x)), left, right);
  const y0 = clamp(Math.floor(Math.min(a.y, b.y)), top, bottom);
  const x1 = clamp(Math.ceil(Math.max(a.x, b.x)), left, right);
  const y1 = clamp(Math.ceil(Math.max(a.y, b.y)), top, bottom);
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
