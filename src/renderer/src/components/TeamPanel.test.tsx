import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { AvailabilityMap } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { MemberStatus } from './TeamPanel';

const map: AvailabilityMap = {
  claude: { agent: 'claude', state: 'ready' },
  codex: { agent: 'codex', state: 'quota-exhausted', detail: 'Codex 额度已用完' },
  antigravity: { agent: 'antigravity', state: 'not-running', detail: 'Antigravity 未运行' },
};

describe('右栏 · 成员状态简表', () => {
  it('每位成员一行，显示状态和额度，点击「成员设置」打开设置', async () => {
    installHubMock({ agentsAvailability: vi.fn(async () => map) } as never);
    const onDetails = vi.fn();
    const { container } = render(<MemberStatus onDetails={onDetails} />);
    await screen.findByText('就绪');
    expect(screen.getByText('成员状态')).toBeTruthy();
    const rows = [...container.querySelectorAll('.member-row')] as HTMLElement[];
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText('Claude')).toBeTruthy();
    expect(rows[0].classList.contains('is-unavailable')).toBe(false);
    expect(within(rows[1]).getByText('额度已用完')).toBeTruthy();
    expect(rows[1].classList.contains('is-unavailable')).toBe(true);
    expect(rows[1].title).toBe('Codex 额度已用完');
    expect(within(rows[2]).getByText('未运行')).toBeTruthy();
    expect(container.querySelectorAll('.quota-pill')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: '成员设置' }));
    expect(onDetails).toHaveBeenCalled();
  });
});
