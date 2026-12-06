import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueuedBubble } from './QueuedBubble';

const item = { id: 'q1', text: '顺便更新 README', intent: 'supplement' as const, ts: 1 };

describe('QueuedBubble', () => {
  it('显示已排队与意图', () => {
    render(<QueuedBubble item={{ ...item, intent: 'correction' }} onEdit={vi.fn()} onWithdraw={vi.fn()} />);
    expect(screen.getByText('已排队 · 纠正')).toBeTruthy();
    expect(screen.getByText('顺便更新 README')).toBeTruthy();
  });

  it('撤回调用 onWithdraw', () => {
    const onWithdraw = vi.fn();
    render(<QueuedBubble item={item} onEdit={vi.fn()} onWithdraw={onWithdraw} />);
    fireEvent.click(screen.getByText('撤回'));
    expect(onWithdraw).toHaveBeenCalledWith('q1');
  });

  it('编辑后保存调用 onEdit 并退出编辑', async () => {
    const onEdit = vi.fn(async () => undefined);
    render(<QueuedBubble item={item} onEdit={onEdit} onWithdraw={vi.fn()} />);
    fireEvent.click(screen.getByText('编辑'));
    const box = screen.getByLabelText('编辑队列中的消息');
    fireEvent.change(box, { target: { value: '  改成更新 CHANGELOG  ' } });
    fireEvent.click(screen.getByText('保存'));
    expect(onEdit).toHaveBeenCalledWith('q1', '改成更新 CHANGELOG');
    expect(await screen.findByText('编辑')).toBeTruthy();
  });

  it('取消编辑不调用 onEdit；内容未变时保存直接退出', () => {
    const onEdit = vi.fn();
    render(<QueuedBubble item={item} onEdit={onEdit} onWithdraw={vi.fn()} />);
    fireEvent.click(screen.getByText('编辑'));
    fireEvent.change(screen.getByLabelText('编辑队列中的消息'), { target: { value: '别的' } });
    fireEvent.click(screen.getByText('取消'));
    expect(screen.queryByLabelText('编辑队列中的消息')).toBeNull();
    fireEvent.click(screen.getByText('编辑'));
    fireEvent.click(screen.getByText('保存'));
    expect(onEdit).not.toHaveBeenCalled();
  });
});
