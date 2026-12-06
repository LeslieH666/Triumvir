import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { RunEvent, RunEventBody } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { ChatView } from './ChatView';
import { deriveChat } from '../run/deriveChat';
import { validateLifecycle } from './LifecyclePanel';

installHubMock();
let t = 1;
const ev = (body: RunEventBody): RunEvent => ({ ...body, runId: 'r', ts: t++ }) as RunEvent;
const derived = deriveChat(
  [
    ev({ type: 'checkpoint', checkpoint: { turn: 1, eventIndex: 0, ts: 0, leadAgent: 'claude', contextVersions: {}, files: { state: 'ok' } } }),
    ev({ type: 'user-message', nodeId: 'lead', text: '第一条需求' }),
  ],
  { kind: 'chat', partial: true },
);

const props = {
  runId: 'r',
  kind: 'chat' as const,
  derived,
  busy: false,
  canApprove: false,
  workspace: '/ws',
  recentWorkspaces: [],
  onWorkspaceChange: vi.fn(),
  onPickWorkspace: vi.fn(),
  onStop: vi.fn(),
  layout: 'main' as const,
  onApprove: vi.fn(),
  onPermission: vi.fn(),
  onChatSend: vi.fn(async () => true),
  onFollowUp: vi.fn(),
  onQueueEdit: vi.fn(async () => undefined),
  onQueueWithdraw: vi.fn(async () => undefined),
  onTaskCancel: vi.fn(async () => undefined),
};

describe('ChatView · 生命周期与分页', () => {
  it('归档对话输入框禁用并提示恢复', () => {
    const onUnarchive = vi.fn(async () => undefined);
    render(<ChatView {...props} lifecycle="archived" onUnarchive={onUnarchive} onRewind={vi.fn()} rewindBlocked="对话已归档，请先恢复" />);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByText(/此对话已归档/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复对话' }));
    expect(onUnarchive).toHaveBeenCalled();
    expect((screen.getByLabelText('编辑并重新开始') as HTMLButtonElement).disabled).toBe(true);
  });

  it('从这里分支 = keepTurns 该轮号；编辑 = 该轮号 - 1 并带新文本', () => {
    const onRewind = vi.fn();
    render(<ChatView {...props} onRewind={onRewind} rewindBlocked={null} />);
    fireEvent.click(screen.getByLabelText('从这里分支'));
    expect(onRewind).toHaveBeenLastCalledWith({ runId: 'r', mode: 'branch', turn: 1, keepTurns: 1, text: undefined, attachments: undefined });
    fireEvent.click(screen.getByLabelText('编辑并重新开始'));
    fireEvent.change(screen.getByLabelText('编辑消息'), { target: { value: '改过的需求' } });
    fireEvent.click(screen.getByRole('button', { name: '重新开始' }));
    expect(onRewind).toHaveBeenLastCalledWith({ runId: 'r', mode: 'edit', turn: 1, keepTurns: 0, text: '改过的需求', attachments: [] });
  });

  it('还有更早的消息时显示加载入口', () => {
    const onLoadOlder = vi.fn(async () => 10);
    render(<ChatView {...props} hasOlder onLoadOlder={onLoadOlder} startIndex={500} />);
    fireEvent.click(screen.getByRole('button', { name: '加载更早的消息' }));
    expect(onLoadOlder).toHaveBeenCalledOnce();
  });
});

describe('生命周期设置校验', () => {
  it('归档天数必须大于闲置天数', () => {
    expect(validateLifecycle({ idleDays: 30, archiveDays: 90, purgeAttachmentsOnArchive: false })).toBeNull();
    expect(validateLifecycle({ idleDays: 30, archiveDays: 30, purgeAttachmentsOnArchive: false })).toContain('必须长于闲置期限');
    expect(validateLifecycle({ idleDays: 0, archiveDays: 30, purgeAttachmentsOnArchive: false })).toContain('闲置');
  });
});
