import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RunSummary } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { BranchSwitcher, CheckoutDialog } from './Branches';

const run = (id: string, p: Partial<RunSummary> = {}): RunSummary => ({
  id,
  kind: 'chat',
  title: id,
  workflowName: '对话',
  status: 'done',
  startedAt: 0,
  updatedAt: 0,
  agents: ['claude'],
  ...p,
});

describe('BranchSwitcher', () => {
  const family = [run('a'), run('b', { parentRunId: 'a', branchLabel: '分支 2' }), run('c', { parentRunId: 'a', branchLabel: '分支 3' })];

  it('显示 ‹ 2 / 3 › 并在分支间循环切换', () => {
    const onSelect = vi.fn();
    render(<BranchSwitcher family={family} currentId="b" onSelect={onSelect} />);
    expect(screen.getByText('2 / 3')).toBeTruthy();
    expect(screen.getByText('分支 2')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('下一个分支'));
    expect(onSelect).toHaveBeenLastCalledWith('c');
    fireEvent.click(screen.getByLabelText('上一个分支'));
    expect(onSelect).toHaveBeenLastCalledWith('a');
  });

  it('没有分支时不显示', () => {
    const { container } = render(<BranchSwitcher family={[run('a')]} currentId="a" onSelect={vi.fn()} />);
    expect(container.textContent).toBe('');
  });
});

describe('CheckoutDialog', () => {
  it('先预览再切换，显示跳过的文件', async () => {
    const hub = installHubMock({
      chatCheckoutPreview: vi.fn(async () => ({ files: [{ path: 'a.ts', status: 'modified' as const }, { path: 'b.ts', status: 'added' as const }], conflicts: ['b.ts'] })),
      chatCheckout: vi.fn(async () => ({ restored: ['a.ts'], skipped: ['b.ts'] })),
    });
    const onDone = vi.fn();
    render(<CheckoutDialog runId="r2" title="分支 2" onClose={vi.fn()} onDone={onDone} />);
    expect(await screen.findByText('a.ts')).toBeTruthy();
    expect(hub.chatCheckout).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '切换文件' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ restored: ['a.ts'], skipped: ['b.ts'] }));
    expect(screen.getByText('已处理 1 项文件变更。')).toBeTruthy();
    expect(screen.getByText(/已跳过/)).toBeTruthy();
    expect(screen.getByText('b.ts')).toBeTruthy();
  });
});
