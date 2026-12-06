import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RemoteDirEntry } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { RemoteBrowser } from './RemoteBrowser';

const dir = (path: string): RemoteDirEntry => ({ name: path.split('/').pop()!, path, isDir: true });
const FS: Record<string, RemoteDirEntry[]> = {
  '/home/me': [dir('/home/me/proj'), dir('/home/me/apps'), { name: 'notes.txt', path: '/home/me/notes.txt', isDir: false }],
  '/home/me/proj': [],
  '/home': [dir('/home/me')],
  '/': [dir('/home'), dir('/srv')],
};

describe('RemoteBrowser 导航', () => {
  it('从主目录开始，只列目录；进入子目录、面包屑、上一级、选择当前目录', async () => {
    const remoteList = vi.fn(async (_h: string, p?: string) => ({ path: p ?? '/home/me', entries: FS[p ?? '/home/me'] ?? [] }));
    installHubMock({ remoteList });
    const onPick = vi.fn();
    render(<RemoteBrowser hostId="devbox" hostLabel="开发机" onClose={vi.fn()} onPick={onPick} />);
    expect(remoteList).toHaveBeenCalledWith('devbox', undefined);
    expect(await screen.findByRole('option', { name: /apps/ })).toBeTruthy();
    // 只列目录，按名称排序
    expect(screen.getAllByRole('option').map((e) => e.textContent)).toEqual(['apps', 'proj']);
    expect(screen.queryByText('notes.txt')).toBeNull();

    fireEvent.click(screen.getByRole('option', { name: /proj/ }));
    await waitFor(() => expect(remoteList).toHaveBeenLastCalledWith('devbox', '/home/me/proj'));
    expect(await screen.findByText(/没有子文件夹/)).toBeTruthy();
    const crumbs = [...document.querySelectorAll('.remote-crumb')].map((e) => e.textContent);
    expect(crumbs).toEqual(['/', 'home', 'me', 'proj']);

    // 面包屑跳到 /home
    fireEvent.click(screen.getByRole('button', { name: 'home' }));
    await waitFor(() => expect(remoteList).toHaveBeenLastCalledWith('devbox', '/home'));
    expect(await screen.findByRole('option', { name: /me/ })).toBeTruthy();
    // 上一级到根目录
    fireEvent.click(screen.getByRole('button', { name: '上一级' }));
    await waitFor(() => expect(remoteList).toHaveBeenLastCalledWith('devbox', '/'));
    expect(await screen.findByRole('option', { name: /srv/ })).toBeTruthy();
    expect((screen.getByRole('button', { name: '上一级' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('option', { name: /srv/ }));
    await waitFor(() => expect(remoteList).toHaveBeenLastCalledWith('devbox', '/srv'));
    await waitFor(() => expect((screen.getByRole('button', { name: '选择此文件夹' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '选择此文件夹' }));
    expect(onPick).toHaveBeenCalledWith('ssh://devbox/srv');
  });

  it('Windows 远程：盘符面包屑，结果形如 ssh://win/D:/proj', async () => {
    const remoteList = vi.fn(async (_h: string, p?: string) =>
      p === 'D:/' ? { path: 'D:/', entries: [dir('D:/proj')] } : { path: p ?? 'C:/Users/me', entries: [] },
    );
    installHubMock({ remoteList });
    const onPick = vi.fn();
    render(<RemoteBrowser hostId="win" hostLabel="Windows 测试机" initialPath="D:/" onClose={vi.fn()} onPick={onPick} />);
    fireEvent.click(await screen.findByRole('option', { name: /proj/ }));
    await waitFor(() => expect(remoteList).toHaveBeenLastCalledWith('win', 'D:/proj'));
    await waitFor(() => expect([...document.querySelectorAll('.remote-crumb')].map((e) => e.textContent)).toEqual(['D:', 'proj']));
    fireEvent.click(screen.getByRole('button', { name: '选择此文件夹' }));
    expect(onPick).toHaveBeenCalledWith('ssh://win/D:/proj');
  });

  it('列目录失败时显示原因；可前往指定路径前往', async () => {
    const remoteList = vi.fn(async (_h: string, p?: string) => {
      if (p === '/nope') throw new Error('ENOENT: no such file or directory');
      return { path: p ?? '/home/me', entries: [] };
    });
    installHubMock({ remoteList });
    render(<RemoteBrowser hostId="devbox" hostLabel="开发机" onClose={vi.fn()} onPick={vi.fn()} />);
    await screen.findByText(/没有子文件夹/);
    fireEvent.click(screen.getByRole('button', { name: '前往指定路径' }));
    const input = screen.getByLabelText('远程文件夹路径');
    fireEvent.change(input, { target: { value: '/nope' } });
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByText(/无法打开文件夹：ENOENT/)).toBeTruthy();
  });
});
