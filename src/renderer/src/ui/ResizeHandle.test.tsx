import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ResizeHandle, clamp } from './ResizeHandle';

const setup = (value = 300, edge: 'left' | 'right' = 'left') => {
  const onChange = vi.fn();
  render(<ResizeHandle value={value} min={280} max={560} defaultValue={300} onChange={onChange} edge={edge} label="右栏宽度" />);
  return { onChange, handle: screen.getByRole('separator', { name: '右栏宽度' }) };
};

describe('ResizeHandle 拖拽宽度', () => {
  it('clamp 限制在范围内', () => {
    expect(clamp(100, 280, 560)).toBe(280);
    expect(clamp(900, 280, 560)).toBe(560);
    expect(clamp(400, 280, 560)).toBe(400);
  });

  it('左边缘手柄：向左拖变宽，并限制在 280–560', () => {
    const { onChange, handle } = setup(300);
    fireEvent.pointerDown(handle, { button: 0, clientX: 1000, pointerId: 1 });
    expect(document.documentElement.classList.contains('is-resizing')).toBe(true);
    fireEvent.pointerMove(handle, { clientX: 900, pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(400);
    fireEvent.pointerMove(handle, { clientX: 500, pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(560);
    fireEvent.pointerMove(handle, { clientX: 1200, pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(280);
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(document.documentElement.classList.contains('is-resizing')).toBe(false);
    onChange.mockClear();
    fireEvent.pointerMove(handle, { clientX: 800, pointerId: 1 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('右边缘手柄：向右拖变宽', () => {
    const { onChange, handle } = setup(300, 'right');
    fireEvent.pointerDown(handle, { button: 0, clientX: 300, pointerId: 2 });
    fireEvent.pointerMove(handle, { clientX: 350, pointerId: 2 });
    expect(onChange).toHaveBeenLastCalledWith(350);
  });

  it('非左键不开始拖动', () => {
    const { onChange, handle } = setup(300);
    fireEvent.pointerDown(handle, { button: 2, clientX: 1000, pointerId: 3 });
    fireEvent.pointerMove(handle, { clientX: 900, pointerId: 3 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('双击恢复默认宽度', () => {
    const { onChange, handle } = setup(480);
    expect(handle.title).toBe('拖动调整右栏宽度，双击恢复默认宽度');
    fireEvent.doubleClick(handle);
    expect(onChange).toHaveBeenCalledWith(300);
  });

  it('键盘 ← / → 微调，Shift 加大步长', () => {
    const { onChange, handle } = setup(400);
    expect(handle.getAttribute('aria-valuenow')).toBe('400');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith(416);
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(352);
  });

  it('实际宽度被窗口限制时，以实际渲染宽度为拖拽起点，结束时保存实际宽度', () => {
    const onChange = vi.fn();
    let rendered = 312; // 偏好 500，但窗口只容得下 312
    render(
      <div className="panel">
        <ResizeHandle value={500} min={280} max={560} defaultValue={300} onChange={onChange} label="右栏宽度" />
      </div>,
    );
    const handle = screen.getByRole('separator', { name: '右栏宽度' });
    vi.spyOn(handle.parentElement!, 'getBoundingClientRect').mockImplementation(() => ({ width: rendered }) as DOMRect);
    fireEvent.pointerDown(handle, { button: 0, clientX: 1000, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 1010, pointerId: 1 });
    // 向右拖 10px 立即变窄 10px，没有 188px 的空行程
    expect(onChange).toHaveBeenLastCalledWith(302);
    rendered = 302;
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(302);
  });

  it('键盘微调同样以实际宽度为起点；可传 measure 自定义测量', () => {
    const onChange = vi.fn();
    render(<ResizeHandle value={500} min={280} max={560} defaultValue={300} onChange={onChange} measure={() => 320} />);
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith(304);
  });
});
