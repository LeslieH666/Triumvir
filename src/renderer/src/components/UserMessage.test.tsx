import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { installHubMock } from '../test/hubMock';
import { UserMessage } from './ChatView';

installHubMock();
const item = { kind: 'user' as const, nodeId: 'lead', text: '做一个待办应用', turn: 2 };

function Harness({ blocked = null, onSubmit = vi.fn(), onBranch = vi.fn(), onRetry = vi.fn() }: {
  blocked?: string | null;
  onSubmit?: (t: string) => void;
  onBranch?: () => void;
  onRetry?: () => void;
}): React.JSX.Element {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <UserMessage
      item={item}
      editing={editing}
      menu
      blocked={blocked}
      onEditStart={() => setEditing(item.text)}
      onEditChange={setEditing}
      onEditCancel={() => setEditing(null)}
      onEditSubmit={onSubmit}
      onBranch={onBranch}
      onRetry={onRetry}
    />
  );
}

describe('消息悬停菜单', () => {
  it('编辑时气泡就地变为文本框，提交新文本', () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    fireEvent.click(screen.getByLabelText('编辑并重新开始'));
    const ta = screen.getByLabelText('编辑消息') as HTMLTextAreaElement;
    expect(ta.value).toBe('做一个待办应用');
    fireEvent.change(ta, { target: { value: '做一个记账应用' } });
    fireEvent.click(screen.getByRole('button', { name: '重新开始' }));
    expect(onSubmit).toHaveBeenCalledWith('做一个记账应用');
  });

  it('Esc 取消编辑', () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText('编辑并重新开始'));
    fireEvent.keyDown(screen.getByLabelText('编辑消息'), { key: 'Escape' });
    expect(screen.queryByLabelText('编辑消息')).toBeNull();
    expect(screen.getByText('做一个待办应用')).toBeTruthy();
  });

  it('从这里分支 / 重试', () => {
    const onBranch = vi.fn();
    const onRetry = vi.fn();
    render(<Harness onBranch={onBranch} onRetry={onRetry} />);
    fireEvent.click(screen.getByLabelText('从这里分支'));
    fireEvent.click(screen.getByLabelText('重试'));
    expect(onBranch).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('运行中或归档时禁用并说明原因', () => {
    render(<Harness blocked="对话已归档，请先恢复" />);
    expect((screen.getByLabelText('从这里分支') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('重试') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('对话已归档，请先恢复')).toBeTruthy();
  });
});
