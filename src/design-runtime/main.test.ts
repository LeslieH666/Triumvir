import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesignSpec } from '@shared/design/types';
import { startPreview } from './main';

import financeRaw from './fixtures/finance.json?raw';

const SPEC = JSON.parse(financeRaw) as DesignSpec;

/** 构造一个「嵌在父窗口里」的假 window：parent 是另一个对象 */
function fakeWin(boot?: unknown): { win: Window; parent: { postMessage: ReturnType<typeof vi.fn> }; dispatch(data: unknown, source: unknown): void } {
  const parent = { postMessage: vi.fn() };
  const listeners = new Set<(e: MessageEvent) => void>();
  const win = {
    parent,
    __DESIGN_BOOT__: boot,
    addEventListener: (_: string, l: (e: MessageEvent) => void) => listeners.add(l),
    removeEventListener: (_: string, l: (e: MessageEvent) => void) => listeners.delete(l),
  } as unknown as Window;
  return { win, parent, dispatch: (data, source) => listeners.forEach((l) => l({ data, source } as MessageEvent)) };
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

describe('预览运行时的消息协议', () => {
  it('启动后回传 ready', () => {
    const { win, parent } = fakeWin();
    stop = startPreview(win, document.createElement('div'));
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'ready' }, '*');
  });

  it('只接受父窗口发来的 render（防伪）', () => {
    const { win, dispatch } = fakeWin();
    const root = document.createElement('div');
    stop = startPreview(win, root);
    dispatch({ type: 'render', spec: SPEC }, { postMessage() {} }); // 其他来源
    expect(root.childElementCount).toBe(0);
    dispatch({ type: 'render', spec: { pages: 'x' } }, win.parent); // 形状不对
    expect(root.childElementCount).toBe(0);
    dispatch({ type: 'render', spec: SPEC }, win.parent);
    expect(root.querySelector('[data-spec-path="/pages/0/blocks/0"]')).not.toBeNull();
  });

  it('点击区块回传 pick（最内层区块路径 + 位置）', () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    document.body.appendChild(root);
    stop = startPreview(win, root);
    dispatch({ type: 'render', spec: SPEC, pickable: true }, win.parent);
    const target = root.querySelector('[data-spec-path="/pages/0/blocks/4/children/1/children/0"] .ds-watch-row') as HTMLElement;
    target.click();
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      { type: 'pick', path: '/pages/0/blocks/4/children/1/children/0', rect: { x: 0, y: 0, w: 0, h: 0 } },
      '*',
    );
    expect(root.querySelector('[data-picked]')?.getAttribute('data-spec-path')).toBe('/pages/0/blocks/4/children/1/children/0');
    root.remove();
  });

  it('pickable 为 false 时点击不回传', () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    stop = startPreview(win, root);
    dispatch({ type: 'render', spec: SPEC }, win.parent);
    parent.postMessage.mockClear();
    (root.querySelector('[data-spec-path="/pages/0/blocks/0"]') as HTMLElement).click();
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it('导航切换页面并回传 page', () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    stop = startPreview(win, root);
    dispatch({ type: 'render', spec: SPEC }, win.parent);
    (root.querySelector('[data-nav-page="trade"]') as HTMLElement).click();
    expect(root.querySelector('.ds-b-candle-chart')).not.toBeNull();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ type: 'page', pageId: 'trade' }, '*');
  });

  it('检测到 __DESIGN_BOOT__ 时直接渲染（导出的独立 HTML）', () => {
    const { win } = fakeWin({ spec: SPEC, pageId: 'trade' });
    const root = document.createElement('div');
    stop = startPreview(win, root);
    expect(root.querySelector('[data-spec-path="/pages/1/blocks/0"]')).not.toBeNull();
  });
});
