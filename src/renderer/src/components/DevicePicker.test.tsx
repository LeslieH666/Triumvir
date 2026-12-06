import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { RemoteHost, RemoteStatus } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { resetRemoteStore } from '../remoteStore';
import { DevicePicker } from './DevicePicker';

const hosts: RemoteHost[] = [
  { id: 'devbox', label: '开发机', target: 'me@devbox', source: 'ssh-config' },
  { id: 'win', label: 'Windows 测试机', target: 'win', source: 'manual' },
  { id: 'nas', label: 'NAS', target: 'nas', source: 'manual' },
];
const statuses: Record<string, RemoteStatus> = {
  devbox: { hostId: 'devbox', state: 'connected' },
  win: { hostId: 'win', state: 'reconnecting' },
  nas: { hostId: 'nas', state: 'error', detail: 'Permission denied (publickey)' },
};

describe('DevicePicker', () => {
  beforeEach(() => {
    installHubMock();
    resetRemoteStore();
  });

  it('菜单列出此计算机、各设备状态、添加设备与管理设备', () => {
    const onAdd = vi.fn();
    const onManage = vi.fn();
    render(<DevicePicker value="local" hosts={hosts} statuses={statuses} onAddDevice={onAdd} onManage={onManage} />);
    fireEvent.click(screen.getByRole('button', { name: '运行位置：此计算机' }));
    const items = screen.getAllByRole('menuitem').map((e) => e.textContent);
    expect(items[0]).toContain('此计算机');
    expect(items[1]).toContain('开发机');
    expect(items[1]).toContain('me@devbox');
    expect(items[2]).toContain('重连中');
    expect(items[3]).toContain('连接失败');
    expect(screen.getByRole('menuitem', { name: /NAS/ }).getAttribute('title')).toContain('Permission denied');
    fireEvent.click(screen.getByRole('menuitem', { name: /添加设备/ }));
    expect(onAdd).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '运行位置：此计算机' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /管理设备/ }));
    expect(onManage).toHaveBeenCalled();
  });

  it('已连接的设备直接选择；未连接的设备打开连接向导', () => {
    const onSelect = vi.fn();
    const onConnect = vi.fn();
    render(<DevicePicker value="local" hosts={hosts} statuses={statuses} onSelect={onSelect} onConnect={onConnect} />);
    fireEvent.click(screen.getByRole('button', { name: '运行位置：此计算机' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /开发机/ }));
    expect(onSelect).toHaveBeenCalledWith('devbox');
    fireEvent.click(screen.getByRole('button', { name: '运行位置：此计算机' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /NAS/ }));
    expect(onConnect).toHaveBeenCalledWith('nas');
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('远程设备显示设备名；已开始的对话锁定运行位置', () => {
    render(<DevicePicker value="win" locked hosts={hosts} statuses={statuses} />);
    const chip = screen.getByRole('button', { name: '运行位置：Windows 测试机' }) as HTMLButtonElement;
    expect(chip.disabled).toBe(true);
    expect(chip.title).toContain('对话开始后，运行位置固定');
    fireEvent.click(chip);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('画布只支持本机：说明原因，不列出设备', () => {
    render(<DevicePicker value="local" localOnlyReason="工作流画布暂只支持在此计算机运行。" hosts={hosts} statuses={statuses} />);
    fireEvent.click(screen.getByRole('button', { name: '运行位置：此计算机' }));
    expect(screen.getByText('工作流画布暂只支持在此计算机运行。')).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /开发机/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /添加设备/ })).toBeNull();
  });

  it('从存储读取设备列表与状态', async () => {
    installHubMock({
      remoteHosts: vi.fn(async () => hosts.slice(0, 1)),
      remoteStatus: vi.fn(async () => [statuses.devbox]),
    });
    resetRemoteStore();
    render(<DevicePicker value="local" />);
    fireEvent.click(screen.getByRole('button', { name: '运行位置：此计算机' }));
    expect(await screen.findByRole('menuitem', { name: /开发机/ })).toBeTruthy();
  });
});
