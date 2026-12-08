/**
 * svg 图层源码的净化。svg 图层最终以 <image href="data:image/svg+xml,…"> 的图片模式嵌入，
 * 浏览器在图片模式下本来就不执行脚本、不加载外部资源；这里是第二道防线，同时保证导出的 SVG 文件干净：
 * - 只接受根元素为 <svg> 的合法 XML；解析失败返回空串
 * - 删除 script / foreignObject / iframe 等可嵌入 HTML 或执行代码的元素，以及会改写属性的 set / animate*
 * - 删除 on* 事件属性；href 只允许文档内锚点（#id）或 data:image 位图
 * - style 属性和 <style> 里出现 @import、expression、javascript:、指向外部的 url() 时整段删除
 * - 缺 viewBox 时按 width / height 补上，保证缩放到图层尺寸时内容一起缩放
 */

const BLOCKED = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'canvas', 'html', 'body',
  'set', 'animate', 'animatemotion', 'animatetransform', 'animatecolor', 'handler', 'listener', 'discard',
]);

const SAFE_HREF = /^(#[\w.:-]*|data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]*)$/i;

/** url(...) 只允许指向文档内锚点 */
function unsafeCss(css: string): boolean {
  if (/@import|expression\s*\(|javascript:|behavior\s*:|-moz-binding|\\/i.test(css)) return true;
  const urls = css.match(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi) ?? [];
  if (urls.some((u) => !/url\s*\(\s*['"]?#/i.test(u))) return true;
  // url( 没有被上面的正则匹配到（如未闭合）也视为不安全
  return (css.match(/url\s*\(/gi)?.length ?? 0) !== urls.length;
}

function clean(el: Element): void {
  for (const child of [...el.children]) {
    if (BLOCKED.has(child.localName.toLowerCase())) {
      child.remove();
      continue;
    }
    if (child.localName.toLowerCase() === 'style' && unsafeCss(child.textContent ?? '')) {
      child.remove();
      continue;
    }
    clean(child);
  }
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const local = attr.localName.toLowerCase();
    if (name.startsWith('on')) el.removeAttributeNode(attr);
    else if (local === 'href' || name.endsWith(':href') || local === 'src') {
      if (!SAFE_HREF.test(attr.value.trim())) el.removeAttributeNode(attr);
    } else if (name === 'style' && unsafeCss(attr.value)) el.removeAttributeNode(attr);
    else if (/url\s*\(/i.test(attr.value) && unsafeCss(attr.value)) el.removeAttributeNode(attr);
  }
}

const num = (v: string | null): number | null => {
  const m = v?.trim().match(/^(\d+(?:\.\d+)?)(px)?$/);
  return m ? Number(m[1]) : null;
};

export function sanitizeSvg(source: string): string {
  if (typeof source !== 'string' || !source.trim()) return '';
  // 不允许 DOCTYPE / 实体声明（避免实体展开攻击）
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) return '';
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(source, 'image/svg+xml');
  } catch {
    return '';
  }
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return '';
  if (root.namespaceURI !== 'http://www.w3.org/2000/svg') return '';
  clean(root);
  for (const attr of [...root.attributes]) {
    if (attr.name.toLowerCase().startsWith('on')) root.removeAttributeNode(attr);
  }
  if (!root.getAttribute('viewBox')) {
    const w = num(root.getAttribute('width'));
    const h = num(root.getAttribute('height'));
    if (w && h) root.setAttribute('viewBox', `0 0 ${w} ${h}`);
  }
  return new XMLSerializer().serializeToString(root);
}
