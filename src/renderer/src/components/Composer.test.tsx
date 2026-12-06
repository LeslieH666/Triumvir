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
  it('运行中发送按钮与停止按钮并存，可选择“纠正”', () => {
    const onSend = vi.fn(async () => true);
    const onStop = vi.fn();
    render(<Composer {...base} busy onSend={onSend} onStop={onStop} />);
    expect(screen.getByLabelText('停止本轮')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('消息类型'), { target: { value: 'correction' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '改用 GraphQL' } });
    fireEvent.click(screen.getByLabelText(/^发送/));
    expect(onSend).toHaveBeenCalledWith('改用 GraphQL', { intent: 'correction', attachments: [] }, undefined);
    expect((screen.getByLabelText('消息类型') as HTMLSelectElement).value).toBe('supplement');
  });

  it('空闲时不显示意图选择，也不传 intent', () => {
    const onSend = vi.fn(async () => true);
    render(<Composer {...base} busy={false} onSend={onSend} />);
    expect(screen.queryByLabelText('消息类型')).toBeNull();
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
