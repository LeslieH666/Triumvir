import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Capped } from './Capped';

/** 可控的 ResizeObserver：测试里手动触发回调 */
class FakeRO {
  static all: FakeRO[] = [];
  constructor(public cb: ResizeObserverCallback) {
    FakeRO.all.push(this);
  }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  fire(): void {
    this.cb([], this as unknown as ResizeObserver);
  }
}

let contentHeight = 0;

beforeEach(() => {
  localStorage.clear();
  FakeRO.all = [];
  contentHeight = 0;
  vi.stubGlobal('ResizeObserver', FakeRO);
  // jsdom 不做布局：内容高度由用例指定（只作用于 .ui-capped-inner）
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('ui-capped-inner') ? contentHeight : 0;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Capped 高度上限区块', () => {
  it('内容未超过上限时不显示展开按钮，也不渐隐', () => {
    contentHeight = 120;
    const { container } = render(
      <Capped id="t1" cap={200}>
        <p>短内容</p>
      </Capped>,
    );
    expect(screen.getByText('短内容')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('.ui-capped')!.classList.contains('is-clipped')).toBe(false);
  });

  it('超过上限时折叠并显示「展开」，点击后显示「收起」并记住状态', () => {
    contentHeight = 500;
    const { container, unmount } = render(
      <Capped id="t2" cap={200}>
        <p>长内容</p>
      </Capped>,
    );
    const root = container.querySelector('.ui-capped')!;
    expect(root.classList.contains('is-clipped')).toBe(true);
    const btn = screen.getByRole('button', { name: '展开内容' });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(btn);
    expect(screen.getByRole('button', { name: '收起内容' }).getAttribute('aria-expanded')).toBe('true');
    expect(root.classList.contains('is-expanded')).toBe(true);
    expect(root.classList.contains('is-clipped')).toBe(false);
    expect(localStorage.getItem('capped:t2')).toBe('true');
    unmount();

    // 重新挂载：保持展开
    render(
      <Capped id="t2" cap={200}>
        <p>长内容</p>
      </Capped>,
    );
    expect(screen.getByRole('button', { name: '收起内容' })).toBeTruthy();
  });

  it('内容变化后（ResizeObserver 回调）重新判断是否超高', () => {
    contentHeight = 100;
    render(
      <Capped id="t3" cap={200}>
        <p>内容</p>
      </Capped>,
    );
    expect(screen.queryByRole('button')).toBeNull();
    contentHeight = 400;
    act(() => FakeRO.all.at(-1)!.fire());
    expect(screen.getByRole('button', { name: '展开内容' })).toBeTruthy();
    contentHeight = 150;
    act(() => FakeRO.all.at(-1)!.fire());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('上限通过 CSS 变量设置，并通知展开状态变化', () => {
    contentHeight = 500;
    const onToggle = vi.fn();
    const { container } = render(
      <Capped id="t4" cap={260} capVar="--cap-context" onToggle={onToggle}>
        <p>内容</p>
      </Capped>,
    );
    const root = container.querySelector<HTMLElement>('.ui-capped')!;
    expect(root.style.getPropertyValue('--capped-max')).toBe('var(--cap-context, 260px)');
    fireEvent.click(screen.getByRole('button', { name: '展开内容' }));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('align="end"：折叠时停在末尾', () => {
    contentHeight = 500;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    const { container } = render(
      <Capped id="t5" cap={200} align="end">
        <p>日志</p>
      </Capped>,
    );
    const body = container.querySelector<HTMLElement>('.ui-capped-body')!;
    expect(container.querySelector('.ui-capped')!.classList.contains('is-align-end')).toBe(true);
    expect(body.scrollTop).toBe(500);
  });

  it('没有 ResizeObserver 的环境也能渲染', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    contentHeight = 300;
    render(
      <Capped id="t6" cap={200}>
        <p>内容</p>
      </Capped>,
    );
    expect(screen.getByRole('button', { name: '展开内容' })).toBeTruthy();
  });

  describe('折叠时被裁掉的内容不可聚焦', () => {
    /** 模拟布局：body 显示 0–200px，按钮 data-top 指定位置 */
    const layout = (): void => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('ui-capped-body')) return { top: 0, bottom: 200, left: 0, right: 100, width: 100, height: 200 } as DOMRect;
        const top = Number(this.dataset.top ?? 0);
        return { top, bottom: top + 24, left: 0, right: 100, width: 100, height: 24 } as DOMRect;
      });
    };
    const content = (
      <>
        <button data-top="10">可见</button>
        <select data-top="300" aria-label="被裁掉的选择框" />
        <button data-top="400" tabIndex={3}>
          被裁掉
        </button>
        <button data-top="420" tabIndex={-1}>
          原本就不可聚焦
        </button>
      </>
    );

    it('「展开」在 DOM 中排在内容之前；裁掉的控件 tabindex=-1，展开后恢复原值', () => {
      contentHeight = 500;
      layout();
      const { container } = render(
        <Capped id="f1" cap={200}>
          {content}
        </Capped>,
      );
      const root = container.querySelector('.ui-capped')!;
      expect(root.firstElementChild!.classList.contains('ui-capped-toggle')).toBe(true);
      expect(screen.getByText('可见').hasAttribute('tabindex')).toBe(false);
      expect(screen.getByLabelText('被裁掉的选择框').getAttribute('tabindex')).toBe('-1');
      expect(screen.getByText('被裁掉').getAttribute('tabindex')).toBe('-1');

      fireEvent.click(screen.getByRole('button', { name: '展开内容' }));
      expect(screen.getByLabelText('被裁掉的选择框').hasAttribute('tabindex')).toBe(false);
      expect(screen.getByText('被裁掉').getAttribute('tabindex')).toBe('3');
      expect(screen.getByText('原本就不可聚焦').getAttribute('tabindex')).toBe('-1');
    });

    it('焦点仍落进裁掉区域（如后加入的控件）时转到「展开」并复位滚动', () => {
      contentHeight = 500;
      layout();
      const { container } = render(
        <Capped id="f2" cap={200}>
          {content}
        </Capped>,
      );
      const body = container.querySelector<HTMLElement>('.ui-capped-body')!;
      body.scrollTop = 120;
      const late = document.createElement('button');
      late.dataset.top = '350';
      container.querySelector('.ui-capped-inner')!.appendChild(late);
      act(() => late.focus());
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '展开内容' }));
      expect(body.scrollTop).toBe(0);

      // 可见区域内的控件正常获得焦点
      act(() => screen.getByText('可见').focus());
      expect(document.activeElement).toBe(screen.getByText('可见'));
    });

    it('align="end" 时裁掉的是开头部分', () => {
      contentHeight = 500;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('ui-capped-body')) return { top: 300, bottom: 500 } as DOMRect;
        const top = Number(this.dataset.top ?? 0);
        return { top, bottom: top + 24 } as DOMRect;
      });
      render(
        <Capped id="f3" cap={200} align="end">
          <button data-top="10">旧日志里的按钮</button>
          <button data-top="450">最新</button>
        </Capped>,
      );
      expect(screen.getByText('旧日志里的按钮').getAttribute('tabindex')).toBe('-1');
      expect(screen.getByText('最新').hasAttribute('tabindex')).toBe(false);
    });
  });
});
