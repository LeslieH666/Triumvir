import type { SlideLayout, SlidePage, SlidesRenderInput } from '@shared/design/types';
import { renderBlock, type RenderCtx } from './blocks';
import { h } from './charts';
import { isSafeAssetUrl } from './image/compose';
import { setupDesignRoot } from './render';

const SLIDE_CSS = `
.ds-slides { min-height:0; }
.ds-slide { width:var(--slide-width); height:720px; overflow:hidden; background:var(--ds-color-bg);
  display:flex; flex-direction:column; padding:calc(var(--ds-pad)*3); overflow-wrap:anywhere; }
.ds-slide-inner { display:flex; flex:none; flex-direction:column; gap:calc(var(--ds-gap)*2); }
.ds-slide h1 { font-size:calc(var(--ds-fs-h1)*1.65); line-height:1.12; font-weight:var(--ds-w-bold); }
.ds-slide .ds-slide-content { display:grid; gap:var(--ds-gap); align-items:start; min-height:0; }
.ds-slide[data-layout=title], .ds-slide[data-layout=closing] { justify-content:center; }
.ds-slide[data-layout=title] h1, .ds-slide[data-layout=closing] h1 { font-size:calc(var(--ds-fs-h1)*2.5); }
.ds-slide[data-layout=title] h1 { border-inline-start:8px solid var(--ds-color-accent); padding-inline-start:var(--ds-pad); }
.ds-slide[data-layout=closing] { background:var(--ds-color-primary);color:var(--ds-color-primary-text);text-align:center; }
.ds-slide[data-layout=closing] .ds-surface { color:var(--ds-color-text); }
.ds-slide[data-layout=bullets] .ds-slide-content { font-size:calc(var(--ds-fs)*1.35); }
.ds-slide[data-layout=chart] .ds-slide-content { grid-template-columns:repeat(12,minmax(0,1fr)); }
.ds-slide[data-layout=chart] .ds-slide-content > .ds-block { grid-column:span var(--span,12); }
.ds-slide[data-layout=comparison] .ds-slide-content, .ds-slide-split { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ds-gap); }
.ds-slide-media { display:grid;place-items:center;min-width:0;min-height:0;background:var(--ds-color-surface);border-radius:var(--ds-radius-lg);overflow:hidden; }
.ds-slide-media img { width:100%;height:100%;max-height:505px;object-fit:contain; }
.ds-slides[data-render-mode=document] { display:grid; width:max-content; margin:auto; gap:24px; padding:24px; }
.ds-slides[data-render-mode=document] .ds-slide { zoom:min(1,max(0.1,calc((100vw - 48px) / var(--slide-width)))); }
@media print {
  html:has(.ds-slides), body:has(.ds-slides) { height:auto; background:none; }
  .ds-slides[data-render-mode] { display:block;width:auto;margin:0;padding:0;print-color-adjust:exact;-webkit-print-color-adjust:exact; }
  .ds-slide + .ds-slide { break-before:page; }
  .ds-slides[data-render-mode] .ds-slide { break-inside:avoid;zoom:1; }
}
`;

const LAYOUTS = new Set<SlideLayout>(['title', 'bullets', 'image-text', 'chart', 'comparison', 'closing']);

function renderSlide(page: SlidePage, index: number, ctx: RenderCtx, assets: SlidesRenderInput['assets']): HTMLElement {
  const layout = LAYOUTS.has(page.layout) ? page.layout : 'bullets';
  const blocks = page.blocks.map((block, i) => renderBlock(block, ctx, `/slides/${index}/blocks/${i}`));
  const content = h('div', 'ds-slide-content', blocks);
  let body = content;
  if (layout === 'image-text') {
    const url = page.imageAssetId ? assets[page.imageAssetId] : undefined;
    const image = h('img');
    image.alt = '';
    if (isSafeAssetUrl(url)) image.src = url;
    body = h('div', 'ds-slide-split', [
      content,
      h('div', 'ds-slide-media', [image.hasAttribute('src') ? image : h('div', 'ds-muted', ['暂无图片'])]),
    ]);
  }
  const slide = h('article', 'ds-slide', [h('div', 'ds-slide-inner', [h('h1', '', [page.title]), body])]);
  slide.dataset.layout = layout;
  slide.dataset.slideId = page.id;
  return slide;
}

export function renderSlides(root: HTMLElement, input: SlidesRenderInput): Promise<void> {
  const { spec, mode, assets } = input;
  setupDesignRoot(root, spec);
  root.classList.add('ds-slides');
  root.dataset.renderMode = mode;
  const width = spec.aspectRatio === '4:3' ? 960 : 1280;
  root.style.setProperty('--slide-width', `${width}px`);
  const style = h('style');
  style.textContent = SLIDE_CSS + (mode === 'preview' ? '' : `@page {size:${width}px 720px;margin:0}`);
  root.appendChild(style);
  const ctx: RenderCtx = { spec, mock: spec.data, highlights: new Set() };
  spec.slides.forEach((page, index) => {
    if (mode !== 'preview' || page.id === input.slideId) root.appendChild(renderSlide(page, index, ctx, assets));
  });
  const doc = root.ownerDocument;
  root.getBoundingClientRect();
  const images = Array.from(root.querySelectorAll('img'), (image) => image.decode?.().catch(() => undefined));
  return Promise.all([doc.fonts?.ready, ...images]).then(() => {
    for (const slide of root.querySelectorAll<HTMLElement>('.ds-slide')) {
      const inner = slide.querySelector<HTMLElement>('.ds-slide-inner');
      if (!inner || !slide.clientHeight) continue;
      const style = doc.defaultView?.getComputedStyle(slide);
      const available = slide.clientHeight - (parseFloat(style?.paddingTop ?? '') || 0) - (parseFloat(style?.paddingBottom ?? '') || 0);
      const height = inner.offsetHeight;
      if (available > 0 && height > available) inner.style.zoom = String(available / height);
    }
    root.getBoundingClientRect();
  });
}
