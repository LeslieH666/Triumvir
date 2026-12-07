/**
 * 页面上的「弹层」：模态对话框、菜单、气泡弹层（如底栏的更新弹层）。
 * 组件可加 data-layer 声明自己是弹层。隐藏中的视图（data-view-hidden）和组件库里的静态示例不算。
 */
const LAYER = '[aria-modal="true"], [role="menu"], [data-layer], .update-pop';
const FOCUS_LAYER = '[role="dialog"], [aria-modal="true"], [role="menu"], [data-layer], .update-pop';

const live = (el: Element): boolean => !el.closest('[data-view-hidden]') && !el.closest('.gallery');

/** 是否有打开的弹层 / 对话框（Esc 应先交给它们处理） */
export function hasOpenLayer(doc: Document = document): boolean {
  return [...doc.querySelectorAll(LAYER)].some(live);
}

/** 焦点是否在弹层 / 对话框里 */
export function focusInLayer(doc: Document = document): boolean {
  const a = doc.activeElement;
  return !!a && a !== doc.body && !!a.closest(FOCUS_LAYER);
}

/** 输入法正在组字（keyCode 229 兼容旧版 Chromium / Windows IME） */
export const isComposing = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;
