import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { installHubMock } from '../test/hubMock';
import type { HubApi } from '../test/hubTypes';
import type * as Mod from './SettingsView';

let hub: HubApi;
let M: typeof Mod;

const mock = (): HubApi =>
  installHubMock({
    themeMode: vi.fn(async () => 'system'),
    setThemeMode: vi.fn(async () => undefined),
    agentsHealth: vi.fn(async () => []),
    getCliPaths: vi.fn(async () => ({})),
    appInfo: vi.fn(async () => ({ mcpUrl: '', defaultWorkspace: '/tmp' })),
    lifecycleSettings: vi.fn(async () => ({ idleDays: 30, archiveDays: 90, purgeAttachmentsOnArchive: false })),
    trashList: vi.fn(async () => []),
    updateStatus: vi.fn(async () => ({ phase: 'up-to-date', currentVersion: '0.1.1', channel: 'stable' })),
    updateSettings: vi.fn(async () => ({ channel: 'stable', source: '', checkIntervalHours: 4, autoDownload: false, serveOnLan: false })),
    onUpdateStatus: vi.fn(() => () => undefined),
    openUrl: vi.fn(async () => undefined),
  } as never);

beforeAll(async () => {
  // ThemeSwitch 在模块加载时读取 window.hub，先装好 mock 再导入
  hub = mock();
  M = await import('./SettingsView');
});
beforeEach(() => {
  hub = mock();
});

function Harness({ initial = 'general', ...p }: { initial?: string; onClose?(): void; onOpenLibrary?(): void }): React.JSX.Element {
  const [c, setC] = useState(initial);
  return (
    <M.SettingsView
      category={c}
      onCategory={setC}
      onClose={p.onClose ?? vi.fn()}
      onAddDevice={vi.fn()}
      onConnectDevice={vi.fn()}
      onManageDevices={vi.fn()}
      onOpenLibrary={p.onOpenLibrary ?? vi.fn()}
    />
  );
}

const heading = (): string => screen.getByRole('heading', { level: 2 }).textContent ?? '';

describe('设置页', () => {
  it('左侧列出全部分类，无效分类回退到「通用」', () => {
    render(<Harness initial="nope" />);
    const nav = screen.getByRole('navigation', { name: '设置分类' });
    expect([...nav.querySelectorAll('.settings-nav-item')].map((b) => b.textContent)).toEqual(['通用', '成员', '图片 API', '远程设备', '对话与存储', '更新', '关于']);
    expect(heading()).toBe('通用');
    expect(screen.getByText('外观')).toBeTruthy();
    const active = screen.getByRole('button', { name: '通用' });
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(active.getAttribute('aria-label')).toBe('通用');
    expect(active.title).toBe('通用');
  });

  it('点击分类切换内容，并通知上层记住分类', () => {
    const onCategory = vi.fn();
    render(
      <M.SettingsView
        category="general"
        onCategory={onCategory}
        onClose={vi.fn()}
        onAddDevice={vi.fn()}
        onConnectDevice={vi.fn()}
        onManageDevices={vi.fn()}
        onOpenLibrary={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '远程设备' }));
    expect(onCategory).toHaveBeenCalledWith('devices');
  });

  it('成员：显示完整的 Agent 面板（含 MCP 地址）', async () => {
    render(<Harness initial="agents" />);
    expect(heading()).toBe('成员');
    expect(await screen.findByText('共享上下文 MCP')).toBeTruthy();
    expect(hub.agentsHealth).toHaveBeenCalled();
  });

  it('对话与存储：归档设置 + 回收站入口；有弹窗时 Esc 只关弹窗', async () => {
    const onClose = vi.fn();
    render(<Harness initial="storage" onClose={onClose} />);
    expect(await screen.findByText('闲置期限')).toBeTruthy();
    expect(screen.getByText('删除后 7 天内可恢复对话及其上下文。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /打开回收站/ }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(hub.trashList).toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('关于：版本号、GitHub 链接与组件库入口', async () => {
    const onOpenLibrary = vi.fn();
    render(<Harness initial="about" onOpenLibrary={onOpenLibrary} />);
    expect(await screen.findByText('0.1.1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 查看' }));
    expect(hub.openUrl).toHaveBeenCalledWith(M.REPO_URL);
    expect(M.REPO_URL).toBe('https://github.com/LeslieH666/Triumvir');
    fireEvent.click(screen.getByRole('button', { name: '查看组件库' }));
    expect(onOpenLibrary).toHaveBeenCalled();
  });

  it('Esc 或关闭按钮关闭设置；在输入框里按 Esc 不离开', () => {
    const onClose = vi.fn();
    render(<Harness initial="general" onClose={onClose} />);
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    input.remove();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭设置（Esc）' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('isSettingsCategory 只接受已知分类', () => {
    expect(M.isSettingsCategory('update')).toBe(true);
    expect(M.isSettingsCategory('resources')).toBe(false);
  });

  it.each<[string, () => () => void]>([
    [
      '底栏更新弹层打开',
      () => {
        const el = document.createElement('div');
        el.className = 'update-pop';
        document.body.appendChild(el);
        return () => el.remove();
      },
    ],
    [
      '菜单打开',
      () => {
        const el = document.createElement('div');
        el.setAttribute('role', 'menu');
        document.body.appendChild(el);
        return () => el.remove();
      },
    ],
  ])('Esc：%s时不离开设置页', (_n, open) => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const close = open();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    close();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Esc：隐藏中的视图里的菜单不算弹层', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const hidden = document.createElement('main');
    hidden.setAttribute('data-view-hidden', '');
    hidden.innerHTML = '<div role="menu"></div>';
    document.body.appendChild(hidden);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    hidden.remove();
  });

  it('Esc：事件已被处理或输入法正在组字时不离开', () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const prevented = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
  });
});
