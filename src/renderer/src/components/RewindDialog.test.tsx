import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RewindPreview } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { RewindDialog, RewindDialogView } from './RewindDialog';

const preview: RewindPreview = {
  droppedTurns: 2,
  droppedMessages: 9,
  contextChanges: [
    { key: 'api-contract', change: 'revert' },
    { key: 'review-w2', change: 'remove' },
  ],
  files: [
    { path: 'src/a.ts', status: 'modified' },
    { path: 'src/new.ts', status: 'added' },
    { path: 'README.md', status: 'modified' },
  ],
  filesRestorable: true,
  conflicts: ['README.md'],
  irreversible: ['git push origin main'],
};

const req = { mode: 'edit' as const, turn: 3, keepTurns: 2, text: '改用 SQLite' };
const noop = (): void => undefined;

describe('RewindDialog', () => {
  it('列出丢弃的轮次、上下文、文件、冲突与无法撤销的操作', () => {
    render(<RewindDialogView request={req} preview={preview} restoreFiles onRestoreFiles={noop} onCancel={noop} onConfirm={noop} />);
    expect(screen.getByText('编辑第 3 轮消息')).toBeTruthy();
    expect(screen.getByText(/后 2 轮（9 条用户消息）/)).toBeTruthy();
    expect(screen.getByText('api-contract')).toBeTruthy();
    expect(screen.getByText(/仅保留在原对话中/)).toBeTruthy();
    expect(screen.getByText('src/new.ts')).toBeTruthy();
    expect(screen.getByText('检测到冲突，将跳过')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('git push origin main');
    // 3 个文件中 1 个冲突 → 实际恢复 2 个
    expect(screen.getByRole('checkbox', { name: /同时恢复文件（2 个）/ })).toBeTruthy();
    expect(screen.getByText('改用 SQLite')).toBeTruthy();
  });

  it('文件不可恢复时勾选框禁用并说明原因', () => {
    render(
      <RewindDialogView
        request={{ mode: 'branch', turn: 2, keepTurns: 2 }}
        preview={{ ...preview, filesRestorable: false, filesReason: '工作区超过 1GB，没有保存文件快照', irreversible: [] }}
        restoreFiles
        onRestoreFiles={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    );
    const box = screen.getByRole('checkbox') as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect(box.checked).toBe(false);
    expect(screen.getByText(/工作区超过 1GB/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('读取预览，默认勾选恢复文件；确认后 chatFork 并打开新分支', async () => {
    const hub = installHubMock({
      chatRewindPreview: vi.fn(async () => preview),
      chatFork: vi.fn(async () => 'r-new'),
    });
    const onForked = vi.fn();
    const attachments = [{ name: 'a.png', mime: 'image/png', size: 3, sourcePath: '/ws/a.png' }];
    render(<RewindDialog request={{ runId: 'r1', ...req, attachments }} onClose={noop} onForked={onForked} />);
    expect(hub.chatRewindPreview).toHaveBeenCalledWith('r1', 2);
    const box = (await screen.findByRole('checkbox')) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: '创建分支并发送' }));
    await waitFor(() => expect(onForked).toHaveBeenCalledWith('r-new'));
    expect(hub.chatFork).toHaveBeenCalledWith('r1', { keepTurns: 2, text: '改用 SQLite', attachments, restoreFiles: false });
  });

  it('chatFork 失败（如同一工作区正在运行）时显示原因，不关闭', async () => {
    installHubMock({
      chatRewindPreview: vi.fn(async () => ({ ...preview, files: [], irreversible: [] })),
      chatFork: vi.fn(async () => {
        throw new Error("Error invoking remote method 'chat:fork': Error: 该工作区有对话正在运行");
      }),
    });
    const onForked = vi.fn();
    render(<RewindDialog request={{ runId: 'r1', mode: 'retry', turn: 1, keepTurns: 0, text: '原文' }} onClose={noop} onForked={onForked} />);
    fireEvent.click(await screen.findByRole('button', { name: '创建分支并重试' }));
    expect((await screen.findByRole('alert')).textContent).toBe('该工作区有对话正在运行');
    expect(onForked).not.toHaveBeenCalled();
  });
});
