import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { AvailabilityMap, PermissionMode, RemoteStatus, QuotaMap, RewindPreview } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { resetRemoteStore, setLocation } from '../remoteStore';
import { useAvailability } from '../availabilityStore';
import { useQuotaStore } from '../quotaStore';
import { ArtifactCard } from './ArtifactCard';
import { RewindDialog } from './RewindDialog';
import { RemoteConnBanner } from './RemoteConnBanner';
import { Composer } from './Composer';
import { setPermissionMode } from '../agentStore';
import { parseTarget } from './Devices';

const LOCAL: AvailabilityMap = {
  claude: { agent: 'claude', state: 'ready' },
  codex: { agent: 'codex', state: 'ready' },
  antigravity: { agent: 'antigravity', state: 'ready' },
};
const REMOTE: AvailabilityMap = { ...LOCAL, antigravity: { agent: 'antigravity', state: 'not-installed' } };
const REMOTE_QUOTA = { claude: { ok: true, fetchedAt: 1, fiveHour: { usedPercent: 90 } } } as unknown as QuotaMap;

describe('运行位置：可用性与额度', () => {
  beforeEach(() => {
    const devbox: RemoteStatus = { hostId: 'devbox', state: 'connected', availability: REMOTE, quota: REMOTE_QUOTA };
    installHubMock({
      agentsAvailability: vi.fn(async () => LOCAL),
      agentQuota: vi.fn(async () => ({}) as QuotaMap),
      remoteStatus: vi.fn(async () => [devbox]),
    });
    resetRemoteStore({ statuses: { devbox } });
  });

  it('本机取本机检测；远程取 RemoteStatus.availability / quota；未连接的设备为未知', async () => {
    const { result } = renderHook(() => ({ a: useAvailability(), q: useQuotaStore() }));
    await waitFor(() => expect(result.current.a.map).toBe(LOCAL));
    act(() => setLocation('devbox'));
    expect(result.current.a.map).toBe(REMOTE);
    expect(result.current.q.quota).toBe(REMOTE_QUOTA);
    act(() => setLocation('nas'));
    expect(result.current.a.map).toBeNull();
    act(() => setLocation('local'));
    expect(result.current.a.map).toBe(LOCAL);
  });
});

describe('产物卡片（远程）', () => {
  it('localhost 地址先 remoteForward 再 openUrl；文件文案改为下载并打开 / 在 VS Code 中打开', async () => {
    const hub = installHubMock({
      remoteForward: vi.fn(async () => 'http://127.0.0.1:53111/'),
      openUrl: vi.fn(async () => undefined),
      revealPath: vi.fn(async () => undefined),
    });
    render(
      <ArtifactCard
        workspace="ssh://devbox/home/me/app"
        report={{ run: [{ label: '开发服务器', url: 'http://localhost:5173/' }, { label: '文档', url: 'https://example.com/' }], packages: [{ path: 'dist/app.tar.gz' }], files: [{ path: 'src/main.ts' }] }}
        changes={[{ path: 'src/main.ts', status: 'modified' }]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /localhost:5173/ }));
    await waitFor(() => expect(hub.openUrl).toHaveBeenCalledWith('http://127.0.0.1:53111/'));
    expect(hub.remoteForward).toHaveBeenCalledWith('devbox', 'http://localhost:5173/');
    fireEvent.click(screen.getByRole('button', { name: /example.com/ }));
    await waitFor(() => expect(hub.openUrl).toHaveBeenLastCalledWith('https://example.com/'));
    expect(hub.remoteForward).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('在 VS Code 中打开').length).toBe(2);
    expect(screen.queryByText('在文件夹中显示')).toBeNull();
    expect(screen.getByTitle('下载到此计算机并打开 src/main.ts')).toBeTruthy();
  });

  it('本机工作区保持原文案，不转发', async () => {
    const hub = installHubMock({ remoteForward: vi.fn(), openUrl: vi.fn(async () => undefined) });
    render(<ArtifactCard workspace="/Users/me/app" report={{ run: [{ label: '开发服务器', url: 'http://localhost:5173/' }], packages: [{ path: 'dist/a.dmg' }], files: [] }} changes={[]} />);
    fireEvent.click(screen.getByRole('button', { name: /localhost:5173/ }));
    await waitFor(() => expect(hub.openUrl).toHaveBeenCalledWith('http://localhost:5173/'));
    expect(hub.remoteForward).not.toHaveBeenCalled();
    expect(screen.getByText('在文件夹中显示')).toBeTruthy();
  });
});

describe('RewindDialog（远程工作区）', () => {
  it('隐藏“同时恢复文件”并说明；提交时 restoreFiles 为 false', async () => {
    const preview: RewindPreview = {
      droppedTurns: 1,
      droppedMessages: 1,
      contextChanges: [],
      files: [],
      filesRestorable: false,
      filesReason: '新分支将使用远程工作区当前的文件',
      conflicts: [],
      irreversible: [],
    };
    const hub = installHubMock({ chatRewindPreview: vi.fn(async () => preview), chatFork: vi.fn(async () => 'new') });
    render(<RewindDialog remote request={{ runId: 'r', mode: 'branch', turn: 1, keepTurns: 1 }} onClose={vi.fn()} onForked={vi.fn()} />);
    expect(await screen.findByText(/新分支将使用远程工作区当前的文件/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '创建分支' }));
    await waitFor(() => expect(hub.chatFork).toHaveBeenCalledWith('r', expect.objectContaining({ restoreFiles: false })));
  });
});

describe('连接状态横幅', () => {
  it('重连中不显示按钮；连接中断提供重新连接', () => {
    const onReconnect = vi.fn();
    const { rerender } = render(<RemoteConnBanner label="开发机" state="reconnecting" running onReconnect={onReconnect} />);
    expect(screen.getByText(/正在重新连接 开发机…/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新连接' })).toBeNull();
    rerender(<RemoteConnBanner label="开发机" state="error" detail="超过 10 分钟未连上" onReconnect={onReconnect} />);
    expect(screen.getByText(/连接中断：超过 10 分钟未连上/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    expect(onReconnect).toHaveBeenCalled();
  });
});

describe('Composer（远程 + 完全访问）', () => {
  it('提示 Agent 将在设备上直接执行命令，无需确认。', async () => {
    installHubMock({ setPermissionMode: vi.fn(async (m: PermissionMode) => m) });
    await act(() => setPermissionMode('full'));
    render(<Composer workspace="ssh://devbox/home/me/app" workspaceLocked={false} recentWorkspaces={[]} placeholder="描述需求" busy={false} remoteLabel="开发机" onSend={vi.fn()} />);
    expect(screen.getByRole('textbox').getAttribute('placeholder')).toBe('完全访问。Agent 将在 开发机 上直接执行命令，无需确认。');
    expect(screen.getByText('命令无需确认')).toBeTruthy();
    // 项目芯片显示远程文件夹名，悬停为远程路径
    expect(screen.getByRole('button', { name: /app/ }).getAttribute('title')).toBe('/home/me/app');
  });
});

describe('添加设备：地址解析', () => {
  it('user@host、host:port、别名、端口校验', () => {
    expect(parseTarget('me@10.0.0.2', '')).toEqual({ target: 'me@10.0.0.2', port: undefined });
    expect(parseTarget('me@devbox:2222', '')).toEqual({ target: 'me@devbox', port: 2222 });
    expect(parseTarget('devbox', '2200')).toEqual({ target: 'devbox', port: 2200 });
    expect(parseTarget('ssh://me@devbox', '22')).toEqual({ target: 'me@devbox', port: undefined });
    expect(parseTarget('', '')).toHaveProperty('error');
    expect(parseTarget('me@devbox', '70000')).toHaveProperty('error');
    expect(parseTarget('me @devbox', '')).toHaveProperty('error');
  });
});
