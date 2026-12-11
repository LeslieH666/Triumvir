import type { BrandSpec } from '@shared/design/types';
import { h } from './charts';
import { compositionToSvg, isSafeAssetUrl } from './image/compose';
import { sanitizeSvg } from './image/sanitizeSvg';
import { ensureBaseStyle } from './render';
import { cleanFontFamily, COLOR_KEYS, isHex } from './tokens';

const BRAND_CSS = `
.ds-brand-kit { width:800px;min-height:560px;background:var(--brand-bg);color:var(--brand-text);
  font-family:var(--brand-font);padding:28px 32px;display:grid;gap:12px;align-content:start;overflow-wrap:anywhere; }
.ds-brand-kit h1,.ds-brand-kit h2,.ds-brand-kit figure { margin:0; }
.ds-brand-kit h1 { font-size:28px; }
.ds-brand-kit h2 { font-size:16px;margin-block-end:6px; }
.ds-brand-kit img { width:100%;height:100%;object-fit:contain; }
.ds-brand-kit figcaption { font-size:13px; }
.ds-brand-kit .ds-brand-intro { display:grid;grid-template-columns:1fr 1fr;gap:18px; }
.ds-brand-kit .ds-brand-logo-art { height:90px;background:var(--brand-surface);display:grid;grid-template: minmax(0,1fr) / minmax(0,1fr);place-items:center;overflow:hidden; }
.ds-brand-kit .ds-brand-swatches { display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px; }
.ds-brand-kit .ds-brand-swatch { display:block;height:20px;border:1px solid var(--brand-border);border-radius:4px; }
.ds-brand-kit .ds-brand-examples { display:flex;gap:12px; }
.ds-brand-kit .ds-brand-examples figure { flex:1;min-width:0; }
.ds-brand-kit .ds-brand-example-art { height:105px;background:var(--brand-surface);overflow:hidden; }
`;

const COLORS = ['背景', '卡片', '次级底色', '描边', '文字', '次要文字', '主色', '主色文字', '强调色', '正向', '负向', '警示'];
const EXAMPLES: Record<BrandSpec['examples'][number]['kind'], string> = {
  'business-card': '名片',
  'social-avatar': '社交头像',
  'app-icon': 'App 图标',
};
const svgUrl = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

export function renderBrand(root: HTMLElement, spec: BrandSpec, assets: Record<string, string>): void {
  ensureBaseStyle(root.ownerDocument);
  root.className = '';
  root.removeAttribute('style');
  root.removeAttribute('data-render-mode');
  const kit = h('main', 'ds-brand-kit', [h('h1', '', [spec.name])]);
  for (const [key, fallback] of Object.entries({ bg: '#fff', text: '#111', surface: '#eee', border: '#aaa' })) {
    const value = spec.palette[key as keyof BrandSpec['palette']];
    kit.style.setProperty(`--brand-${key}`, isHex(value) ? value : fallback);
  }
  const family = cleanFontFamily(spec.fonts.family, 'sans-serif');
  const mono = cleanFontFamily(spec.fonts.mono, 'monospace');
  kit.style.setProperty('--brand-font', family);
  const logo = h('img');
  logo.alt = '品牌 Logo';
  if (spec.logo.kind === 'svg') {
    const svg = sanitizeSvg(spec.logo.svg);
    if (svg) logo.src = svgUrl(svg);
  } else {
    const url = assets[spec.logo.assetId];
    if (isSafeAssetUrl(url)) logo.src = url;
  }
  const fontSample = h('div', '', [`Aa 012 · 示例文字（${spec.fonts.weightRegular} / ${spec.fonts.weightBold}）`]);
  fontSample.style.fontWeight = String(spec.fonts.weightBold);
  const monoSample = h('div', '', [mono]);
  monoSample.style.fontFamily = mono;
  kit.appendChild(h('div', 'ds-brand-intro', [
    h('section', '', [h('h2', '', ['Logo']), h('div', 'ds-brand-logo-art', [logo.hasAttribute('src') ? logo : h('span', '', ['暂无 Logo'])])]),
    h('section', '', [h('h2', '', ['字体']), h('div', '', [family]), fontSample, monoSample]),
  ]));
  kit.appendChild(h('section', '', [h('h2', '', ['色板']), h('div', 'ds-brand-swatches', COLOR_KEYS.map((key, i) => {
    const value = spec.palette[key];
    const chip = h('span', 'ds-brand-swatch');
    if (isHex(value)) chip.style.backgroundColor = value;
    return h('figure', '', [chip, h('figcaption', '', [`${COLORS[i]} ${value}`])]);
  }))]));
  kit.appendChild(h('section', '', [h('h2', '', ['应用示例']), h('div', 'ds-brand-examples', spec.examples.map((example) => {
    const image = h('img');
    image.alt = '';
    image.src = svgUrl(compositionToSvg(example.composition, assets));
    return h('figure', '', [h('div', 'ds-brand-example-art', [image]), h('figcaption', '', [EXAMPLES[example.kind]])]);
  }))]));
  const style = h('style');
  style.textContent = BRAND_CSS;
  root.replaceChildren(style, kit);
}
