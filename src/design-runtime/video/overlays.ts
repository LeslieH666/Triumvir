/**
 * 视频叠加层（字幕、文字、线 / 柱图）→ 自包含 SVG。预览（innerHTML）和合成（主进程把同一份 SVG 画到 canvas）共用，
 * 两边像素一致。规则：
 * - 坐标是镜头画布像素，数组从底到顶；只画 [startFrame, endFrame) 覆盖当前帧的叠加层；
 * - 文字内容一律转义后写进 <tspan>，不解析 HTML；颜色只接受 #rrggbb；字体固定系统字体栈；
 * - 字幕：半透明深色底 + 居中（或指定对齐）文字，文字块在矩形内垂直居中；text 从矩形顶部开始排；
 * - 图表：柱图按最大值等比、折线按最小 / 最大值归一，底部写标签。
 * 断行复用图片合成的 wrapText（拉丁文按词、中日韩按字），行高 1.3em，超出矩形部分裁掉。
 */
import type { VideoOverlay } from '@shared/design/types';
import { LINE_HEIGHT, approxMeasure, wrapText, type MeasureText } from '../image/compose';

export const OVERLAY_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const HEX = /^#[0-9a-f]{6}$/i;

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const n = (v: number): string => String(Math.round(v * 100) / 100);
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
/** 去掉控制字符（保留换行），避免把不可见字符写进 SVG */
// eslint-disable-next-line no-control-regex
const cleanText = (s: unknown): string => (typeof s === 'string' ? s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '') : '');
const color = (c: unknown, fallback: string): string => (typeof c === 'string' && HEX.test(c) ? c.toLowerCase() : fallback);

/** 当前帧可见的叠加层（保持从底到顶的顺序） */
export function visibleOverlays(overlays: VideoOverlay[] | undefined, frame: number): VideoOverlay[] {
  const f = Math.floor(finite(frame, 0));
  return (Array.isArray(overlays) ? overlays : []).filter(
    (o) => !!o && typeof o === 'object' && f >= finite(o.startFrame, 0) && f < finite(o.endFrame, 0),
  );
}

/** 可见集合的键：只有可见集合变化时 SVG 才会变（合成时据此缓存） */
export const overlayKey = (overlays: VideoOverlay[] | undefined, frame: number): string =>
  visibleOverlays(overlays, frame)
    .map((o) => o.id)
    .join('|');

function rect(o: VideoOverlay): { x: number; y: number; w: number; h: number } {
  return { x: finite(o.x, 0), y: finite(o.y, 0), w: Math.max(1, finite(o.width, 1)), h: Math.max(1, finite(o.height, 1)) };
}

function textBody(o: Extract<VideoOverlay, { kind: 'subtitle' | 'text' }>, i: number, measure: MeasureText, defs: string[]): string {
  const { x, y, w, h } = rect(o);
  const size = clamp(finite(o.fontSize, 32), 1, 400);
  const subtitle = o.kind === 'subtitle';
  const pad = subtitle ? Math.round(size * 0.4) : 0;
  const align = o.align === 'left' || o.align === 'right' ? o.align : subtitle ? 'center' : (o.align ?? 'left');
  const weight = subtitle ? 600 : 500;
  const font = `${weight} ${n(size)}px ${OVERLAY_FONT}`;
  const lh = size * LINE_HEIGHT;
  const lines = wrapText(cleanText(o.text), Math.max(1, w - pad * 2), font, measure);
  const blockH = lines.length * lh;
  const top = subtitle ? y + Math.max(0, (h - blockH) / 2) : y;
  const tx = align === 'center' ? x + w / 2 : align === 'right' ? x + w - pad : x + pad;
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  const clip = `dv-clip-${i}`;
  defs.push(`<clipPath id="${clip}"><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"/></clipPath>`);
  const first = top + (lh - size) / 2 + size * 0.8;
  const spans = lines.map((t, j) => `<tspan x="${n(tx)}" y="${n(first + j * lh)}">${esc(t)}</tspan>`).join('');
  const bg = subtitle
    ? `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="${n(Math.min(12, h / 4))}" fill="#000000" fill-opacity="0.55"/>`
    : '';
  const shadow = subtitle ? '' : ' paint-order="stroke" stroke="#000000" stroke-opacity="0.35" stroke-width="' + n(Math.max(1, size / 16)) + '"';
  return (
    `<g clip-path="url(#${clip})">${bg}<text xml:space="preserve" font-family="${esc(OVERLAY_FONT)}" font-size="${n(size)}" ` +
    `font-weight="${weight}" fill="${color(o.color, '#ffffff')}" text-anchor="${anchor}"${shadow}>${spans}</text></g>`
  );
}

function chartBody(o: Extract<VideoOverlay, { kind: 'chart' }>, i: number, defs: string[]): string {
  const { x, y, w, h } = rect(o);
  const pts = (Array.isArray(o.points) ? o.points : [])
    .filter((p) => p && typeof p === 'object')
    .slice(0, 100)
    .map((p) => ({ label: cleanText(p.label).slice(0, 24), value: finite(p.value, 0) }));
  const c = color(o.color, '#4f7cff');
  const clip = `dv-clip-${i}`;
  defs.push(`<clipPath id="${clip}"><rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"/></clipPath>`);
  if (!pts.length) return '';
  const labelSize = clamp(Math.round(h / 12), 10, 22);
  const plotH = Math.max(1, h - labelSize * 1.8);
  const slot = w / pts.length;
  const labels = pts
    .map((p, j) => `<tspan x="${n(x + slot * (j + 0.5))}" y="${n(y + h - labelSize * 0.4)}">${esc(p.label)}</tspan>`)
    .join('');
  const labelText =
    `<text font-family="${esc(OVERLAY_FONT)}" font-size="${labelSize}" fill="${c}" fill-opacity="0.85" text-anchor="middle">${labels}</text>`;
  let body = '';
  if (o.chart === 'bar') {
    const max = Math.max(...pts.map((p) => Math.abs(p.value)), 1e-9);
    const bw = slot * 0.62;
    body = pts
      .map((p, j) => {
        const bh = (Math.abs(p.value) / max) * plotH;
        return `<rect x="${n(x + slot * j + (slot - bw) / 2)}" y="${n(y + plotH - bh)}" width="${n(bw)}" height="${n(bh)}" rx="${n(Math.min(6, bw / 4))}" fill="${c}"/>`;
      })
      .join('');
  } else {
    const vals = pts.map((p) => p.value);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const span = hi - lo || 1;
    const pad = Math.max(4, plotH * 0.06);
    const coords = pts.map((p, j) => [x + slot * (j + 0.5), y + pad + (1 - (p.value - lo) / span) * (plotH - pad * 2)] as const);
    const line = coords.map(([px, py]) => `${n(px)},${n(py)}`).join(' ');
    const sw = clamp(h / 60, 2, 6);
    body =
      `<polyline points="${line}" fill="none" stroke="${c}" stroke-width="${n(sw)}" stroke-linejoin="round" stroke-linecap="round"/>` +
      coords.map(([px, py]) => `<circle cx="${n(px)}" cy="${n(py)}" r="${n(sw * 1.4)}" fill="${c}"/>`).join('');
  }
  return `<g clip-path="url(#${clip})">${body}${labelText}</g>`;
}

/** 当前帧的叠加层 SVG（透明背景，尺寸等于镜头画布） */
export function overlaySvg(
  overlays: VideoOverlay[] | undefined,
  frame: number,
  size: { width: number; height: number },
  measure: MeasureText = approxMeasure,
): string {
  const defs: string[] = [];
  const body = visibleOverlays(overlays, frame)
    .map((o, i) => {
      const inner = o.kind === 'chart' ? chartBody(o, i, defs) : o.kind === 'subtitle' || o.kind === 'text' ? textBody(o, i, measure, defs) : '';
      return `<g data-overlay-id="${esc(String(o.id))}" data-kind="${esc(String(o.kind))}">${inner}</g>`;
    })
    .join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">` +
    `<defs>${defs.join('')}</defs>${body}</svg>`
  );
}
