import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { installHubMock } from '../test/hubMock';
import { LifecyclePanel } from './LifecyclePanel';

describe('对话归档设置', () => {
  it('闲置 / 归档两行标签不同，复选框与文字在同一个可点击的 label 里', async () => {
    const setLifecycleSettings = vi.fn(async (s: unknown) => s);
    installHubMock({
      lifecycleSettings: vi.fn(async () => ({ idleDays: 30, archiveDays: 90, purgeAttachmentsOnArchive: false })),
      setLifecycleSettings,
    } as never);
    render(<LifecyclePanel />);
    expect(await screen.findByText('闲置期限')).toBeTruthy();
    expect(screen.getByText('归档期限')).toBeTruthy();
    expect(screen.queryByText('闲置满')).toBeNull();
    expect((screen.getByLabelText('闲置天数') as HTMLInputElement).value).toBe('30');
    expect((screen.getByLabelText('归档天数') as HTMLInputElement).value).toBe('90');
    fireEvent.click(screen.getByText('归档时删除已上传的附件'));
    expect(setLifecycleSettings).toHaveBeenCalledWith({ idleDays: 30, archiveDays: 90, purgeAttachmentsOnArchive: true });
  });
});
