/**
 * 骨架组件：每种 BlockType 一个渲染函数，输出纯 DOM。
 * 外层统一由 renderBlock 包一层 <section data-spec-path>，便于点选与批注定位。
 */
import type { Block, BlockType, DesignSpec, MockData } from '@shared/design/types';
import { barChart, candleChart, donut, fmt, h, legend, lineChart, sparkline } from './charts';
import * as data from './mock';
import { customScopeId, sanitizeHtml, scopeCss } from './sanitize';

export interface RenderCtx {
  spec: Pick<DesignSpec, 'components' | 'tokens' | 'custom'>;
  mock?: MockData;
  highlights: Set<string>;
}

type Renderer = (block: Block, ctx: RenderCtx, path: string) => (Node | null)[];

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : fallback);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const height = (b: Block): number | undefined => {
  const v = b.props?.height;
  return typeof v === 'number' && v >= 80 && v <= 600 ? v : undefined;
};
const chartStyle = (ctx: RenderCtx): 'line' | 'area' | 'bar' => {
  const c = ctx.spec.components?.chart;
  return c === 'area' || c === 'bar' ? c : 'line';
};

function delta(v: number | undefined): HTMLElement | null {
  if (v == null) return null;
  const up = v >= 0;
  return h('span', `ds-delta ${up ? 'is-up' : 'is-down'}`, [`${up ? '▲' : '▼'} ${Math.abs(v).toFixed(2)}%`]);
}

function button(label: string, variant: 'primary' | 'secondary' = 'primary'): HTMLButtonElement {
  const b = h('button', `ds-btn ds-btn-${variant}`, [label]);
  b.type = 'button';
  b.tabIndex = -1;
  return b;
}

function input(label: string, value: string, suffix?: string): HTMLElement {
  const i = h('input', 'ds-input');
  i.value = value;
  i.readOnly = true;
  i.tabIndex = -1;
  return h('label', 'ds-field', [h('span', 'ds-field-label', [label]), h('span', 'ds-input-wrap', [i, suffix ? h('span', 'ds-input-suffix', [suffix]) : null])]);
}

const isNumericText = (v: string | number): boolean => typeof v === 'number' || /^[+\-−]?[¥$€]?\s?[\d,.]+%?$/.test(v.trim());
const signOf = (v: string | number): 'up' | 'down' | null => {
  if (typeof v === 'number') return null;
  const t = v.trim();
  if (/^\+/.test(t)) return 'up';
  if (/^[-−]/.test(t)) return 'down';
  return null;
};

const R: Record<Exclude<BlockType, 'stack' | 'grid'>, Renderer> = {
  header: (b) => {
    const actions = strs(b.props?.actions);
    return [
      h('div', 'ds-header-text', [
        h('h1', 'ds-h1', [b.title ?? '概览']),
        b.props?.subtitle != null ? h('p', 'ds-muted', [str(b.props.subtitle)]) : null,
      ]),
      h('div', 'ds-header-actions', [
        b.props?.search ? h('span', 'ds-search', [h('span', 'ds-muted', [str(b.props.search, '搜索代码、名称')])]) : null,
        ...actions.map((a, i) => button(a, i === actions.length - 1 ? 'primary' : 'secondary')),
      ]),
    ];
  },
  'kpi-row': (b, ctx) => [
    h(
      'div',
      'ds-kpis',
      data.kpis(b, ctx.mock).map((k) =>
        h('div', 'ds-kpi ds-surface', [
          h('div', 'ds-kpi-label ds-muted', [k.label]),
          h('div', 'ds-kpi-value ds-num', [k.value]),
          h('div', 'ds-kpi-foot', [
            delta(k.delta),
            k.spark?.length ? sparkline(k.spark, chartStyle(ctx), k.delta == null ? 'neutral' : k.delta >= 0 ? 'up' : 'down') : null,
          ]),
        ]),
      ),
    ),
  ],
  'line-chart': (b, ctx) => {
    const d = data.seriesData(b, ctx.mock);
    return [legend(d.series.map((x) => x.name)), lineChart(d, { height: height(b) })];
  },
  'area-chart': (b, ctx) => {
    const d = data.seriesData(b, ctx.mock);
    return [legend(d.series.map((x) => x.name)), lineChart(d, { area: true, height: height(b) })];
  },
  'candle-chart': (b, ctx) => {
    const periods = strs(b.props?.periods);
    return [
      periods.length ? h('div', 'ds-pills', periods.map((p, i) => h('span', `ds-pill ${i === 0 ? 'is-on' : ''}`, [p]))) : null,
      candleChart(data.candles(b, ctx.mock), { height: height(b) }),
    ];
  },
  'bar-chart': (b, ctx) => [barChart(data.labeled(b, ctx.mock, ['周一', '周二', '周三', '周四', '周五']), { height: height(b) })],
  donut: (b, ctx) => [donut(data.labeled(b, ctx.mock))],
  table: (b, ctx) => {
    const t = data.table(b, ctx.mock);
    const max = typeof b.props?.rows === 'number' ? b.props.rows : 12;
    return [
      h('div', 'ds-table-wrap', [
        h('table', 'ds-table', [
          h('thead', undefined, [h('tr', undefined, t.columns.map((c, i) => h('th', i > 0 && isNumericText(t.rows[0]?.[i] ?? '') ? 'is-num' : undefined, [c])))]),
          h(
            'tbody',
            undefined,
            t.rows.slice(0, max).map((r) =>
              h(
                'tr',
                undefined,
                r.map((c, i) => {
                  const sign = signOf(c);
                  const cls = [i > 0 && isNumericText(c) ? 'is-num ds-num' : '', sign ? `ds-${sign}` : ''].filter(Boolean).join(' ');
                  return h('td', cls || undefined, [typeof c === 'number' ? fmt(c) : c]);
                }),
              ),
            ),
          ),
        ]),
      ]),
    ];
  },
  watchlist: (b, ctx) => [
    h(
      'ul',
      'ds-watch',
      data.watchlist(b, ctx.mock).map((w) =>
        h('li', 'ds-watch-row', [
          h('div', 'ds-watch-name', [h('b', undefined, [w.symbol]), w.name ? h('span', 'ds-muted', [w.name]) : null]),
          w.spark?.length ? sparkline(w.spark, 'line', w.change >= 0 ? 'up' : 'down') : h('span'),
          h('div', 'ds-watch-price', [h('span', 'ds-num', [fmt(w.price)]), delta(w.change)]),
        ]),
      ),
    ),
  ],
  'order-form': (b) => {
    const symbol = str(b.props?.symbol, '600519 贵州茅台');
    return [
      h('div', 'ds-seg', [h('span', 'ds-seg-item is-buy is-on', ['买入']), h('span', 'ds-seg-item is-sell', ['卖出'])]),
      h('div', 'ds-muted ds-order-symbol', [symbol]),
      input('委托价格', str(b.props?.price, '1,688.00'), '元'),
      input('委托数量', str(b.props?.quantity, '100'), '股'),
      h('div', 'ds-order-quick', ['1/4', '1/3', '1/2', '全部'].map((x) => h('span', 'ds-pill', [x]))),
      h('div', 'ds-order-total', [h('span', 'ds-muted', ['预估金额']), h('b', 'ds-num', [str(b.props?.total, '¥ 168,800.00')])]),
      button(str(b.props?.submit, '买入'), 'primary'),
    ];
  },
  'news-list': (b, ctx) => [
    h(
      'ul',
      'ds-news',
      data.news(b, ctx.mock).map((n) =>
        h('li', undefined, [
          h('div', 'ds-news-title', [n.tag ? h('span', 'ds-tag', [n.tag]) : null, n.title]),
          h('div', 'ds-muted ds-news-meta', [[n.source, n.time].filter(Boolean).join(' · ')]),
        ]),
      ),
    ),
  ],
  tabs: (b, ctx, path) => {
    const tabs = strs(b.props?.tabs);
    const labels = tabs.length ? tabs : (b.children ?? []).map((c, i) => c.title ?? `标签 ${i + 1}`);
    const active = typeof b.props?.active === 'number' ? b.props.active : 0;
    const kids = b.children ?? [];
    // 有子区块时：标签对应子区块，只显示当前标签；没有时只画标签条
    const shown = kids.length === labels.length ? [kids[active]].filter(Boolean) : kids;
    return [
      h('div', 'ds-tabs', labels.map((t, i) => h('span', `ds-tab ${i === active ? 'is-on' : ''}`, [t]))),
      h('div', 'ds-tabs-body', shown.map((c) => renderBlock(c, ctx, `${path}/children/${kids.indexOf(c)}`))),
    ];
  },
  'card-grid': (b, ctx) => {
    const cols = typeof b.props?.columns === 'number' ? Math.min(6, Math.max(1, b.props.columns)) : 3;
    const g = h(
      'div',
      'ds-cards',
      data.cards(b, ctx.mock).map((c) =>
        h('div', 'ds-mini-card ds-surface', [
          h('div', 'ds-mini-title', [c.title]),
          c.value ? h('div', 'ds-mini-value ds-num', [c.value]) : null,
          c.desc ? h('div', 'ds-muted', [c.desc]) : null,
        ]),
      ),
    );
    g.style.setProperty('--cols', String(cols));
    return [g];
  },
  text: (b) => {
    const variant = str(b.props?.variant, 'body');
    const tag = variant === 'h1' ? 'h1' : variant === 'h2' ? 'h2' : variant === 'h3' ? 'h3' : 'p';
    return [h(tag, `ds-text ds-text-${variant}`, [str(b.props?.text, b.title ?? '')])];
  },
  custom: (b, ctx) => {
    const def = ctx.spec.custom?.find((c) => c.id === b.customId);
    if (!def) return [h('div', 'ds-placeholder', [`缺少自定义组件 ${b.customId ?? ''}`])];
    const host = h('div', 'ds-custom');
    host.setAttribute('data-custom-id', customScopeId(def.id));
    const css = scopeCss(def.css, def.id, ctx.spec.tokens);
    if (css) {
      const style = h('style');
      style.textContent = css;
      host.appendChild(style);
    }
    host.appendChild(sanitizeHtml(def.html, ctx.spec.tokens));
    return [host];
  },
};

/** 自带标题栏的区块（标题由外层统一画） */
const TITLED = new Set<BlockType>(['line-chart', 'area-chart', 'candle-chart', 'bar-chart', 'donut', 'table', 'watchlist', 'order-form', 'news-list', 'card-grid', 'custom', 'tabs']);
/** 以卡片外观呈现的区块 */
const SURFACE = new Set<BlockType>(['line-chart', 'area-chart', 'candle-chart', 'bar-chart', 'donut', 'table', 'watchlist', 'order-form', 'news-list', 'tabs']);

export const BLOCK_TYPES: BlockType[] = ['header', 'kpi-row', 'line-chart', 'area-chart', 'candle-chart', 'bar-chart', 'donut', 'table', 'watchlist', 'order-form', 'news-list', 'tabs', 'card-grid', 'text', 'stack', 'grid', 'custom'];

export function renderBlock(block: Block, ctx: RenderCtx, path: string): HTMLElement {
  const type = block?.type;
  const el = h('section', `ds-block ds-b-${String(type).replace(/[^\w-]/g, '')}`);
  el.setAttribute('data-spec-path', path);
  if (block?.id) el.setAttribute('data-block-id', String(block.id));
  if (ctx.highlights.has(path)) el.setAttribute('data-annotated', '');
  const span = typeof block?.span === 'number' ? Math.min(12, Math.max(1, Math.round(block.span))) : 12;
  el.style.setProperty('--span', String(span));
  if (SURFACE.has(type)) el.classList.add('ds-surface');
  try {
    if (type === 'stack' || type === 'grid') {
      el.classList.add(type === 'grid' ? 'ds-grid12' : 'ds-stack');
      if (block.title) el.appendChild(h('h2', 'ds-section-title', [block.title]));
      (block.children ?? []).forEach((c, i) => el.appendChild(renderBlock(c, ctx, `${path}/children/${i}`)));
      return el;
    }
    const fn = R[type as keyof typeof R];
    if (!fn) {
      el.appendChild(h('div', 'ds-placeholder', [`未知区块类型 ${String(type)}`]));
      return el;
    }
    if (block.title && TITLED.has(type)) el.appendChild(h('div', 'ds-block-head', [h('h3', 'ds-block-title', [block.title])]));
    for (const n of fn(block, ctx, path)) if (n) el.appendChild(n);
  } catch {
    el.appendChild(h('div', 'ds-placeholder', ['该区块渲染失败']));
  }
  return el;
}
