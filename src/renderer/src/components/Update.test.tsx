import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UpdatePhase, UpdateSettings, UpdateStatus } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { UpdateButtonView, UpdateCardView, UpdateEntry, UpdatePanelView, updateButtonLook } from './Update';
import { formatBytes, githubRepoOf, resetUpdateStore, SOURCE_ERROR, validateSource } from '../updateStore';

const st = (phase: UpdatePhase, p: Partial<UpdateStatus> = {}): UpdateStatus => ({ phase, currentVersion: '0.1.0', channel: 'stable', ...p });
const SETTINGS: UpdateSettings = { channel: 'stable', source: '', checkIntervalHours: 4, autoDownload: false, serveOnLan: false };

describe('更新按钮', () => {
  it.each<[UpdatePhase, Partial<UpdateStatus>, string]>([
    ['idle', {}, 'v0.1.0'],
    ['up-to-date', {}, 'v0.1.0'],
    ['checking', {}, 'v0.1.0'],
    ['unsupported', {}, 'v0.1.0'],
    ['available', { version: '0.1.1' }, '更新'],
    ['downloading', { version: '0.1.1', progress: 0.42 }, '42%'],
    ['ready', { version: '0.1.1' }, '重启以更新'],
    ['installing', { version: '0.1.1' }, '正在更新…'],
    ['error', { error: '网络错误' }, '更新失败'],
  ])('%s 阶段显示「%s」', (phase, p, label) => {
    const onClick = vi.fn();
    const { container } = render(<UpdateButtonView status={st(phase, p)} onClick={onClick} />);
    const btn = container.querySelector('.update-btn')!;
    expect(btn.textContent).toBe(label);
    expect(btn.classList.contains(`phase-${phase}`)).toBe(true);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalled();
  });

  it('有更新时显示强调色圆点，下载中显示进度环，失败时警示', () => {
    const { container, rerender } = render(<UpdateButtonView status={st('available', { version: '0.1.1' })} onClick={vi.fn()} />);
    expect(container.querySelector('.update-dot')).toBeTruthy();
    expect(container.querySelector('.tone-accent')).toBeTruthy();
    rerender(<UpdateButtonView status={st('downloading', { progress: 0.5 })} onClick={vi.fn()} />);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
    rerender(<UpdateButtonView status={st('error', { error: 'x' })} onClick={vi.fn()} />);
    expect(container.querySelector('.tone-warn')).toBeTruthy();
    expect(updateButtonLook(st('error', { error: '磁盘已满' })).title).toContain('磁盘已满');
  });

  it('尚未取得状态时不显示文字也不报错', () => {
    const { container } = render(<UpdateButtonView status={null} onClick={vi.fn()} />);
    expect(container.querySelector('.update-btn-label')).toBeNull();
  });
});

describe('更新卡片', () => {
  const handlers = (): { onCheck: () => void; onDownload: () => void; onInstall: () => void; onLater: () => void } => ({
    onCheck: vi.fn(),
    onDownload: vi.fn(),
    onInstall: vi.fn(),
    onLater: vi.fn(),
  });

  it('available：显示新旧版本、增量与完整大小、Markdown 说明；下载 / 稍后', () => {
    const h = handlers();
    render(
      <UpdateCardView
        status={st('available', { version: '0.1.1', channel: 'beta', downloadBytes: 12 * 1024 * 1024, fullBytes: 430 * 1024 * 1024, notes: '- **增量更新**\n- 修复侧栏' })}
        {...h}
      />,
    );
    expect(screen.getByText('有新版本可用')).toBeTruthy();
    expect(screen.getByText('v0.1.0')).toBeTruthy();
    expect(screen.getByText('v0.1.1')).toBeTruthy();
    expect(screen.getByText('测试版')).toBeTruthy();
    expect(screen.getByText('12 MB')).toBeTruthy();
    expect(screen.getByText(/完整 430 MB/)).toBeTruthy();
    expect(screen.getByText('增量更新').tagName).toBe('STRONG');
    fireEvent.click(screen.getByRole('button', { name: '下载更新' }));
    expect(h.onDownload).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '稍后' }));
    expect(h.onLater).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /立即检查/ })).toBeNull();
  });

  it('downloading：显示进度，下载按钮不可点', () => {
    render(<UpdateCardView status={st('downloading', { version: '0.1.1', progress: 0.3 })} {...handlers()} />);
    expect(screen.getByText('30%')).toBeTruthy();
    expect((screen.getByRole('button', { name: '下载中…' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('ready：重启以更新', () => {
    const h = handlers();
    render(<UpdateCardView status={st('ready', { version: '0.1.1' })} {...h} />);
    fireEvent.click(screen.getByRole('button', { name: '重启以更新' }));
    expect(h.onInstall).toHaveBeenCalled();
  });

  it('up-to-date / error：立即检查与重试', () => {
    const h = handlers();
    const { rerender } = render(<UpdateCardView status={st('up-to-date', { checkedAt: Date.now() })} {...h} />);
    expect(screen.getByText('已是最新版本')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '立即检查' }));
    expect(h.onCheck).toHaveBeenCalledTimes(1);
    rerender(<UpdateCardView status={st('error', { error: '无法连接更新来源' })} {...h} />);
    expect(screen.getByText('无法连接更新来源')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(h.onCheck).toHaveBeenCalledTimes(2);
    // status.error 与 IPC error 相同时只显示一次
    rerender(<UpdateCardView status={st('error', { error: '已下载的更新无法使用，请重新下载后再试。' })} error="已下载的更新无法使用，请重新下载后再试。" {...h} />);
    expect(screen.getAllByText('已下载的更新无法使用，请重新下载后再试。')).toHaveLength(1);
  });

  it('unsupported：说明开发模式不支持更新，检查按钮不可点', () => {
    render(<UpdateCardView status={st('unsupported')} {...handlers()} />);
    expect(screen.getByText(/开发模式不支持更新/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '立即检查' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('UpdateEntry（连接 updateStore）', () => {
  beforeEach(() => resetUpdateStore());

  it('加载状态、点击弹出卡片、下载调用主进程、推送更新按钮', async () => {
    let push: (s: UpdateStatus) => void = () => undefined;
    const hub = installHubMock({
      updateStatus: vi.fn(async () => st('available', { version: '0.2.0' })),
      updateSettings: vi.fn(async () => SETTINGS),
      onUpdateStatus: vi.fn((cb: (s: UpdateStatus) => void) => ((push = cb), () => undefined)),
      updateDownload: vi.fn(async () => st('downloading', { version: '0.2.0', progress: 0 })),
    });
    render(<UpdateEntry />);
    const btn = await screen.findByRole('button', { name: /有新版本 v0.2.0/ });
    fireEvent.click(btn);
    fireEvent.click(screen.getByRole('button', { name: '下载更新' }));
    await waitFor(() => expect(hub.updateDownload).toHaveBeenCalled());
    act(() => push(st('ready', { version: '0.2.0' })));
    expect(document.querySelector('.update-btn')!.textContent).toBe('重启以更新');
    // Esc 关闭卡片
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '应用更新' })).toBeNull();
  });

  it('主进程没有 update 接口时不报错', () => {
    installHubMock();
    render(<UpdateEntry />);
    expect(document.querySelector('.update-btn')).toBeTruthy();
  });
});

describe('配置页「更新」区块', () => {
  it('切换通道、自动下载、检查间隔', () => {
    const onSave = vi.fn();
    render(<UpdatePanelView status={st('up-to-date')} settings={SETTINGS} onSave={onSave} onCheck={vi.fn()} onPick={async () => null} />);
    fireEvent.click(screen.getByRole('tab', { name: '测试版' }));
    expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, channel: 'beta' });
    fireEvent.click(screen.getByLabelText('发现新版本后自动在后台下载'));
    expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, autoDownload: true });
    fireEvent.change(screen.getByLabelText('自动检查'), { target: { value: '24' } });
    expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, checkIntervalHours: 24 });
  });

  it('更新来源：校验格式，选择文件夹后保存', async () => {
    const onSave = vi.fn();
    render(<UpdatePanelView status={st('idle')} settings={SETTINGS} onSave={onSave} onCheck={vi.fn()} onPick={async () => '/Users/me/Releases'} />);
    const input = screen.getByLabelText('更新来源');
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(screen.getByText(SOURCE_ERROR)).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'http://192.168.5.20:47900' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, source: 'http://192.168.5.20:47900' });
    fireEvent.click(screen.getByRole('button', { name: '选择本机文件夹' }));
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, source: '/Users/me/Releases' }));
  });

  it('来源为空：placeholder 与官方 GitHub 提示，发布页用外链打开', () => {
    const hub = installHubMock({ openUrl: vi.fn(async () => undefined) });
    render(<UpdatePanelView status={st('idle')} settings={SETTINGS} onSave={vi.fn()} onCheck={vi.fn()} onPick={async () => null} />);
    expect(screen.getByLabelText('更新来源').getAttribute('placeholder')).toBe('留空使用官方 GitHub 发布（LeslieH666/Triumvir）');
    expect(screen.getByText('来自 GitHub · LeslieH666/Triumvir')).toBeTruthy();
    const link = screen.getByRole('link', { name: /发布页/ });
    expect(link.getAttribute('href')).toBe('https://github.com/LeslieH666/Triumvir/releases');
    fireEvent.click(link);
    expect(hub.openUrl).toHaveBeenCalledWith('https://github.com/LeslieH666/Triumvir/releases');
  });

  it('自定义 GitHub 来源（URL 形式）显示规范化后的 owner/repo，并优先于 sourceLabel', () => {
    installHubMock();
    const status = st('up-to-date', { sourceLabel: 'GitHub · me/fork' });
    render(<UpdatePanelView status={status} settings={{ ...SETTINGS, source: 'https://github.com/me/fork.git' }} onSave={vi.fn()} onCheck={vi.fn()} onPick={async () => null} />);
    expect(screen.getByText('来自 GitHub · me/fork')).toBeTruthy();
    expect(screen.queryByText('GitHub · me/fork')).toBeNull();
    expect(screen.getByRole('link', { name: /发布页/ }).getAttribute('href')).toBe('https://github.com/me/fork/releases');
  });

  it('非 GitHub 来源：不显示发布页，有 sourceLabel 时显示', () => {
    installHubMock();
    const lan = { ...SETTINGS, source: 'http://192.168.5.20:47900' };
    const { rerender } = render(<UpdatePanelView status={st('idle')} settings={lan} onSave={vi.fn()} onCheck={vi.fn()} onPick={async () => null} />);
    expect(screen.queryByText(/来自 GitHub/)).toBeNull();
    expect(screen.queryByRole('link', { name: /发布页/ })).toBeNull();
    rerender(<UpdatePanelView status={st('idle', { sourceLabel: '局域网 http://192.168.5.20:47900' })} settings={lan} onSave={vi.fn()} onCheck={vi.fn()} onPick={async () => null} />);
    expect(screen.getByText('局域网 http://192.168.5.20:47900')).toBeTruthy();
  });

  it('未提交的草稿不改变生效来源提示；保存 github: 形式', () => {
    installHubMock();
    const onSave = vi.fn();
    render(<UpdatePanelView status={st('idle')} settings={SETTINGS} onSave={onSave} onCheck={vi.fn()} onPick={async () => null} />);
    const input = screen.getByLabelText('更新来源');
    fireEvent.change(input, { target: { value: 'http://192.168.5.20:47900' } });
    expect(screen.getByText('来自 GitHub · LeslieH666/Triumvir')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'github:me/fork' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, source: 'github:me/fork' });
  });

  it('局域网共享：开启后显示 lanUrl 并可复制', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const onSave = vi.fn();
    const { rerender } = render(<UpdatePanelView status={st('idle')} settings={SETTINGS} onSave={onSave} onCheck={vi.fn()} onPick={async () => null} />);
    fireEvent.click(screen.getByLabelText('在局域网共享发布目录'));
    expect(onSave).toHaveBeenLastCalledWith({ ...SETTINGS, serveOnLan: true });
    rerender(
      <UpdatePanelView status={st('idle', { lanUrl: 'http://192.168.5.20:47900' })} settings={{ ...SETTINGS, serveOnLan: true }} onSave={onSave} onCheck={vi.fn()} onPick={async () => null} />,
    );
    expect(screen.getByText('http://192.168.5.20:47900')).toBeTruthy();
    expect(screen.getByText(/在其他设备的「更新来源」里填写这个地址/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制地址' }));
    expect(writeText).toHaveBeenCalledWith('http://192.168.5.20:47900');
    expect(await screen.findByText('已复制')).toBeTruthy();
  });

  it('当前为测试版、切到正式版时提示生效时机；立即检查', () => {
    const onCheck = vi.fn();
    render(<UpdatePanelView status={st('up-to-date', { currentVersion: '0.1.2-beta.202612061200' })} settings={SETTINGS} onSave={vi.fn()} onCheck={onCheck} onPick={async () => null} />);
    expect(screen.getByText('切换到正式版将在下一个正式版发布时生效。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '立即检查' }));
    expect(onCheck).toHaveBeenCalled();
  });
});

describe('工具函数', () => {
  it('formatBytes', () => {
    expect(formatBytes(undefined)).toBe('');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(5.5 * 1024 * 1024)).toBe('5.5 MB');
    expect(formatBytes(430 * 1024 * 1024)).toBe('430 MB');
  });
  it('validateSource：接受的形式', () => {
    for (const ok of [
      '',
      '   ',
      'github:LeslieH666/Triumvir',
      'github:my-org/repo.name_x',
      'https://github.com/LeslieH666/Triumvir',
      'https://github.com/LeslieH666/Triumvir/',
      'https://github.com/LeslieH666/Triumvir.git',
      'https://x.local/rel',
      'http://192.168.5.20:47900',
      '/Users/me/Rel',
      'D:\\Releases',
      'c:/Releases',
      '\\\\nas\\share\\rel',
    ])
      expect(validateSource(ok), ok).toBeNull();
  });

  it('validateSource：拒绝的形式，文案与契约一致', () => {
    for (const bad of ['releases', 'github:', 'github:owner', 'github:owner/repo/extra', 'github:bad_owner/repo', 'https://github.com/owner', 'https://github.com/a/b/releases', 'ftp://x', './rel', 'D:rel'])
      expect(validateSource(bad), bad).toBe(SOURCE_ERROR);
    expect(SOURCE_ERROR).toBe('更新来源必须是 github:owner/repo、http(s):// 地址或本机绝对路径');
  });

  it('githubRepoOf：规范化为 owner/repo，空为官方源', () => {
    expect(githubRepoOf('')).toBe('LeslieH666/Triumvir');
    expect(githubRepoOf(undefined)).toBe('LeslieH666/Triumvir');
    expect(githubRepoOf(' github:a/b ')).toBe('a/b');
    expect(githubRepoOf('https://github.com/a/b.git')).toBe('a/b');
    expect(githubRepoOf('https://github.com/a/b/')).toBe('a/b');
    expect(githubRepoOf('http://192.168.5.20:47900')).toBeNull();
    expect(githubRepoOf('/Users/me/Rel')).toBeNull();
    expect(githubRepoOf('github:nope')).toBeNull();
  });
});
