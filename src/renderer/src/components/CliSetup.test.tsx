import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installHubMock } from '../test/hubMock';
import type { HubApi } from '../test/hubTypes';
import type { AgentHealth } from '@shared/types';
import { availabilityReason } from '../availabilityStore';
import { AgentPanel } from './AgentPanel';
import { CliSetup, installCommands } from './CliSetup';

const missing = (id: 'claude' | 'codex'): AgentHealth => ({ id, installed: false, loggedIn: false, label: '未安装', detail: '已查找 PATH 与常见安装位置' });

function setup(overrides: Partial<Record<string, unknown>> = {}): HubApi {
  return installHubMock({
    setCliPath: vi.fn(async () => ({ ok: true, version: '2.1.0' })),
    pickCliPath: vi.fn(async () => '/Users/me/bin/claude'),
    getCliPaths: vi.fn(async () => ({})),
    ...overrides,
  } as unknown as Partial<HubApi>);
}

describe('CLI 未安装', () => {
  it('macOS：Claude 显示 curl 安装命令，可复制', async () => {
    setup({ platform: 'darwin' });
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<CliSetup health={missing('claude')} agent="claude" onChanged={() => undefined} />);
    expect(screen.getByText('curl -fsSL https://claude.ai/install.sh | bash')).toBeTruthy();
    expect(screen.getByText('npm install -g @anthropic-ai/claude-code')).toBeTruthy();
    expect(screen.queryByText(/install\.ps1/)).toBeNull();
    expect(screen.getByText('通常会自动识别 Claude 桌面版自带的工具。')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '复制' })[0]);
    expect(writeText).toHaveBeenCalledWith('curl -fsSL https://claude.ai/install.sh | bash');
  });

  it('Windows：Claude 显示 PowerShell 安装命令；Codex 不显示 brew', () => {
    setup({ platform: 'win32' });
    render(<CliSetup health={missing('claude')} agent="claude" onChanged={() => undefined} />);
    expect(screen.getByText('irm https://claude.ai/install.ps1 | iex')).toBeTruthy();
    expect(screen.queryByText(/install\.sh/)).toBeNull();
    expect(installCommands('codex', 'win32')).toEqual(['npm install -g @openai/codex']);
    expect(installCommands('codex', 'darwin')).toContain('brew install codex');
  });

  it('选择路径成功：保存并刷新状态', async () => {
    const hub = setup();
    const onChanged = vi.fn();
    render(<CliSetup health={missing('claude')} agent="claude" onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: '选择已有路径…' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect((hub as unknown as { pickCliPath: unknown }).pickCliPath).toHaveBeenCalledWith('claude');
    expect((hub as unknown as { setCliPath: unknown }).setCliPath).toHaveBeenCalledWith('claude', '/Users/me/bin/claude');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('选择路径失败：显示返回的错误，不刷新', async () => {
    setup({ setCliPath: vi.fn(async () => ({ ok: false, error: '无法执行 --version' })) });
    const onChanged = vi.fn();
    render(<CliSetup health={missing('codex')} agent="codex" onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: '选择已有路径…' }));
    expect((await screen.findByRole('alert')).textContent).toBe('无法执行 --version');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('取消选择时不保存', async () => {
    const hub = setup({ pickCliPath: vi.fn(async () => null) });
    render(<CliSetup health={missing('codex')} agent="codex" onChanged={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: '选择已有路径…' }));
    await waitFor(() => expect((hub as unknown as { pickCliPath: ReturnType<typeof vi.fn> }).pickCliPath).toHaveBeenCalled());
    expect((hub as unknown as { setCliPath: ReturnType<typeof vi.fn> }).setCliPath).not.toHaveBeenCalled();
  });
});

describe('CLI 已安装', () => {
  it('显示版本与来源，完整路径在悬停提示里；没有自定义路径时不显示恢复', () => {
    setup();
    const path = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
    render(
      <CliSetup
        health={{ id: 'codex', installed: true, loggedIn: true, version: '0.50.0', binPath: path, binSource: 'desktop-app' }}
        agent="codex"
        onChanged={() => undefined}
      />,
    );
    const info = screen.getByText('v0.50.0 · 来自桌面版');
    expect(info.getAttribute('title')).toBe(path);
    expect(screen.getByRole('button', { name: '更改路径' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '恢复自动检测' })).toBeNull();
    expect(screen.queryByText(/curl|npm install/)).toBeNull();
  });

  it('Claude 桌面版和系统路径的来源文字', () => {
    setup();
    const { rerender } = render(
      <CliSetup health={{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binSource: 'desktop-app' }} agent="claude" onChanged={() => undefined} />,
    );
    expect(screen.getByText('v2.1.0 · 来自 Claude 桌面版')).toBeTruthy();
    rerender(<CliSetup health={{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binSource: 'path' }} agent="claude" onChanged={() => undefined} />);
    expect(screen.getByText('v2.1.0 · 系统路径')).toBeTruthy();
  });

  it('有自定义路径时可恢复自动检测：setCliPath(agent, null)', async () => {
    const hub = setup();
    const onChanged = vi.fn();
    render(
      <CliSetup
        health={{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binPath: 'C:\\tools\\claude.exe', binSource: 'custom' }}
        agent="claude"
        customPath="C:\\tools\\claude.exe"
        onChanged={onChanged}
      />,
    );
    expect(screen.getByText('v2.1.0 · 自定义路径')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复自动检测' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect((hub as unknown as { setCliPath: unknown }).setCliPath).toHaveBeenCalledWith('claude', null);
  });
});

describe('AgentPanel 集成', () => {
  it('未安装的 Claude 卡片显示安装区块，选择路径成功后重新读取状态', async () => {
    const agentsHealth = vi
      .fn()
      .mockResolvedValueOnce([missing('claude')])
      .mockResolvedValue([{ id: 'claude', installed: true, loggedIn: true, version: '2.1.0', binSource: 'custom', binPath: '/Users/me/bin/claude' }]);
    const getCliPaths = vi.fn().mockResolvedValueOnce({}).mockResolvedValue({ claude: '/Users/me/bin/claude' });
    setup({ agentsHealth, getCliPaths, appInfo: vi.fn(async () => ({ mcpUrl: '' })) });
    render(<AgentPanel />);
    expect(await screen.findByText('curl -fsSL https://claude.ai/install.sh | bash')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '选择已有路径…' }));
    expect(await screen.findByText('v2.1.0 · 自定义路径')).toBeTruthy();
    expect(screen.getByRole('button', { name: '恢复自动检测' })).toBeTruthy();
    expect(screen.queryByText(/install\.sh/)).toBeNull();
  });
});

describe('未安装时的原因文字', () => {
  it('不使用“查找过哪些位置”的说明，统一为“Claude 未安装”', () => {
    expect(availabilityReason({ agent: 'claude', state: 'not-installed', detail: '已查找 PATH 与常见安装位置' })).toBe('Claude 未安装');
    expect(availabilityReason({ agent: 'codex', state: 'not-installed' })).toBe('Codex 未安装');
    expect(availabilityReason({ agent: 'codex', state: 'not-installed', detail: 'Codex 未安装（已查找 PATH）' })).toBe('Codex 未安装');
    expect(availabilityReason({ agent: 'claude', state: 'not-logged-in', detail: '未登录，请运行 claude auth login' })).toBe('未登录，请运行 claude auth login');
  });
});
