/**
 * 自定义组件（HTML 模板 + CSS）的净化：直接使用 @shared/design/sanitize，与 React 导出同一套规则。
 * 预览本身已在无同源的沙箱 iframe + 严格 CSP 下运行，这里是第二道防线。
 *
 * - HTML：共享函数在惰性的 parse5 解析结果上按白名单重建，只在文本和安全属性里展开 token；
 *   结果经 <template> 挂载（惰性，不执行脚本、不加载资源）。
 * - CSS：任何危险片段都整段丢弃（不做替换），再展开 token、限定到 @scope，花括号和引号不配平时丢弃。
 * - token 解析用 tokenValue：颜色只接受十六进制，字体去掉可打破声明的字符。
 */
import { customScopeId, sanitizeCss as sharedSanitizeCss, sanitizeCustomHtml, scopeCustomCss } from '@shared/design/sanitize';
import type { DesignTokens } from '@shared/design/types';
import { tokenValue } from './tokens';

export { customScopeId };

/** CSS 有危险片段时返回空串（整段丢弃） */
export const sanitizeCss = (css: string): string => (typeof css === 'string' ? sharedSanitizeCss(css) : '');

/** {{color.primary}} 一类占位的解析；未知占位替换为空 */
export function tokenResolver(tokens: DesignTokens | undefined): ((name: string) => string | undefined) | undefined {
  return tokens ? (name) => tokenValue(tokens, name) || undefined : undefined;
}

/** 净化 HTML 并展开 token，返回可直接挂载的文档片段 */
export function sanitizeHtml(html: string, tokens?: DesignTokens, doc: Document = document): DocumentFragment {
  const tpl = doc.createElement('template');
  if (typeof html === 'string' && html) tpl.innerHTML = sanitizeCustomHtml(html, tokenResolver(tokens));
  return tpl.content;
}

/**
 * 引号内出现换行：CSS 的字符串在换行处就结束了（bad-string），而共享函数的配平检查会把后面的 } 当作字符串内容跳过，
 * 于是可以用 `"` + 换行 + `}}` 跳出 @scope（已在 Chromium 实测）。运行时在共享规则之外额外拒绝这种样式。
 */
export function hasBrokenString(css: string): boolean {
  let quote = '';
  for (const ch of css) {
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\n' || ch === '\r' || ch === '\f') return true;
    } else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== '';
}

/** 把样式表限定在某个自定义组件实例内（@scope）；不安全或不配平时返回空串 */
export function scopeCss(css: string, customId: string, tokens?: DesignTokens): string {
  if (typeof css !== 'string') return '';
  const scoped = scopeCustomCss(css, customId, tokenResolver(tokens));
  // 检查的是展开 token 之后的最终结果
  return scoped && !hasBrokenString(scoped) ? scoped : '';
}
