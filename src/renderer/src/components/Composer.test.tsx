import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { installHubMock } from '../test/hubMock';
import { Composer } from './Composer';

beforeAll(() => {
  installHubMock();
});

const base = {
  workspace: '/tmp/ws',
  workspaceLocked: true,
  recentWorkspaces: [],
  placeholder: '回复…',
  allowQueue: true,
  allowAttachments: true,
};

describe('Composer', () => {
  it('运行中输入框为空时只显示停止，有内容时换成发送（排队）', () => {
    const onStop = vi.fn();
    render(<Composer {...base} busy onSend={vi.fn(async () => true)} onStop={onStop} />);
    expect(screen.getByLabelText('停止本轮')).toBeTruthy();
    expect(screen.queryByLabelText(/^发送/)).toBeNull();
    fireEvent.click(screen.getByLabelText('停止本轮'));
    expect(onStop).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '再加个测试' } });
    expect(screen.queryByLabelText('停止本轮')).toBeNull();
    expect(screen.getByLabelText('发送到队列（Enter）')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  ' } });
    expect(screen.getByLabelText('停止本轮')).toBeTruthy();
  });

  it('运行中只有附件时也显示发送', async () => {
    render(<Composer {...base} busy onSend={vi.fn(async () => true)} onStop={vi.fn()} />);
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('attach-input'), { target: { files: [file] } });
    await vi.waitFor(() => expect(screen.getByLabelText('发送到队列（Enter）')).toBeTruthy());
    expect(screen.queryByLabelText('停止本轮')).toBeNull();
  });

  it('不允许排队时运行中始终是停止钮，也不显示补充 / 纠正', () => {
    render(<Composer {...base} allowQueue={false} busy onSend={vi.fn()} onStop={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '有内容' } });
    expect(screen.getByLabelText('停止本轮')).toBeTruthy();
    expect(screen.queryByLabelText(/^发送/)).toBeNull();
    expect(screen.queryByRole('group', { name: '消息类型' })).toBeNull();
  });

  it('排队时顶部出现补充 / 纠正切换，选「纠正」后发送带 intent: correction', () => {
    const onSend = vi.fn(async () => true);
    const { container } = render(<Composer {...base} busy onSend={onSend} onStop={vi.fn()} />);
    const group = screen.getByRole('group', { name: '消息类型' });
    // 在输入框顶部一行，而不在工具栏
    expect(container.querySelector('.composer-chips')?.contains(group)).toBe(true);
    expect(container.querySelector('.composer-toolbar')?.contains(group)).toBe(false);
    expect(group.getAttribute('title')).toContain('纠正会在下一轮标记给统筹');
    expect(screen.getByRole('tab', { name: '补充' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: '纠正' }));
    expect(screen.getByRole('tab', { name: '纠正' }).getAttribute('aria-selected')).toBe('true');
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(box.placeholder).toBe('补充或纠正本轮任务…');
    fireEvent.change(box, { target: { value: '改用 GraphQL' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('改用 GraphQL', { intent: 'correction', attachments: [] }, undefined);
    // 发送后恢复为「补充」
    expect(screen.getByRole('tab', { name: '补充' }).getAttribute('aria-selected')).toBe('true');
  });

  it('运行中工具栏右侧只有权限选择和一个圆形主按钮', () => {
    const { container } = render(<Composer {...base} busy onSend={vi.fn()} onStop={vi.fn()} />);
    const toolbar = container.querySelector('.composer-toolbar')!;
    const after = [...toolbar.children].slice([...toolbar.children].findIndex((c) => c.classList.contains('composer-spacer')) + 1);
    expect(after).toHaveLength(2);
    expect(toolbar.querySelector('select')).toBeNull();
  });

  it('空闲时不显示意图选择，也不传 intent', () => {
    const onSend = vi.fn(async () => true);
    render(<Composer {...base} busy={false} onSend={onSend} />);
    expect(screen.queryByRole('group', { name: '消息类型' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '你好' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('你好', { intent: undefined, attachments: [] }, undefined);
  });

  it('发送失败时内容放回输入框', async () => {
    const onSend = vi.fn(async () => false);
    render(<Composer {...base} busy={false} onSend={onSend} />);
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '会失败的消息' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await vi.waitFor(() => expect(box.value).toBe('会失败的消息'));
  });

  it('排队消息被退回时放回输入框并显示原因', () => {
    const { rerender } = render(<Composer {...base} busy={false} onSend={vi.fn()} restore={null} />);
    rerender(
      <Composer {...base} busy={false} onSend={vi.fn()} restore={{ id: 'r1', text: '补充一\n\n【纠正】改二', drafts: [], reason: '本轮被取消' }} />,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('补充一\n\n【纠正】改二');
    expect(screen.getByText(/本轮被取消/)).toBeTruthy();
  });

  it('有阻止原因时不能发送；holdSend 时等待上方提示处理', () => {
    const onSend = vi.fn();
    const { rerender } = render(<Composer {...base} busy={false} onSend={onSend} sendBlockedReason="没有可用成员" />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } });
    expect((screen.getByLabelText('没有可用成员') as HTMLButtonElement).disabled).toBe(true);
    rerender(<Composer {...base} busy={false} onSend={onSend} holdSend />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });
  it('同一条退回切走再切回不重复回填', () => {
    const r = { id: 'r-9', text: '补充一', drafts: [], reason: '应用重启' };
    const { rerender } = render(<Composer {...base} busy={false} onSend={vi.fn()} restore={r} />);
    rerender(<Composer {...base} busy={false} onSend={vi.fn()} restore={null} />);
    rerender(<Composer {...base} busy={false} onSend={vi.fn()} restore={r} />);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('补充一');
  });
});
