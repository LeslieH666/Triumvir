import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { RunSummary } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { HistorySidebar } from './HistorySidebar';
import { resetRemoteStore } from '../remoteStore';

const run = (id: string, p: Partial<RunSummary> = {}): RunSummary => ({
  id,
  kind: 'chat',
  title: `对话${id}`,
  workflowName: '对话',
  status: 'done',
  startedAt: 0,
  updatedAt: Date.now(),
  agents: ['claude'],
  workspace: '/ws/proj',
  ...p,
});

const base = {
  activeId: null,
  onSelect: vi.fn(),
  onNew: vi.fn(),
  onNewProject: vi.fn(),
  projects: [],
  onRemoveProject: vi.fn(),
  onRename: vi.fn(),
};

const titles = (): string[] => [...document.querySelectorAll('.history-item .history-title')].map((e) => e.textContent ?? '');

describe('HistorySidebar（分支与生命周期）', () => {
  beforeEach(() => {
    installHubMock({ trashList: vi.fn(async () => []) });
  });

  it('分支缩进在父对话下；闲置 / 归档折叠到“较早”', () => {
    const runs = [run('B', { parentRunId: 'A', branchLabel: '分支 2', forkedAtTurn: 2 }), run('A'), run('Old', { lifecycle: 'idle' }), run('Arc', { lifecycle: 'archived' })];
    render(<HistorySidebar {...base} runs={runs} onDelete={vi.fn()} />);
    expect(titles()).toEqual(['对话A', '对话B']);
    const branch = screen.getByText('对话B').closest('.history-item')!;
    expect(branch.className).toContain('is-branch');
    expect(branch.textContent).toContain('分支 2 · 第 2 轮后创建');
    fireEvent.click(screen.getByRole('button', { name: /较早（2）/ }));
    expect(titles()).toEqual(['对话A', '对话B', '对话Old', '对话Arc']);
    expect(screen.getByText('已归档')).toBeTruthy();
  });

  it('归档对话可恢复；失效项目可重新定位', () => {
    const onUnarchive = vi.fn();
    const onRelocate = vi.fn();
    const runs = [run('Arc', { lifecycle: 'archived' }), run('G', { lifecycle: 'missing', workspace: '/ws/moved' })];
    render(<HistorySidebar {...base} activeId="Arc" runs={runs} onDelete={vi.fn()} onUnarchive={onUnarchive} onRelocate={onRelocate} />);
    fireEvent.click(within(screen.getByText('对话Arc').closest('.history-item') as HTMLElement).getByLabelText('恢复对话'));
    expect(onUnarchive).toHaveBeenCalledWith('Arc');
    expect(screen.getByText('找不到项目文件夹')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新定位' }));
    expect(onRelocate).toHaveBeenCalledWith('/ws/moved');
  });

  it('删除有分支的对话时询问是否一起删除', () => {
    const onDelete = vi.fn();
    const runs = [run('A'), run('B', { parentRunId: 'A' }), run('C', { parentRunId: 'B' })];
    render(<HistorySidebar {...base} runs={runs} onDelete={onDelete} />);
    fireEvent.click(within(screen.getByText('对话A').closest('.history-item') as HTMLElement).getByLabelText('删除'));
    expect(screen.getByText(/此对话有 2 个分支/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '只删除此对话' }));
    expect(onDelete).toHaveBeenLastCalledWith('A', false);
    fireEvent.click(within(screen.getByText('对话A').closest('.history-item') as HTMLElement).getByLabelText('删除'));
    fireEvent.click(screen.getByRole('button', { name: '连同 2 个分支一起删除' }));
    expect(onDelete).toHaveBeenLastCalledWith('A', true);
  });

  it('回收站：列表、恢复、彻底删除', async () => {
    const item = { id: 't1', kind: 'run' as const, title: '旧对话', deletedAt: Date.now(), expiresAt: Date.now() + 3 * 86_400_000 };
    const hub = installHubMock({
      trashList: vi.fn(async () => [item]),
      trashRestore: vi.fn(async () => undefined),
      trashPurge: vi.fn(async () => undefined),
    });
    render(<HistorySidebar {...base} runs={[]} onDelete={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /回收站/ }));
    expect(await screen.findByText('旧对话')).toBeTruthy();
    expect(screen.getByText(/3 天后清除/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    expect(hub.trashRestore).toHaveBeenCalledWith('t1');
    fireEvent.click(await screen.findByRole('button', { name: '彻底删除' }));
    expect(hub.trashPurge).toHaveBeenCalledWith('t1');
  });

  describe('按设备 → 项目分组', () => {
    const devices = (): string[] => [...document.querySelectorAll('.history-device-name')].map((e) => e.textContent ?? '');
    const projectsIn = (el: Element): string[] => [...el.querySelectorAll('.history-project-name')].map((e) => e.textContent ?? '');

    it('只有本机时不显示设备层', () => {
      resetRemoteStore();
      render(<HistorySidebar {...base} runs={[run('A'), run('B', { workspace: '/ws/other' })]} onDelete={vi.fn()} />);
      expect(devices()).toEqual([]);
      expect(projectsIn(document.body)).toEqual(['proj', 'other']);
    });

    it('本机在前；远程按设备分组，旧记录缺省 host 视为本机；保留分支树', () => {
      resetRemoteStore({
        hosts: [{ id: 'devbox', label: '开发机', target: 'me@devbox', source: 'ssh-config' }],
        statuses: { devbox: { hostId: 'devbox', state: 'reconnecting' } },
      });
      const runs = [
        run('R1', { host: 'devbox', workspace: 'ssh://devbox/home/me/api' }),
        run('W1', { workspace: 'ssh://win/D:/proj' }),
        run('R2', { host: 'devbox', workspace: 'ssh://devbox/home/me/api', parentRunId: 'R1', branchLabel: '分支 2' }),
        run('L1'),
      ];
      render(<HistorySidebar {...base} runs={runs} projects={['ssh://devbox/srv/site']} onDelete={vi.fn()} />);
      expect(devices()).toEqual(['此计算机', '开发机', 'win']);
      const [local, devbox, win] = [...document.querySelectorAll('.history-device')];
      expect(projectsIn(local)).toEqual(['proj']);
      expect(projectsIn(devbox)).toEqual(['site', 'api']);
      expect(projectsIn(win)).toEqual(['proj']);
      expect(devbox.querySelector('.history-device-head')!.getAttribute('title')).toContain('重连中');
      // 分支仍缩进在父对话下
      expect([...devbox.querySelectorAll('.history-title')].map((e) => e.textContent)).toEqual(['对话R1', '对话R2']);
      expect(screen.getByText('对话R2').closest('.history-item')!.className).toContain('is-branch');
      // 折叠设备
      fireEvent.click(within(devbox as HTMLElement).getByRole('button', { name: /开发机/ }));
      expect(screen.queryByText('对话R1')).toBeNull();
    });

    it('只有远程记录时本机层显示“暂无项目”', () => {
      resetRemoteStore();
      render(<HistorySidebar {...base} runs={[run('R', { host: 'devbox', workspace: 'ssh://devbox/home/me/api' })]} onDelete={vi.fn()} />);
      expect(devices()).toEqual(['此计算机', 'devbox']);
      expect(screen.getByText('暂无项目')).toBeTruthy();
    });
  });
});
