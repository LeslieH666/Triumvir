import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RemoteHost, RemoteHostUsage, RemoteStatus } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { resetRemoteStore } from '../remoteStore';
import { DeviceManager } from './DeviceManager';
import { DevicePanel } from './Devices';
import { DevicePicker } from './DevicePicker';
import { AgentHeader, UserMessage } from './ChatView';

const hosts: RemoteHost[] = [
  { id: 'devbox', label: '开发机', target: 'me@devbox', source: 'ssh-config', fingerprint: 'SHA256:abc' },
  { id: 'nas', label: 'NAS', target: 'admin@192.168.1.8', port: 2222, source: 'manual' },
  { id: 'old', label: '旧构建机', target: 'build-01', source: 'ssh-config', hidden: true },
];
const statuses: Record<string, RemoteStatus> = { devbox: { hostId: 'devbox', state: 'connected' } };
const usage = (hostId: string, runs = 0, activeRuns = 0): RemoteHostUsage => ({ hostId, runs, activeRuns, workspaces: runs ? ['/srv/app'] : [] });

const noop = (): void => undefined;

describe('隐藏的设备', () => {
  beforeEach(() => {
    installHubMock();
    resetRemoteStore();
  });

  it('侧栏设备面板不显示 hidden 设备，并提供管理入口', () => {
    const onManage = vi.fn();
    render(<DevicePanel hosts={hosts} statuses={statuses} onAdd={noop} onConnect={noop} onManage={onManage} />);
    expect(screen.getByText('开发机')).toBeTruthy();
    expect(screen.queryByText('旧构建机')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    expect(onManage).toHaveBeenCalled();
  });

  it('运行位置菜单不显示 hidden 设备', () => {
    render(<DevicePicker value="local" defaultOpen hosts={hosts} statuses={statuses} />);
    expect(screen.getByRole('menuitem', { name: /开发机/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /旧构建机/ })).toBeNull();
  });

  it('设备管理默认不列出 hidden 设备，展开后可取消隐藏', async () => {
    const hub = installHubMock({ remoteSetHidden: vi.fn(async () => undefined), remoteUsage: vi.fn(async (id: string) => usage(id)) } as never);
    render(<DeviceManager hosts={hosts} statuses={statuses} onClose={noop} onAdd={noop} onConnect={noop} />);
    const list = screen.getByRole('navigation', { name: '设备列表' });
    expect(within(list).queryByText('旧构建机')).toBeNull();
    fireEvent.click(within(list).getByText('显示已隐藏的设备（1）'));
    fireEvent.click(within(list).getByText('旧构建机'));
    fireEvent.click(screen.getByRole('button', { name: '取消隐藏' }));
    await waitFor(() => expect(hub.remoteSetHidden).toHaveBeenCalledWith('old', false));
  });
});

describe('设备管理：详情', () => {
  beforeEach(() => resetRemoteStore());

  it('ssh-config 设备的地址只读，手动设备可编辑地址和端口', async () => {
    const hub = installHubMock({
      remoteUsage: vi.fn(async (id: string) => usage(id)),
      remoteUpdateHost: vi.fn(async (id: string) => hosts.find((h) => h.id === id)!),
    } as never);
    render(<DeviceManager hosts={hosts} statuses={statuses} onClose={noop} onAdd={noop} onConnect={noop} />);
    expect(screen.getByLabelText('SSH 地址（只读）').textContent).toBe('me@devbox');
    expect(screen.getByText(/请在 ~\/\.ssh\/config 中修改/)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'SSH 地址' })).toBeNull();
    expect(screen.getByText('SHA256:abc')).toBeTruthy();

    fireEvent.click(screen.getByText('NAS'));
    const addr = screen.getByRole('textbox', { name: 'SSH 地址' }) as HTMLInputElement;
    expect(addr.value).toBe('admin@192.168.1.8');
    expect((screen.getByRole('textbox', { name: '端口' }) as HTMLInputElement).value).toBe('2222');
    fireEvent.change(screen.getByRole('textbox', { name: '端口' }), { target: { value: '' } });
    fireEvent.change(addr, { target: { value: 'admin@10.0.0.8' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(hub.remoteUpdateHost).toHaveBeenCalledWith('nas', { target: 'admin@10.0.0.8', port: null }));
  });

  it('删除设备需要二次确认，有对话时提示，取消不删除', async () => {
    const hub = installHubMock({
      remoteUsage: vi.fn(async (id: string) => usage(id, 3)),
      remoteRemoveHost: vi.fn(async () => undefined),
    } as never);
    render(<DeviceManager initialHost="nas" hosts={hosts} statuses={statuses} onClose={noop} onAdd={noop} onConnect={noop} />);
    await screen.findByText(/3 个对话/);
    fireEvent.click(screen.getByRole('button', { name: '删除设备' }));
    expect(hub.remoteRemoveHost).not.toHaveBeenCalled();
    const dlg = screen.getByRole('alertdialog');
    expect(dlg.textContent).toContain('重新添加同名设备');
    fireEvent.click(within(dlg).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(hub.remoteRemoveHost).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '删除设备' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(hub.remoteRemoveHost).toHaveBeenCalledWith('nas'));
  });

  it('ssh-config 设备没有删除，只能隐藏（同样需要确认）', async () => {
    const hub = installHubMock({ remoteUsage: vi.fn(async (id: string) => usage(id)), remoteSetHidden: vi.fn(async () => undefined) } as never);
    render(<DeviceManager hosts={hosts} statuses={statuses} onClose={noop} onAdd={noop} onConnect={noop} />);
    expect(screen.queryByRole('button', { name: '删除设备' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '隐藏' }));
    expect(hub.remoteSetHidden).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '隐藏' }));
    await waitFor(() => expect(hub.remoteSetHidden).toHaveBeenCalledWith('devbox', true));
  });

  it('卸载需要确认；有进行中的对话时不能卸载；失败显示错误', async () => {
    const hub = installHubMock({
      remoteUsage: vi.fn(async (id: string) => (id === 'devbox' ? usage(id, 2, 1) : usage(id))),
      remoteUninstall: vi.fn(async () => {
        throw new Error("Error invoking remote method 'remote:uninstall': Error: 无法连接到设备");
      }),
    } as never);
    render(<DeviceManager hosts={hosts} statuses={statuses} onClose={noop} onAdd={noop} onConnect={noop} />);
    await screen.findByText(/1 个正在运行/);
    expect((screen.getByRole('button', { name: '卸载远程组件' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByText('NAS'));
    await waitFor(() => expect((screen.getByRole('button', { name: '卸载远程组件' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '卸载远程组件' }));
    expect(hub.remoteUninstall).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '卸载' }));
    expect((await screen.findByRole('alert')).textContent).toBe('无法连接到设备');
  });
});

describe('统筹称呼', () => {
  beforeEach(() => installHubMock());

  it('lead 节点缺 agent 时用本轮统筹兜底，标题显示「统筹」', () => {
    render(<AgentHeader node={{ title: '总负责人' }} isLead lead="codex" />);
    expect(screen.getByText('Codex')).toBeTruthy();
    expect(screen.getByText('统筹')).toBeTruthy();
    expect(screen.queryByText('人工')).toBeNull();
    expect(screen.queryByText('总负责人')).toBeNull();
  });

  it('用户消息上方显示「你」', () => {
    render(
      <UserMessage
        item={{ kind: 'user', nodeId: 'lead', text: '做一个待办应用', turn: 1 }}
        editing={null}
        menu={false}
        blocked={null}
        onEditStart={noop}
        onEditChange={noop}
        onEditCancel={noop}
        onEditSubmit={noop}
        onBranch={noop}
        onRetry={noop}
      />,
    );
    expect(screen.getByText('你')).toBeTruthy();
  });
});
