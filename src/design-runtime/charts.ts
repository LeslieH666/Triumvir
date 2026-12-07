/**
 * 轻量 SVG 图表（不依赖图表库）：折线、面积、柱状、K 线、环形、迷你走势。
 * 绘图区用拉伸的 viewBox + non-scaling-stroke，坐标轴文字用 HTML，缩放时文字不变形。
 * 每个数据点都有透明的悬停热区和 <title> 提示。
 */
import type { Candle, LabeledValue, SeriesData } from './mock';

const NS = 'http://www.w3.org/2000/svg';
const W = 600;

export const SERIES_COLORS = ['var(--ds-color-primary)', 'var(--ds-color-accent)', 'var(--ds-color-text-muted)', 'var(--ds-color-warning)'];

type Attrs = Record<string, string | number>;

export function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs = {}, kids: (Node | null)[] = []): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  kids.forEach((c) => c && el.appendChild(c));
  return el;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, kids: (Node | string | null | undefined)[] = []): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const c of kids) {
    if (c == null) continue;
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

const title = (text: string): SVGTitleElement => {
  const t = s('title');
  t.textContent = text;
  return t;
};

export function fmt(n: number, decimals?: number): string {
  const a = Math.abs(n);
  if (a >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (a >= 1e5) return `${(n / 1e4).toFixed(1)}万`;
  return n.toLocaleString('en-US', { minimumFractionDigits: decimals ?? 0, maximumFractionDigits: decimals ?? 2 });
}

/** 坐标轴刻度的小数位：按数据跨度统一，避免 98.27 / 104 / 109 这样参差 */
const axisDecimals = (lo: number, hi: number): number => (hi - lo >= 20 ? 0 : hi - lo >= 2 ? 1 : 2);

function extent(vals: number[], zero = false): [number, number] {
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (zero) lo = Math.min(0, lo);
  if (lo === hi) (lo -= 1), (hi += 1);
  const pad = (hi - lo) * 0.08;
  return [zero && lo >= 0 ? lo : lo - pad, hi + pad];
}

/** 图表外框：左侧 Y 轴刻度（HTML）+ 绘图区 + 底部 X 轴标签 */
function frame(plot: SVGSVGElement, lo: number, hi: number, xLabels: string[], height: number): HTMLElement {
  const ticks = [hi, lo + ((hi - lo) * 2) / 3, lo + (hi - lo) / 3, lo];
  const d = axisDecimals(lo, hi);
  const y = h('div', 'ds-axis-y', ticks.map((t) => h('span', undefined, [Math.abs(t) >= 1e5 ? fmt(t) : t.toFixed(d)])));
  const shown = xLabels.length > 6 ? [0, Math.floor(xLabels.length / 3), Math.floor((xLabels.length * 2) / 3), xLabels.length - 1] : xLabels.map((_, i) => i);
  const x = h('div', 'ds-axis-x', shown.map((i) => h('span', undefined, [xLabels[i] ?? ''])));
  const area = h('div', 'ds-plot', [plot]);
  area.style.height = `${height}px`;
  return h('div', 'ds-chart', [y, h('div', 'ds-chart-main', [area, xLabels.length ? x : null])]);
}

function grid(H: number): SVGGElement {
  return s('g', { class: 'ds-grid' }, [0, 1, 2, 3].map((i) => s('line', { x1: 0, x2: W, y1: (H * i) / 3, y2: (H * i) / 3 })));
}

export function legend(names: string[]): HTMLElement | null {
  if (names.filter(Boolean).length < 2) return null;
  return h(
    'div',
    'ds-legend',
    names.map((n, i) => {
      const dot = h('i');
      dot.style.background = SERIES_COLORS[i % SERIES_COLORS.length];
      return h('span', undefined, [dot, n]);
    }),
  );
}

export function lineChart(data: SeriesData, opts: { area?: boolean; height?: number } = {}): HTMLElement {
  const H = 200;
  const height = opts.height ?? 200;
  const series = data.series.slice(0, 4);
  const n = Math.max(...series.map((x) => x.values.length));
  const [lo, hi] = extent(series.flatMap((x) => x.values));
  const px = (i: number): number => (n <= 1 ? 0 : (i / (n - 1)) * W);
  const py = (v: number): number => H - ((v - lo) / (hi - lo)) * H;
  const plot = s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'ds-svg' }, [grid(H)]);
  series.forEach((sr, si) => {
    const color = SERIES_COLORS[si];
    const pts = sr.values.map((v, i) => `${px(i).toFixed(1)},${py(v).toFixed(1)}`);
    if (opts.area && si === 0) {
      plot.appendChild(s('path', { d: `M0,${H} L${pts.join(' L')} L${px(sr.values.length - 1).toFixed(1)},${H} Z`, fill: color, class: 'ds-area' }));
    }
    plot.appendChild(s('path', { d: `M${pts.join(' L')}`, stroke: color, class: 'ds-line' }));
  });
  // 悬停热区：每个 X 一列，提示所有序列的值
  const colW = W / Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const text = [data.labels[i], ...series.map((sr) => `${sr.name ? `${sr.name} ` : ''}${sr.values[i] ?? '—'}`)].filter(Boolean).join('\n');
    plot.appendChild(s('rect', { x: Math.max(0, px(i) - colW / 2), y: 0, width: colW, height: H, class: 'ds-hit' }, [title(text)]));
  }
  return frame(plot, lo, hi, data.labels, height);
}

export function barChart(items: LabeledValue[], opts: { height?: number } = {}): HTMLElement {
  const H = 200;
  const vals = items.map((x) => x.value);
  const [lo, hi] = extent(vals, true);
  const py = (v: number): number => H - ((v - lo) / (hi - lo)) * H;
  const slot = W / Math.max(1, items.length);
  const bw = Math.max(2, Math.min(48, slot * 0.6));
  const plot = s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'ds-svg' }, [grid(H)]);
  items.forEach((it, i) => {
    const y0 = py(Math.max(0, it.value));
    const y1 = py(Math.min(0, it.value));
    const x = i * slot + (slot - bw) / 2;
    plot.appendChild(
      s('rect', {
        x: x.toFixed(1),
        y: y0.toFixed(1),
        width: bw.toFixed(1),
        height: Math.max(1, y1 - y0).toFixed(1),
        class: `ds-bar ${it.value < 0 ? 'is-neg' : ''}`,
      }, [title(`${it.label}：${it.value}`)]),
    );
  });
  return frame(plot, lo, hi, items.map((x) => x.label), opts.height ?? 200);
}

export function candleChart(data: Candle[], opts: { height?: number } = {}): HTMLElement {
  const H = 200;
  const [lo, hi] = extent(data.flatMap((d) => [d.h, d.l]));
  const py = (v: number): number => H - ((v - lo) / (hi - lo)) * H;
  const slot = W / Math.max(1, data.length);
  const bw = Math.max(1.5, slot * 0.62);
  const plot = s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'ds-svg' }, [grid(H)]);
  data.forEach((d, i) => {
    const cx = i * slot + slot / 2;
    const up = d.c >= d.o;
    const top = py(Math.max(d.o, d.c));
    const bottom = py(Math.min(d.o, d.c));
    plot.appendChild(
      s('g', { class: `ds-candle ${up ? 'is-up' : 'is-down'}` }, [
        s('line', { x1: cx.toFixed(1), x2: cx.toFixed(1), y1: py(d.h).toFixed(1), y2: py(d.l).toFixed(1) }),
        s('rect', { x: (cx - bw / 2).toFixed(1), y: top.toFixed(1), width: bw.toFixed(1), height: Math.max(1, bottom - top).toFixed(1) }),
        s('rect', { x: (cx - slot / 2).toFixed(1), y: 0, width: slot.toFixed(1), height: H, class: 'ds-hit' }, [
          title(`${d.t}\n开 ${d.o}  高 ${d.h}\n低 ${d.l}  收 ${d.c}`),
        ]),
      ]),
    );
  });
  return frame(plot, lo, hi, data.map((d) => d.t), opts.height ?? 220);
}

export function donut(items: LabeledValue[]): HTMLElement {
  const total = items.reduce((a, b) => a + Math.max(0, b.value), 0) || 1;
  const R = 50;
  const r = 34;
  const svg = s('svg', { viewBox: '0 0 120 120', class: 'ds-donut-svg' });
  let a0 = -Math.PI / 2;
  const colors = [...SERIES_COLORS, 'var(--ds-color-positive)', 'var(--ds-color-negative)'];
  items.forEach((it, i) => {
    const frac = Math.max(0, it.value) / total;
    // 段间留 0.02 弧度的缝
    const a1 = a0 + frac * Math.PI * 2;
    const gap = items.length > 1 ? 0.02 : 0;
    const s0 = a0 + gap;
    const s1 = Math.max(s0, a1 - gap);
    const large = s1 - s0 > Math.PI ? 1 : 0;
    const p = (rad: number, rr: number): string => `${(60 + rr * Math.cos(rad)).toFixed(2)},${(60 + rr * Math.sin(rad)).toFixed(2)}`;
    const d = frac >= 0.999
      ? `M${p(-Math.PI / 2, R)} A${R},${R} 0 1 1 ${p(Math.PI * 1.5 - 0.001, R)} L${p(Math.PI * 1.5 - 0.001, r)} A${r},${r} 0 1 0 ${p(-Math.PI / 2, r)} Z`
      : `M${p(s0, R)} A${R},${R} 0 ${large} 1 ${p(s1, R)} L${p(s1, r)} A${r},${r} 0 ${large} 0 ${p(s0, r)} Z`;
    svg.appendChild(s('path', { d, fill: colors[i % colors.length], class: 'ds-seg' }, [title(`${it.label}：${it.value}（${Math.round(frac * 100)}%）`)]));
    a0 = a1;
  });
  const legendEl = h(
    'ul',
    'ds-donut-legend',
    items.map((it, i) => {
      const dot = h('i');
      dot.style.background = colors[i % colors.length];
      return h('li', undefined, [dot, h('span', undefined, [it.label]), h('b', 'ds-num', [`${Math.round((Math.max(0, it.value) / total) * 100)}%`])]);
    }),
  );
  return h('div', 'ds-donut', [svg, legendEl]);
}

/** 迷你走势：KPI、自选列表里用；style 取自 components.chart */
export function sparkline(values: number[], style: 'line' | 'area' | 'bar', tone: 'up' | 'down' | 'neutral' = 'neutral'): SVGSVGElement {
  const SW = 80;
  const SH = 24;
  const svg = s('svg', { viewBox: `0 0 ${SW} ${SH}`, preserveAspectRatio: 'none', class: `ds-spark is-${tone}` });
  if (values.length < 2) return svg;
  const [lo, hi] = extent(values);
  const px = (i: number): number => (i / (values.length - 1)) * SW;
  const py = (v: number): number => SH - ((v - lo) / (hi - lo)) * SH;
  if (style === 'bar') {
    const bw = SW / values.length;
    values.forEach((v, i) => svg.appendChild(s('rect', { x: (i * bw + bw * 0.15).toFixed(1), y: py(v).toFixed(1), width: (bw * 0.7).toFixed(1), height: (SH - py(v)).toFixed(1) })));
    return svg;
  }
  const pts = values.map((v, i) => `${px(i).toFixed(1)},${py(v).toFixed(1)}`);
  if (style === 'area') svg.appendChild(s('path', { d: `M0,${SH} L${pts.join(' L')} L${SW},${SH} Z`, class: 'ds-spark-area' }));
  svg.appendChild(s('path', { d: `M${pts.join(' L')}`, class: 'ds-spark-line' }));
  return svg;
}
