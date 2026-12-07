import { useRef } from 'react';

export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/**
 * 竖向拖拽手柄：拖动改变相邻面板的宽度。
 * edge="left"：手柄在面板左边缘（右栏），向左拖变宽；edge="right"：手柄在右边缘（左栏），向右拖变宽。
 * 双击恢复默认宽度；获得焦点后可用 ← / → 微调（Shift 加大步长）。
 *
 * 面板实际宽度可能被窗口宽度限制得比 value 小（CSS clamp）：拖拽和键盘调整都以实际渲染宽度
 * （measure，默认取父元素的 getBoundingClientRect）为起点，避免拖了没反应的空行程；
 * 拖拽结束时再按实际宽度保存一次。
 */
export function ResizeHandle({
  value,
  min,
  max,
  defaultValue,
  onChange,
  edge = 'left',
  label = '面板宽度',
  className,
  measure,
}: {
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange(width: number): void;
  edge?: 'left' | 'right';
  label?: string;
  className?: string;
  /** 读取面板当前的实际宽度；默认取手柄父元素 */
  measure?(handle: HTMLElement): number;
}): React.JSX.Element {
  const drag = useRef<{ x: number; w: number; id: number } | null>(null);
  const dir = edge === 'left' ? -1 : 1;
  /** 实际渲染宽度；取不到（如未布局）时用 value */
  const actual = (handle: HTMLElement): number => {
    const w = measure ? measure(handle) : (handle.parentElement?.getBoundingClientRect().width ?? 0);
    return w > 0 ? Math.round(w) : value;
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      title={`拖动调整${label}，双击恢复默认宽度`}
      className={`ui-resize-handle is-${edge} ${className ?? ''}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        drag.current = { x: e.clientX, w: clamp(actual(e.currentTarget), min, max), id: e.pointerId };
        e.currentTarget.setPointerCapture?.(e.pointerId);
        document.documentElement.classList.add('is-resizing');
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        onChange(clamp(Math.round(d.w + dir * (e.clientX - d.x)), min, max));
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        drag.current = null;
        e.currentTarget.releasePointerCapture?.(e.pointerId);
        document.documentElement.classList.remove('is-resizing');
        // 保存实际宽度（被窗口限制时不保存一个看不到效果的偏好值）
        onChange(clamp(actual(e.currentTarget), min, max));
      }}
      onPointerCancel={() => {
        drag.current = null;
        document.documentElement.classList.remove('is-resizing');
      }}
      onDoubleClick={() => onChange(defaultValue)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const step = e.shiftKey ? 48 : 16;
        const sign = (e.key === 'ArrowRight' ? 1 : -1) * dir;
        onChange(clamp(clamp(actual(e.currentTarget), min, max) + sign * step, min, max));
      }}
    />
  );
}
