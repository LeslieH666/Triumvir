import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import type { DesignRoute } from '@shared/design/types';
import { DesignFailure } from './errors';
import { assertBitmap } from './image-bytes';
import { MAX_LAYER_SVG } from './schema';

export const STATIC_SVG_RULES = 'SVG 需带 viewBox，使用静态路径、基本形状和 SVG 文本，不使用脚本、样式表或外部素材。';

const vectorDefaults: Record<DesignRoute['agent'], string> = {
  claude: 'sonnet', codex: 'gpt-6.2-astra', antigravity: 'flash',
};

export function imageVectorModel(route: DesignRoute): string {
  return route.model ?? vectorDefaults[route.agent];
}

const svgNs = 'http://www.w3.org/2000/svg';
const tags = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line',
  'polyline', 'polygon', 'text', 'tspan', 'textPath', 'linearGradient', 'radialGradient', 'stop',
  'pattern', 'clipPath', 'mask', 'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer',
  'feComposite', 'feDropShadow', 'feFlood', 'feFuncA', 'feFuncR', 'feFuncG', 'feFuncB', 'feGaussianBlur',
  'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'feTurbulence',
]);
const attrs = new Set((
  'id x y x1 x2 y1 y2 cx cy r rx ry fx fy fr dx dy d points width height viewBox preserveAspectRatio ' +
  'fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit ' +
  'stroke-dasharray stroke-dashoffset opacity transform clip-rule clip-path mask filter href display visibility ' +
  'gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity patternUnits patternContentUnits patternTransform ' +
  'clipPathUnits maskUnits maskContentUnits filterUnits primitiveUnits font-family font-size font-weight font-style ' +
  'text-anchor dominant-baseline alignment-baseline letter-spacing textLength lengthAdjust startOffset vector-effect ' +
  'in in2 result stdDeviation flood-color flood-opacity values type mode operator k1 k2 k3 k4 radius baseFrequency ' +
  'numOctaves seed stitchTiles slope intercept amplitude exponent tableValues color-interpolation-filters'
).split(' '));

function xml(value: string | number): string {
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

// A sketch can be the runtime's self-contained composition with inline SVGs and bitmaps.
export function assertSketchSvg(source: string): void {
  if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<svg(?:\s|>)/i.test(source) || /<!DOCTYPE|<!ENTITY/i.test(source)) {
    throw new DesignFailure('INVALID_SPEC', '草图需要一段有效的静态 SVG');
  }
}

/** Check bitmap data URLs in SVG image elements before passing them to Chromium. */
export function assertEmbeddedBitmapSizes(source: string, depth = 0): void {
  if (!/data:|&#|&colon;/i.test(source)) return;
  if (depth >= 4) throw new DesignFailure('INVALID_ASSET', 'SVG 内嵌图片层级过深');
  const nodes = [...parseFragment(source).childNodes];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (!('tagName' in node)) continue;
    for (const { name, value } of node.attrs) {
      if (name !== 'href' && name !== 'src') continue;
      const data = /^data:(image\/[\w+.-]+)((?:;[^,]*)?),([\s\S]*)$/i.exec(value.trim());
      if (!data) continue;
      const [, mime, parameters, payload] = data;
      const isBase64 = /(?:^|;)base64(?:;|$)/i.test(parameters);
      let decoded: string;
      try {
        decoded = decodeURIComponent(payload);
      } catch {
        throw new DesignFailure('INVALID_ASSET', 'SVG 内嵌图片编码无效');
      }
      const type = mime.toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
      if (type === 'image/svg+xml') {
        assertEmbeddedBitmapSizes(isBase64 ? Buffer.from(decoded, 'base64').toString('utf8') : decoded, depth + 1);
      } else {
        if (!isBase64) throw new DesignFailure('INVALID_ASSET', 'SVG 内嵌位图必须使用 Base64 编码');
        assertBitmap(Buffer.from(decoded, 'base64'), type);
      }
    }
    for (const child of node.childNodes) nodes.push(child);
  }
}

/** Rebuild a static SVG from its parsed nodes. Generated code never runs as markup. */
export function safeSvg(source: string): string {
  if (source.length > MAX_LAYER_SVG) throw new DesignFailure('INVALID_SPEC', 'SVG 超过长度限制');
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new DesignFailure('INVALID_SPEC', 'SVG 不支持文档类型或实体声明');
  const nodes = parseFragment(source.replace(/^\s*<\?xml[^?]*\?>/i, '')).childNodes;
  const root = nodes.find((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node);
  if (root?.tagName !== 'svg' || root.namespaceURI !== svgNs) {
    throw new DesignFailure('INVALID_SPEC', '需要一段有效的静态 SVG');
  }
  let total = 0;
  function serialize(node: DefaultTreeAdapterTypes.ChildNode, depth: number): string {
    if (++total > 15_000 || depth > 64) throw new DesignFailure('INVALID_SPEC', 'SVG 结构过于复杂');
    if ('value' in node && node.nodeName === '#text') return xml(node.value);
    if (!('tagName' in node) || node.namespaceURI !== svgNs || !tags.has(node.tagName)) return '';
    const pairs = new Map<string, string>();
    for (const { name, value, prefix: namespace } of node.attrs) {
      if (value.includes('\\') || !attrs.has(name) || (namespace && !(namespace === 'xlink' && name === 'href'))) continue;
      if (name === 'id') {
        if (/^[\w.-]+$/.test(value)) pairs.set(name, value);
      } else if (name === 'href') {
        if (node.tagName !== 'use' && node.tagName !== 'textPath' && !/Gradient$|^pattern$/.test(node.tagName)) continue;
        if (/^#[\w.-]+$/.test(value)) pairs.set(name, value);
      } else if (/url\s*\(/i.test(value)) {
        const match = /^url\(\s*['"]?#([\w.-]+)['"]?\s*\)$/i.exec(value);
        if (match) pairs.set(name, `url(#${match[1]})`);
      } else {
        pairs.set(name, value);
      }
    }
    if (node === root) {
      pairs.set('xmlns', svgNs);
      if (!pairs.has('viewBox')) {
        const width = /^[0-9]+(?:\.[0-9]+)?(?:px)?$/.test(pairs.get('width') ?? '') ? parseFloat(pairs.get('width')!) : 300;
        const height = /^[0-9]+(?:\.[0-9]+)?(?:px)?$/.test(pairs.get('height') ?? '') ? parseFloat(pairs.get('height')!) : 150;
        pairs.set('viewBox', `0 0 ${width} ${height}`);
      }
    }
    const attrText = [...pairs].map(([key, value]) => ` ${key}="${xml(value)}"`).join('');
    return `<${node.tagName}${attrText}>${node.childNodes.map((child) => serialize(child, depth + 1)).join('')}</${node.tagName}>`;
  }
  return serialize(root, 0);
}
