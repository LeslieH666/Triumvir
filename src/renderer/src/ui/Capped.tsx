import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './Icon';
import { usePersisted } from './usePersisted';

const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(' ');

/** 读取高度上限（px）：优先取 CSS 变量的计算值，取不到时用 fallback */
export function readCap(el: Element, fallback: number): number {
  const v = parseFloat(getComputedStyle(el).getPropertyValue('--capped-max'));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';
const MARK = 'data-capped-tabindex';

/** 元素是否落在折叠后的可见区域之外（align=end 时可见的是末尾） */
function outside(el: Element, box: DOMRect, align: 'start' | 'end'): boolean {
  const r = el.getBoundingClientRect();
  return align === 'end' ? r.top < box.top - 1 : r.bottom > box.bottom + 1;
}

/**
 * 折叠时把被裁掉的可聚焦元素移出 Tab 顺序（tabindex=-1，原值记在 data-capped-tabindex 上），
 * 展开或不再超高时恢复。
 */
export function syncClippedFocus(body: HTMLElement, inner: HTMLElement, clipped: boolean, align: 'start' | 'end'): void {
  inner.querySelectorAll(`[${MARK}]`).forEach((el) => {
    const orig = el.getAttribute(MARK);
    if (orig) el.setAttribute('tabindex', orig);
    else el.removeAttribute('tabindex');
    el.removeAttribute(MARK);
  });
  if (!clipped) return;
  const box = body.getBoundingClientRect();
  inner.querySelectorAll(FOCUSABLE).forEach((el) => {
    if (el.getAttribute('tabindex') === '-1' || !outside(el, box, align)) return;
    el.setAttribute(MARK, el.getAttribute('tabindex') ?? '');
    el.setAttribute('tabindex', '-1');
  });
}

/**
 * 高度上限区块：内容超过上限时折叠显示，底部渐隐并给出「展开 / 收起」；未超过时与普通容器无异。
 * - capVar：上限所用的 CSS 变量名（如 --cap-context），便于在样式表里统一调整；cap 为取不到变量时的回退值（px）
 * - align="end"：折叠时显示末尾（日志类内容），渐隐在顶部
 * - 展开状态按 id 记在本机（usePersisted），内容尺寸变化时用 ResizeObserver 重新判断是否超高
 * - 折叠时被裁掉的控件不可通过 Tab 聚焦；「展开」按钮在 DOM 中排在内容之前（视觉上仍在底部），
 *   万一焦点仍落进裁掉的区域，转到「展开」按钮并复位滚动
 */
export function Capped({
  id,
  cap,
  capVar,
  align = 'start',
  className,
  children,
  onToggle,
}: {
  id: string;
  cap: number;
  capVar?: string;
  align?: 'start' | 'end';
  className?: string;
  children: ReactNode;
  onToggle?(expanded: boolean): void;
}): React.JSX.Element {
  const [expanded, setExpanded] = usePersisted<boolean>(`capped:${id}`, false);
  const [overflow, setOverflow] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const clippedRef = useRef(false);

  useLayoutEffect(() => {
    const r = root.current;
    const b = body.current;
    const i = inner.current;
    if (!r || !b || !i) return;
    const measure = (): void => {
      const over = i.offsetHeight > readCap(r, cap) + 1;
      setOverflow(over);
      clippedRef.current = over && !expanded;
      // 折叠的区块固定显示开头（日志类为末尾），防止被焦点或 scrollIntoView 滚动
      if (!expanded) b.scrollTop = align === 'end' ? b.scrollHeight : 0;
      syncClippedFocus(b, i, clippedRef.current, align);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(i);
    return () => ro.disconnect();
  }, [cap, capVar, expanded, align]);

  const style = { '--capped-max': capVar ? `var(${capVar}, ${cap}px)` : `${cap}px` } as CSSProperties;
  const clipped = overflow && !expanded;

  return (
    <div
      ref={root}
      className={cx('ui-capped', `is-align-${align}`, clipped && 'is-clipped', expanded && 'is-expanded', className)}
      style={style}
      data-capped={id}
    >
      {overflow && (
        <button
          ref={toggle}
          type="button"
          className="ui-capped-toggle"
          aria-label={expanded ? '收起内容' : '展开内容'}
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            onToggle?.(!expanded);
          }}
        >
          <span>{expanded ? '收起' : '展开'}</span>
          <Icon name="chevron" size={12} className={expanded ? 'is-flipped' : undefined} />
        </button>
      )}
      <div
        ref={body}
        className="ui-capped-body"
        onFocus={(e) => {
          const b = body.current;
          if (!clippedRef.current || !b || !outside(e.target, b.getBoundingClientRect(), align)) return;
          b.scrollTop = align === 'end' ? b.scrollHeight : 0;
          toggle.current?.focus();
        }}
      >
        <div ref={inner} className="ui-capped-inner">
          {children}
        </div>
      </div>
    </div>
  );
}
