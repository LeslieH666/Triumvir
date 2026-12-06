import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RemoteCheck, RemoteStatus } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { getRemoteState, resetRemoteStore } from '../remoteStore';
import { ConnectWizard } from './ConnectWizard';

const FP = 'SHA256:abcDEF123+/xyz';

function setup(overrides: Record<string, unknown> = {}) {
  let push: (s: RemoteStatus) => void = () => undefined;
  const hub = installHubMock({
    onRemoteStatus: vi.fn((cb: (s: RemoteStatus) => void) => {
      push = cb;
      return () => undefined;
    }),
    remoteConnect: vi.fn(async () => ({ hostId: 'devbox', state: 'needs-trust', fingerprint: FP }) as RemoteStatus),
    remoteTrust: vi.fn(async () => ({ hostId: 'devbox', state: 'deploying', detail: '正在安装依赖（npm install）' }) as RemoteStatus),
    remoteCheck: vi.fn(async () => [] as RemoteCheck[]),
    remoteDisconnect: vi.fn(async () => undefined),
    remoteOpenTerminal: vi.fn(async () => undefined),
    ...overrides,
  });
  resetRemoteStore({ hosts: [{ id: 'devbox', label: '开发机', target: 'me@devbox', source: 'ssh-config' }] });
  return { hub, push: (s: RemoteStatus) => act(() => push(s)) };
}

const stepClass = (label: string): string => screen.getByText(label).closest('li')!.className;

describe('ConnectWizard 状态流转', () => {
  beforeEach(() => resetRemoteStore());

  it('connecting → needs-trust（显示指纹，确认后 remoteTrust）→ deploying → connected', async () => {
    const { hub, push } = setup();
    const onConnected = vi.fn();
    render(<ConnectWizard hostId="devbox" onClose={vi.fn()} onConnected={onConnected} />);
    expect(screen.getByText('连接 开发机')).toBeTruthy();
    expect(hub.remoteConnect).toHaveBeenCalledWith('devbox');
    // 需要确认指纹
    expect(await screen.findByText(FP)).toBeTruthy();
    expect(screen.getByText(/首次连接这台设备/)).toBeTruthy();
    expect(stepClass('建立 SSH 连接')).toContain('is-done');
    expect(stepClass('核对主机指纹')).toContain('is-active');
    fireEvent.click(screen.getByRole('button', { name: '信任并继续' }));
    expect(hub.remoteTrust).toHaveBeenCalledWith('devbox', FP);
    // 部署进度
    expect((await screen.findAllByText(/正在安装依赖/)).length).toBeGreaterThan(0);
    expect(stepClass('部署远程组件')).toContain('is-active');
    expect(getRemoteState().statuses.devbox.state).toBe('deploying');
    // 部署后后端再进入 connecting（建立通道）：步骤不倒退，显示当前说明
    push({ hostId: 'devbox', state: 'connecting', detail: '正在启动远程组件并建立 SSH 通道' });
    expect(stepClass('部署远程组件')).toContain('is-active');
    expect(stepClass('建立 SSH 连接')).toContain('is-done');
    expect(screen.getByText('正在启动远程组件并建立 SSH 通道')).toBeTruthy();
    // 推送：连接成功
    push({
      hostId: 'devbox',
      state: 'connected',
      platform: 'linux',
      hostVersion: '0.3.0',
      availability: {
        claude: { agent: 'claude', state: 'ready' },
        codex: { agent: 'codex', state: 'ready' },
        antigravity: { agent: 'antigravity', state: 'not-installed' },
      },
    });
    expect(screen.getByText(/已连接 · Linux · triumvir-host 0.3.0/)).toBeTruthy();
    expect(screen.getByText(/Gemini 未安装/)).toBeTruthy();
    expect(stepClass('连接就绪')).toContain('is-done');
    // 其他设备的推送不影响
    push({ hostId: 'other', state: 'error', detail: 'x' });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(onConnected).toHaveBeenCalledWith('devbox');
  });

  it('失败时逐项检测并显示通过 / 失败与说明；可重试', async () => {
    const checks: RemoteCheck[] = [
      { id: 'ssh', ok: true, detail: '已连接 me@devbox' },
      { id: 'platform', ok: true, detail: 'Linux x86_64' },
      { id: 'node', ok: false, detail: '未找到 Node.js，请安装 Node 20 或更高版本' },
      { id: 'disk', ok: false, detail: '可用空间 120MB，至少需要 500MB' },
    ];
    const { hub } = setup({
      remoteConnect: vi.fn(async () => ({ hostId: 'devbox', state: 'error', detail: '部署失败' }) as RemoteStatus),
      remoteCheck: vi.fn(async () => checks),
    });
    render(<ConnectWizard hostId="devbox" onClose={vi.fn()} onConnected={vi.fn()} />);
    expect(await screen.findByText(/连接失败：部署失败/)).toBeTruthy();
    await waitFor(() => expect(hub.remoteCheck).toHaveBeenCalledWith('devbox'));
    const node = (await screen.findByText('Node.js 20 或更高版本')).closest('li')!;
    expect(node.className).toContain('is-fail');
    expect(node.textContent).toContain('未找到 Node.js');
    expect(screen.getByText('SSH 连接').closest('li')!.className).toContain('is-ok');
    expect(screen.getByText('磁盘空间').closest('li')!.textContent).toContain('120MB');
    expect(stepClass('建立 SSH 连接')).toContain('is-failed');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(hub.remoteConnect).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hub.remoteCheck).toHaveBeenCalledTimes(2));
  });

  it('remoteConnect 抛错时也逐项检测', async () => {
    const { hub } = setup({
      remoteConnect: vi.fn(async () => {
        throw new Error("Error invoking remote method 'remote:connect': Error: Host key verification failed");
      }),
      remoteCheck: vi.fn(async () => [{ id: 'ssh', ok: false, detail: '无法连接：Connection refused' }]),
    });
    render(<ConnectWizard hostId="devbox" onClose={vi.fn()} onConnected={vi.fn()} />);
    expect(await screen.findByText('连接失败：Host key verification failed')).toBeTruthy();
    expect(await screen.findByText(/Connection refused/)).toBeTruthy();
    expect(hub.remoteCheck).toHaveBeenCalledTimes(1);
  });

  it('远程 Claude / Codex 未登录：提供「打开 SSH 终端」', async () => {
    const { hub } = setup({
      remoteConnect: vi.fn(
        async () =>
          ({
            hostId: 'devbox',
            state: 'connected',
            availability: {
              claude: { agent: 'claude', state: 'not-logged-in' },
              codex: { agent: 'codex', state: 'ready' },
              antigravity: { agent: 'antigravity', state: 'not-installed' },
            },
          }) as RemoteStatus,
      ),
    });
    render(<ConnectWizard hostId="devbox" onClose={vi.fn()} onConnected={vi.fn()} />);
    expect(await screen.findByText(/请在 SSH 终端检查 Claude 的登录状态/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '打开 SSH 终端' }));
    expect(hub.remoteOpenTerminal).toHaveBeenCalledWith('devbox');
  });

  it('确认指纹时取消：断开并关闭', async () => {
    const { hub } = setup();
    const onClose = vi.fn();
    render(<ConnectWizard hostId="devbox" onClose={onClose} onConnected={vi.fn()} />);
    await screen.findByText(FP);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(hub.remoteDisconnect).toHaveBeenCalledWith('devbox');
    expect(onClose).toHaveBeenCalled();
  });
});
