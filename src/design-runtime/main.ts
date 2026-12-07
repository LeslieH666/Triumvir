/**
 * 预览运行时入口（preview.html）。
 * - 嵌在应用里：先回传 ready，之后只接受父窗口发来的 render 消息；点击区块回传 pick。
 * - 导出的独立 HTML：boot.js 先设置 window.__DESIGN_BOOT__，这里检测到后直接渲染。
 */
import { isRenderMessage, type DesignBoot, type PreviewMessage, type RenderMessage } from './protocol';
import { renderSpec } from './render';

declare global {
  interface Window {
    __DESIGN_BOOT__?: DesignBoot;
  }
}

export function startPreview(win: Window, root: HTMLElement): () => void {
  const embedded = win.parent !== win;
  let last: RenderMessage | null = null;
  let pageId: string | undefined;
  let picked: string | null = null;

  const post = (m: PreviewMessage): void => {
    // 父窗口与本页都是不同源（本页为不透明源），只能用 '*'；消息里不含敏感信息
    if (embedded) win.parent.postMessage(m, '*');
  };

  const markPicked = (): void => {
    root.querySelectorAll('[data-picked]').forEach((el) => el.removeAttribute('data-picked'));
    if (!picked) return;
    root.querySelector(`[data-spec-path="${CSS.escape(picked)}"]`)?.setAttribute('data-picked', '');
  };

  const draw = (): void => {
    if (!last) return;
    renderSpec(root, last.spec, { mockData: last.mockData, pageId, highlights: last.highlights, pickable: last.pickable, bare: last.bare });
    markPicked();
  };

  const onMessage = (e: MessageEvent): void => {
    // 防伪：只接受父窗口（应用）发来的消息
    if (!embedded || e.source !== win.parent) return;
    if (!isRenderMessage(e.data)) return;
    const pageChanged = e.data.pageId !== last?.pageId;
    last = e.data;
    if (pageChanged || pageId === undefined) pageId = e.data.pageId;
    if (pageChanged) picked = null;
    draw();
  };

  const onClick = (e: MouseEvent): void => {
    const target = e.target as Element | null;
    if (!target?.closest) return;
    const nav = target.closest('[data-nav-page]');
    if (nav) {
      pageId = nav.getAttribute('data-nav-page') ?? undefined;
      picked = null;
      draw();
      if (pageId) post({ type: 'page', pageId });
      return;
    }
    if (!last?.pickable) return;
    const block = target.closest('[data-spec-path]');
    if (!block) return;
    e.preventDefault();
    e.stopPropagation();
    picked = block.getAttribute('data-spec-path');
    markPicked();
    const r = block.getBoundingClientRect();
    if (picked) post({ type: 'pick', path: picked, rect: { x: r.left, y: r.top, w: r.width, h: r.height } });
  };

  win.addEventListener('message', onMessage);
  root.addEventListener('click', onClick, true);

  const boot = win.__DESIGN_BOOT__;
  if (boot && typeof boot === 'object' && boot.spec) {
    last = { type: 'render', spec: boot.spec, mockData: boot.mockData, pageId: boot.pageId };
    pageId = boot.pageId;
    draw();
  }
  post({ type: 'ready' });

  return () => {
    win.removeEventListener('message', onMessage);
    root.removeEventListener('click', onClick, true);
  };
}

/** 浏览器里自动启动；测试环境下由用例手动调用 startPreview */
export function autoStart(): void {
  const root = document.getElementById('app');
  if (root) startPreview(window, root);
}
