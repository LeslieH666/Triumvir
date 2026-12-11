/**
 * renderSpec：把 DesignSpec 确定性地渲染成 DOM。
 * tokens → CSS 变量（挂在 .ds-root 上），组件风格 → data-* 属性，区块 → 骨架组件（带 data-spec-path）。
 */
import type { DesignSpec, MockData, Page } from '@shared/design/types';
import { renderBlock, type RenderCtx } from './blocks';
import { h } from './charts';
import { BASE_CSS } from './styles';
import { tokensToVars } from './tokens';

export interface RenderOptions {
  mockData?: MockData;
  pageId?: string;
  /** 带批注的区块路径：显示小圆点 */
  highlights?: string[];
  /** 悬停显示可点选的轮廓 */
  pickable?: boolean;
  /** 只渲染区块，不画导航外壳 */
  bare?: boolean;
}

export interface RenderResult {
  page?: Page;
  pageIndex: number;
}

const BASE_STYLE_ID = 'ds-base-style';

export function ensureBaseStyle(doc: Document = document): void {
  if (doc.getElementById(BASE_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = BASE_STYLE_ID;
  style.textContent = BASE_CSS;
  doc.head.appendChild(style);
}

const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);

export function resolvePage(spec: DesignSpec, pageId?: string): { page?: Page; index: number } {
  const pages = Array.isArray(spec?.pages) ? spec.pages : [];
  const i = pageId ? pages.findIndex((p) => p?.id === pageId) : -1;
  const index = i >= 0 ? i : 0;
  return { page: pages[index], index };
}

export function setupDesignRoot(root: HTMLElement, spec: Pick<DesignSpec, 'tokens' | 'components'>): void {
  ensureBaseStyle(root.ownerDocument);
  root.replaceChildren();
  root.className = 'ds-root';
  root.removeAttribute('style');
  for (const [k, v] of Object.entries(tokensToVars(spec?.tokens))) root.style.setProperty(k, v);
  const c = spec?.components ?? ({} as DesignSpec['components']);
  root.dataset.mode = spec?.tokens?.mode === 'light' ? 'light' : 'dark';
  root.dataset.button = pick(c.button, ['solid', 'outline', 'ghost', 'pill'] as const, 'solid');
  root.dataset.card = pick(c.card, ['flat', 'bordered', 'elevated'] as const, 'bordered');
  root.dataset.table = pick(c.table, ['striped', 'lined', 'minimal'] as const, 'lined');
  root.dataset.input = pick(c.input, ['outlined', 'filled', 'underline'] as const, 'outlined');
  root.dataset.density = pick(spec?.tokens?.density, ['compact', 'regular', 'comfortable'] as const, 'regular');
  root.removeAttribute('data-pickable');
  root.removeAttribute('data-render-mode');
}

export function renderSpec(root: HTMLElement, spec: DesignSpec, opts: RenderOptions = {}): RenderResult {
  setupDesignRoot(root, spec);
  const c = spec?.components ?? ({} as DesignSpec['components']);
  if (opts.pickable) root.setAttribute('data-pickable', '');
  else root.removeAttribute('data-pickable');

  const { page, index } = resolvePage(spec, opts.pageId);
  if (!page) {
    root.appendChild(h('div', 'ds-placeholder', ['规格里还没有页面']));
    return { pageIndex: -1 };
  }
  const layout = pick(page.layout, ['sidebar', 'topbar', 'split'] as const, 'sidebar');
  const nav = pick(c.nav, ['sidebar', 'topbar', 'rail'] as const, 'sidebar');
  const shell = layout === 'topbar' ? 'topbar' : layout === 'sidebar' ? (nav === 'rail' ? 'rail' : 'sidebar') : nav;

  const ctx: RenderCtx = { spec, mock: opts.mockData, highlights: new Set(opts.highlights ?? []) };
  const appName = typeof opts.mockData?.appName === 'string' ? opts.mockData.appName : spec.name;
  const navEl = h('nav', 'ds-nav', [
    h('div', 'ds-brand', [h('span', 'ds-logo'), h('span', 'ds-brand-text', [appName ?? ''])]),
    ...spec.pages.map((p) => {
      const item = h('div', `ds-nav-item ${p === page ? 'is-on' : ''}`, [h('span', 'ds-nav-icon'), h('span', 'ds-nav-text', [p.name])]);
      item.setAttribute('data-nav-page', p.id);
      item.title = p.name;
      return item;
    }),
  ]);

  const blocks = Array.isArray(page.blocks) ? page.blocks : [];
  const rendered = blocks.map((b, j) => ({ b, el: renderBlock(b, ctx, `/pages/${index}/blocks/${j}`) }));
  let content: HTMLElement;
  if (layout === 'split') {
    // 分栏：span ≤ 4 的区块进右侧窄栏，其余在主栏
    const aside = rendered.filter((r) => typeof r.b?.span === 'number' && r.b.span <= 4);
    const main = rendered.filter((r) => !aside.includes(r));
    content = h('div', 'ds-content', [h('div', 'ds-split-col', main.map((r) => r.el)), h('div', 'ds-split-col', aside.map((r) => r.el))]);
  } else {
    content = h('div', 'ds-content', rendered.map((r) => r.el));
  }
  const app = h('div', 'ds-app', opts.bare ? [h('main', 'ds-main', [content])] : [navEl, h('main', 'ds-main', [content])]);
  app.dataset.shell = opts.bare ? 'bare' : shell;
  app.dataset.layout = layout;
  root.appendChild(app);
  return { page, pageIndex: index };
}
