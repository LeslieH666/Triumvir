import { defaultTreeAdapter as tree, html, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';

const ALLOWED_TAGS = new Set([
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'u', 'small',
  'sub', 'sup', 'br', 'hr', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'section', 'header',
  'footer', 'nav', 'article', 'aside', 'main', 'figure', 'figcaption', 'button', 'label', 'input', 'select', 'option',
  'textarea', 'code', 'pre', 'blockquote', 'dl', 'dt', 'dd', 'mark', 'abbr', 'time', 'progress', 'meter',
]);
const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base', 'form',
  'template', 'noscript', 'svg', 'math', 'img', 'video', 'audio', 'source', 'track', 'canvas', 'portal', 'title',
  'xmp', 'plaintext',
]);
const ALLOWED_ATTRS = new Set([
  'class', 'style', 'title', 'role', 'colspan', 'rowspan', 'type', 'placeholder', 'value', 'disabled', 'checked',
  'selected', 'readonly', 'min', 'max', 'step', 'for', 'name', 'datetime', 'open', 'tabindex',
]);
const INPUT_TYPES = new Set(['text', 'number', 'checkbox', 'radio', 'range', 'search', 'button', 'date']);
const CSS_DANGER = /(?:url|(?:-webkit-)?image-set|image|expression)\s*\(|(?:javascript|vbscript|behavior)\s*:|-moz-binding|@(?:import|font-face|namespace)|[\\<>]/i;
type ResolveToken = (name: string) => string | undefined;

export function sanitizeCss(css: string): string {
  const chunks: string[] = [];
  let start = 0;
  let quote = '';
  for (let index = 0; index < css.length; index++) {
    const char = css[index];
    if (quote) {
      // CSS 会把包含裸换行的字符串标成 bad-string，之后的花括号恢复语法含义。
      if (char === '\n' || char === '\r' || char === '\f') return '';
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '/' && css[index + 1] === '*') {
      const end = css.indexOf('*/', index + 2);
      if (end === -1) return '';
      chunks.push(css.slice(start, index));
      index = end + 1;
      start = index + 1;
    }
  }
  if (quote) return '';
  chunks.push(css.slice(start));
  // 拒绝整个危险样式，避免残留 URL 或从转义拼出资源引用。
  // 保留注释原有的 token 边界，避免删除注释后拼出新的语法。
  return CSS_DANGER.test(chunks.join('')) ? '' : chunks.join(' ');
}

function fillTokens(value: string, resolve?: ResolveToken): string {
  return resolve ? value.replace(/\{\{\s*([a-zA-Z]+\.[a-zA-Z]+)\s*\}\}/g, (_match, key: string) => resolve(key) ?? '') : value;
}

function safeCss(value: string, resolve?: ResolveToken): string {
  return sanitizeCss(fillTokens(sanitizeCss(value), resolve));
}

export function customScopeId(id: string): string {
  return id.replace(/[^\w-]/g, '');
}

export function scopeCustomCss(css: string, id: string, resolve?: ResolveToken): string {
  const body = safeCss(css, resolve);
  if (!body.trim()) return '';
  let depth = 0;
  let quote = '';
  for (const char of body) {
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    if (char === '{') depth++;
    if (char === '}' && --depth < 0) return '';
  }
  return !quote && depth === 0 ? `@scope ([data-custom-id="${customScopeId(id)}"]) {\n${body}\n}` : '';
}

function cleanTree(
  node: DefaultTreeAdapterTypes.ChildNode, parent: DefaultTreeAdapterTypes.ParentNode, resolve?: ResolveToken,
): void {
  if (tree.isTextNode(node)) {
    tree.insertText(parent, fillTokens(node.value, resolve));
    return;
  }
  if (!tree.isElementNode(node) || node.namespaceURI !== html.NS.HTML || DROP_TAGS.has(node.tagName)) return;

  let target = parent;
  if (ALLOWED_TAGS.has(node.tagName)) {
    const attrs = node.attrs.flatMap(({ name, value, namespace }) => {
      if (namespace || name === 'data-spec-path' || name === 'data-custom-id' ||
          (!ALLOWED_ATTRS.has(name) && !name.startsWith('aria-') && !name.startsWith('data-'))) return [];
      const clean = name === 'style' ? safeCss(value, resolve) : fillTokens(value, resolve);
      if ((name === 'style' && !clean) || /^\s*(?:javascript|vbscript)\s*:/i.test(clean)) return [];
      if (name === 'type' && node.tagName === 'button') return [{ name, value: 'button' }];
      if (name === 'type' && node.tagName === 'input' && !INPUT_TYPES.has(clean.toLowerCase())) {
        return [{ name, value: 'text' }];
      }
      return [{ name, value: clean }];
    });
    const element = tree.createElement(node.tagName, html.NS.HTML, attrs);
    tree.appendChild(parent, element);
    target = element;
  }
  for (const child of node.childNodes) cleanTree(child, target, resolve);
}

/** 从惰性 HTML 解析结果重建白名单结构，仅在安全的文本和属性内展开 token。 */
export function sanitizeCustomHtml(source: string, resolve?: ResolveToken): string {
  const result = tree.createDocumentFragment();
  const parsed = parseFragment(source);
  for (const child of parsed.childNodes) cleanTree(child, result, resolve);
  return serialize(result);
}
