import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AgentHealth, AvailabilityMap, RemoteHost, RemoteStatus } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import type { HubApi } from '../test/hubTypes';
import { resetRemoteStore, setLocation } from '../remoteStore';
import { AgentPanel, stateText } from './AgentPanel';

const missing = (id: 'claude' | 'codex'): AgentHealth => ({ id, installed: false, loggedIn: false, label: '未安装', detail: '已查找 PATH 与常见安装位置' });
const readyMap: AvailabilityMap = {
  claude: { agent: 'claude', state: 'ready' },
  codex: { agent: 'codex', state: 'ready' },
  antigravity: { agent: 'antigravity', state: 'not-installed', detail: '远程无界面服务器不支持 Gemini' },
};
const HOST = { id: 'h1', label: '构建机' } as RemoteHost;

function setup(overrides: Record<string, unknown> = {}): HubApi {
  return installHubMock({
    appInfo: vi.fn(async () => ({ mcpUrl: '' })),
    getCliPaths: vi.fn(async () => ({})),
    setCliPath: vi.fn(async () => ({ ok: true, version: '2.1.0' })),
    pickCliPath: vi.fn(async () => '/Users/me/bin/claude'),
    agentsHealth: vi.fn(async () => [missing('claude'), missing('codex')]),
    ...overrides,
  } as unknown as Partial<HubApi>);
}
const fn = (hub: HubApi, name: string): ReturnType<typeof vi.fn> => (hub as unknown as Record<string, ReturnType<typeof vi.fn>>)[name];

beforeEach(() => resetRemoteStore());

describe('本机健康状态读取失败', () => {
  it('显示“状态获取失败”和重试；重试成功后显示卡片', async () => {
    const agentsHealth = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc timeout'))
      .mockResolvedValue([{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binSource: 'path' }]);
    setup({ agentsHealth });
    render(<AgentPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('状态获取失败');
    expect(screen.queryByText('Claude')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('v2.1.0 · 系统路径')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('刷新失败时清掉旧卡片，不显示过时的状态', async () => {
    const agentsHealth = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binSource: 'path' }])
      .mockRejectedValue(new Error('boom'));
    setup({ agentsHealth });
    render(<AgentPanel />);
    expect(await screen.findByText('v2.1.0 · 系统路径')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('v2.1.0 · 系统路径')).toBeNull();
  });
});

describe('远程运行位置', () => {
  const remoteSetup = (status: RemoteStatus): HubApi => {
    const hub = setup({ remoteHosts: vi.fn(async () => [HOST]), remoteStatus: vi.fn(async () => [status]) });
    resetRemoteStore({ hosts: [HOST], statuses: { h1: status }, location: 'h1' });
    return hub;
  };

  it('按远程设备的可用性显示：远端就绪时不显示本机的“未安装”和安装引导，也不读本机健康', async () => {
    const hub = remoteSetup({ hostId: 'h1', state: 'connected', availability: readyMap });
    render(<AgentPanel />);
    const claudeCard = (await screen.findByText('Claude')).closest('.agent-card') as HTMLElement;
    expect(within(claudeCard).getByText('就绪')).toBeTruthy();
    expect(screen.queryByText(/install\.sh|选择已有路径/)).toBeNull();
    // Gemini 的“未安装”来自远程设备自己的可用性
    const geminiCard = screen.getByText('Gemini').closest('.agent-card') as HTMLElement;
    expect(within(geminiCard).getByText('未安装')).toBeTruthy();
    expect(fn(hub, 'agentsHealth')).not.toHaveBeenCalled();
    // 手动刷新也不探测本机
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(fn(hub, 'remoteStatus')).toHaveBeenCalledWith('h1'));
    expect(fn(hub, 'agentsHealth')).not.toHaveBeenCalled();
  });

  it('未连接时状态为“未知”，并显示连接状态说明', async () => {
    remoteSetup({ hostId: 'h1', state: 'disconnected' });
    render(<AgentPanel />);
    expect(await screen.findByText(/暂时无法读取远程的状态与额度/)).toBeTruthy();
    expect(screen.getAllByText('未知')).toHaveLength(3);
    expect(screen.queryByText('未安装')).toBeNull();
  });

  it('从远程切回本机时读取本机状态', async () => {
    const hub = remoteSetup({ hostId: 'h1', state: 'connected', availability: readyMap });
    render(<AgentPanel />);
    await screen.findByText('Claude');
    expect(fn(hub, 'agentsHealth')).not.toHaveBeenCalled();
    setLocation('local');
    expect(await screen.findAllByText('选择已有路径…')).toHaveLength(2);
    expect(fn(hub, 'agentsHealth')).toHaveBeenCalled();
  });

  it('stateText：远程就绪显示“就绪”，不回退到本机标签', () => {
    expect(stateText({ agent: 'claude', state: 'ready' }, missing('claude'), true)).toBe('就绪');
    expect(stateText(undefined, missing('claude'), true)).toBe('未知');
    expect(stateText(undefined, missing('claude'), false)).toBe('未安装');
  });
});

describe('保存路径后刷新模型列表', () => {
  it('选择路径成功后强制重新读取模型', async () => {
    const hub = setup();
    render(<AgentPanel />);
    fireEvent.click((await screen.findAllByRole('button', { name: '选择已有路径…' }))[0]);
    await waitFor(() => expect(fn(hub, 'agentModels')).toHaveBeenCalledWith(true));
  });

  it('恢复自动检测后也重新读取模型', async () => {
    const hub = setup({
      agentsHealth: vi.fn(async () => [{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binSource: 'custom', binPath: '/x/claude' }]),
      getCliPaths: vi.fn(async () => ({ claude: '/x/claude' })),
    });
    render(<AgentPanel />);
    fireEvent.click(await screen.findByRole('button', { name: '恢复自动检测' }));
    await waitFor(() => expect(fn(hub, 'setCliPath')).toHaveBeenCalledWith('claude', null));
    await waitFor(() => expect(fn(hub, 'agentModels')).toHaveBeenCalledWith(true));
  });

  it('选择路径失败时不刷新模型', async () => {
    const hub = setup({ setCliPath: vi.fn(async () => ({ ok: false, error: '不是 Claude Code' })) });
    render(<AgentPanel />);
    fireEvent.click((await screen.findAllByRole('button', { name: '选择已有路径…' }))[0]);
    expect((await screen.findByRole('alert')).textContent).toBe('不是 Claude Code');
    expect(fn(hub, 'agentModels')).not.toHaveBeenCalledWith(true);
  });
});
