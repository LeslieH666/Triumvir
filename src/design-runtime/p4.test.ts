import { afterEach, expect, it, vi } from 'vitest';
import type { BrandSpec, DesignSpec, SlideLayout, SlideSpec } from '@shared/design/types';
import finance from './fixtures/finance.json?raw';
import financeMock from './fixtures/finance.mock.json?raw';
import { renderBrand } from './brand';
import { startPreview } from './main';
import { renderSlides } from './slides';

const { tokens, components } = JSON.parse(finance) as DesignSpec;
const layouts: SlideLayout[] = ['title', 'bullets', 'image-text', 'chart', 'comparison', 'closing'];
const picture = 'data:image/png;base64,iVBORw0KGgo=';
const spec: SlideSpec = {
  specVersion: 1, name: 'P4 介绍', aspectRatio: '16:9', tokens, components, data: JSON.parse(financeMock),
  slides: layouts.map((layout, i) => ({
    id: layout, title: `第 ${i + 1} 页`, layout,
    blocks: layout === 'chart' ? [{ id: 'chart', type: 'bar-chart', title: '数据', dataKey: 'volume' }] : [
      { id: 'body', type: 'text', props: { text: '共享骨架组件和排版' } },
      ...(layout === 'comparison' ? [{ id: 'other', type: 'text' as const, props: { text: '另一项' } }] : []),
    ],
    ...(layout === 'image-text' ? { imageAssetId: 'asset' } : {}),
  })),
};

let stop: (() => void) | undefined;
afterEach(() => stop?.());

it('六种幻灯片版式、图片资产和 UI 组件按规格顺序渲染', async () => {
  const root = document.createElement('div');
  await renderSlides(root, { spec, mode: 'document', assets: { asset: picture } });
  const slides = [...root.querySelectorAll('article')];
  expect(slides.map((slide) => slide.dataset.layout)).toEqual(layouts);
  expect(slides.map((slide) => slide.outerHTML).join('\n')).toMatchSnapshot();
  expect(root.querySelector('img')?.getAttribute('src')).toBe(picture);
  expect(root.querySelector('[data-layout="chart"] .ds-plot svg')).not.toBeNull();
  expect(root.style.getPropertyValue('--ds-color-bg')).toBe(tokens.color.bg);
});

it('print boot 提供就绪 Promise，4:3 分页，保留整份文稿', async () => {
  const root = document.createElement('div');
  const win = { __DESIGN_BOOT__: { slides: { spec: { ...spec, aspectRatio: '4:3' }, mode: 'print', assets: {} } },
    addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Window;
  Object.assign(win, { parent: win });
  stop = startPreview(win, root);
  expect(win.__DESIGN_SLIDES__?.ready).toBeInstanceOf(Promise);
  await win.__DESIGN_SLIDES__?.ready;
  expect(root.querySelectorAll('.ds-slide')).toHaveLength(6);
  expect(root.querySelector('style')?.textContent).toContain('@page {size:960px 720px;margin:0}');
  expect(root.querySelector('style')?.textContent).toContain('break-before:page');
});

const brand: BrandSpec = {
  specVersion: 1, name: '示例品牌', fonts: tokens.font, palette: tokens.color,
  logo: { kind: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><circle cx="5" cy="5" r="4"/><script>alert(2)</script></svg>' },
  examples: ['business-card', 'social-avatar'].map((kind) => ({
    id: kind, kind: kind as 'business-card' | 'social-avatar',
    composition: { width: 100, height: 100, background: '#121212', layers: [] },
  })),
};

it('品牌展示 Logo、色板、字体和复用的图片构图', () => {
  const root = document.createElement('div');
  renderBrand(root, brand, {});
  const kit = root.querySelector('.ds-brand-kit')!;
  const svg = decodeURIComponent(kit.querySelector('img')!.src);
  expect(svg).toContain('<circle');
  expect(svg).not.toMatch(/onload|<script/);
  expect(kit.outerHTML).toMatchSnapshot();
});

it('幻灯片和品牌只接受来自父窗口的消息，iframe 模式只接收单页', () => {
  const root = document.createElement('div');
  const parent = { postMessage: vi.fn() };
  let receive: (event: MessageEvent) => void = () => {};
  const win = { parent, addEventListener: (_name: string, callback: typeof receive) => { receive = callback; },
    removeEventListener: vi.fn() } as unknown as Window;
  stop = startPreview(win, root);
  const send = (data: unknown, source: unknown): void => receive({ data, source } as MessageEvent);

  const slide = { type: 'render-slides', spec, assets: { asset: picture }, mode: 'preview', slideId: 'image-text' };
  const brandKit = { type: 'render-brand', spec: brand, assets: {} };
  send(slide, {});
  send(brandKit, {});
  send({ ...slide, mode: 'print' }, parent);
  expect(root.childElementCount).toBe(0);
  send(slide, parent);
  expect([...root.querySelectorAll('article')].map((el) => el.dataset.slideId)).toEqual(['image-text']);
  send(brandKit, parent);
  expect(root.querySelector('.ds-brand-kit')).not.toBeNull();
  expect(root.querySelector('.ds-slide')).toBeNull();
});
