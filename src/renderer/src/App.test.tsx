import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RunEvent, Workflow } from '@shared/types';
import { createDesignMock } from './test/hubMock';
import { resetDesignStore } from './design/designStore';

/**
 * App 级集成测试：window.hub 用 Proxy 兜底——on* 订阅记录监听者并返回退订函数，
 * 其余方法返回 defaults 里的值（没有则 undefined）。
 */
const WF: Workflow = { id: 'wf1', name: '示例工作流', workspace: '/w', nodes: [], edges: [] } as unknown as Workflow;
const subs: Record<string, Set<(...a: unknown[]) => void>> = {};
const emit = (name: string, ...args: unknown[]): void => act(() => subs[name]?.forEach((cb) => cb(...args)));

function installHub(platform = 'darwin'): void {
  const defaults: Record<string, unknown> = {
    platform,
    workflowList: [WF],
    runsList: [],
    appInfo: { mcpUrl: '', defaultWorkspace: '/w' },
    themeMode: 'system',
    contextList: [],
    projectScope: 'proj',
    projectRoles: null,
    roleSettings: { mode: 'auto', manual: { frontend: 'claude', backend: 'codex', review: 'antigravity' } },
    agentsAvailability: null,
    agentQuota: null,
    agentModels: { claude: [], codex: [], antigravity: [] },
    modelSettings: {},
    agentIcons: {},
    remoteHosts: [],
    remoteStatus: [],
    permissionMode: 'auto',
    agentsHealth: [],
    getCliPaths: {},
    lifecycleSettings: { idleDays: 30, archiveDays: 90, purgeAttachmentsOnArchive: false },
    workspaceHead: null,
    trashList: [],
  };
  const fns: Record<string, unknown> = {};
  (window as unknown as { hub: unknown }).hub = new Proxy(
    {},
    {
      get(_t, name: string) {
        if (name === 'platform') return platform;
        if (name === 'then') return undefined;
        if (name === 'pathForFile') return (fns[name] ??= vi.fn(() => ''));
        if (name === 'design') return (fns[name] ??= createDesignMock());
        if (name.startsWith('on')) {
          return (fns[name] ??= vi.fn((cb: (...a: unknown[]) => void) => {
            (subs[name] ??= new Set()).add(cb);
            return () => subs[name].delete(cb);
          }));
        }
        return (fns[name] ??= vi.fn(async () => defaults[name]));
      },
    },
  );
}

class RO {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let App: typeof import('./App');

beforeAll(async () => {
  vi.stubGlobal('ResizeObserver', RO);
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
  installHub();
  App = await import('./App');
});
beforeEach(() => {
  localStorage.clear();
  resetDesignStore();
  for (const k of Object.keys(subs)) delete subs[k];
  installHub();
});
afterEach(() => vi.restoreAllMocks());

const renderApp = async (): Promise<void> => {
  render(<App.App />);
  await screen.findByRole('button', { name: /^设置$|打开设置/ });
};
const settingsBtn = (): HTMLElement => screen.getByRole('button', { name: '设置' });
const viewTab = (name: string): HTMLElement => within(document.querySelector('.toolbar') as HTMLElement).getByRole('tab', { name });
const composer = (): HTMLTextAreaElement => document.querySelector('.chat-main textarea') as HTMLTextAreaElement;

describe('App · 设置页与工作视图', () => {
  it('P1：打开设置再返回，输入框草稿原样保留（对话区与右栏只是隐藏）', async () => {
    await renderApp();
    fireEvent.change(composer(), { target: { value: '帮我写个登录页' } });
    fireEvent.click(settingsBtn());
    expect(screen.getByRole('heading', { level: 2, name: '通用' })).toBeTruthy();
    const chat = document.querySelector('.chat-main')!;
    expect(chat.hasAttribute('data-view-hidden')).toBe(true);
    expect(document.querySelector('.rightbar')!.hasAttribute('data-view-hidden')).toBe(true);
    expect(composer().value).toBe('帮我写个登录页');

    fireEvent.click(screen.getByRole('button', { name: /关闭设置（Esc）/ }));
    expect(document.querySelector('.settings-main')).toBeNull();
    expect(document.querySelector('.chat-main')).toBe(chat); // 同一个节点，没有重新挂载
    expect(chat.hasAttribute('data-view-hidden')).toBe(false);
    expect(composer().value).toBe('帮我写个登录页');
  });

  it('P2：⌘, 在普通输入框里可以打开设置；输入法组字中、焦点在弹窗里不触发', async () => {
    await renderApp();
    fireEvent.keyDown(composer(), { key: ',', metaKey: true, isComposing: true });
    fireEvent.keyDown(composer(), { key: ',', metaKey: true, keyCode: 229 });
    expect(document.querySelector('.settings-main')).toBeNull();

    const dlg = document.createElement('div');
    dlg.setAttribute('role', 'dialog');
    dlg.innerHTML = '<input aria-label="弹窗输入" />';
    document.body.appendChild(dlg);
    const input = dlg.querySelector('input')!;
    input.focus();
    fireEvent.keyDown(input, { key: ',', metaKey: true });
    expect(document.querySelector('.settings-main')).toBeNull();
    dlg.remove();

    fireEvent.keyDown(composer(), { key: ',', metaKey: true });
    expect(document.querySelector('.settings-main')).not.toBeNull();
  });

  it('isSettingsShortcut：macOS 用 ⌘,，Windows 用 Ctrl+,', () => {
    expect(App.isSettingsShortcut({ key: ',', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, 'darwin')).toBe(true);
    expect(App.isSettingsShortcut({ key: ',', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, 'darwin')).toBe(false);
    expect(App.isSettingsShortcut({ key: ',', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, 'win32')).toBe(true);
    expect(App.isSettingsShortcut({ key: ',', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true }, 'win32')).toBe(false);
  });

  it('P4：权限请求显示在右栏最顶部；设置页打开时工具栏提示，点击返回工作视图', async () => {
    await renderApp();
    emit('onRunEvent', { type: 'run-started', runId: 'r1', kind: 'chat', title: '对话', workflow: WF, at: 1 } as unknown as RunEvent);
    emit('onRunEvent', { type: 'permission-request', runId: 'r1', nodeId: 'lead', requestId: 'p1', tool: 'Bash', detail: 'rm -rf build' } as unknown as RunEvent);
    const panel = document.querySelector('.panel-mode')!;
    await waitFor(() => expect(panel.firstElementChild!.classList.contains('rb-permissions')).toBe(true));
    expect(panel.querySelector('.rb-permissions + .rb-team')).not.toBeNull();

    fireEvent.click(settingsBtn());
    const notice = screen.getByRole('button', { name: '有 1 个权限请求待处理' });
    fireEvent.click(notice);
    expect(document.querySelector('.settings-main')).toBeNull();
    expect(screen.queryByRole('button', { name: /权限请求待处理/ })).toBeNull();
  });

  it('P3：画布 → 设置 → 组件库，关闭组件库回到画布；设置 / 组件库不持久化为初始视图', async () => {
    await renderApp();
    fireEvent.click(screen.getByRole('tab', { name: /画布/ }));
    expect(document.querySelector('.canvas')).not.toBeNull();
    fireEvent.click(settingsBtn());
    fireEvent.click(screen.getByRole('button', { name: '关于' }));
    fireEvent.click(screen.getByRole('button', { name: /查看组件库/ }));
    expect(document.querySelector('.library-main')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('mainView')!)).toBe('canvas');

    fireEvent.click(screen.getAllByRole('button', { name: /关闭|返回/ }).find((b) => b.closest('.library-main'))!);
    expect(document.querySelector('.library-main')).toBeNull();
    expect(document.querySelector('.canvas')!.hasAttribute('data-view-hidden')).toBe(false);
  });

  it('P3：旧版本存下的 mainView=settings 重启后回到对话', async () => {
    localStorage.setItem('mainView', '"settings"');
    await renderApp();
    expect(document.querySelector('.settings-main')).toBeNull();
    expect(document.querySelector('.chat-main')).not.toBeNull();
  });

  it('P3：projects 形状不合法时回退为空列表，不崩溃', async () => {
    localStorage.setItem('projects', '{}');
    await renderApp();
    expect(document.querySelector('.chat-main')).not.toBeNull();
  });

  it('设计：切到「设计」再切回，对话草稿与画布的未保存修改都原样保留', async () => {
    await renderApp();
    fireEvent.change(composer(), { target: { value: '帮我写个登录页' } });
    const chat = document.querySelector('.chat-main')!;

    fireEvent.click(viewTab('设计'));
    expect(JSON.parse(localStorage.getItem('mainView')!)).toBe('design');
    const designMain = document.querySelector('.design-main')!;
    expect(designMain.hasAttribute('data-view-hidden')).toBe(false);
    expect(chat.hasAttribute('data-view-hidden')).toBe(true); // 对话区只是隐藏，没有卸载
    expect(document.querySelector('.rightbar')!.hasAttribute('data-view-hidden')).toBe(true);
    expect(document.querySelector('.toolbar-title-text')!.textContent).toBe('设计');
    await screen.findByText('测试项目', { selector: '.dz-project-name' });

    fireEvent.click(viewTab('对话'));
    expect(document.querySelector('.chat-main')).toBe(chat);
    expect(chat.hasAttribute('data-view-hidden')).toBe(false);
    expect(composer().value).toBe('帮我写个登录页');
    // 设计视图也保持挂载
    expect(document.querySelector('.design-main')).toBe(designMain);
    expect(designMain.hasAttribute('data-view-hidden')).toBe(true);

    // 画布：改名（未保存）→ 设计 → 画布
    fireEvent.click(viewTab('画布'));
    const name = document.querySelector('.wf-name') as HTMLInputElement;
    fireEvent.change(name, { target: { value: '改过的工作流' } });
    expect(screen.getByText('未保存')).toBeTruthy();
    const canvas = document.querySelector('.canvas')!;
    fireEvent.click(viewTab('设计'));
    expect(canvas.hasAttribute('data-view-hidden')).toBe(true);
    fireEvent.click(viewTab('画布'));
    expect(document.querySelector('.canvas')).toBe(canvas);
    expect((document.querySelector('.wf-name') as HTMLInputElement).value).toBe('改过的工作流');
    expect(screen.getByText('未保存')).toBeTruthy();
  });

  it('设计：重启后恢复为「设计」视图，打开最近的设计项目', async () => {
    localStorage.setItem('mainView', '"design"');
    await renderApp();
    expect(document.querySelector('.design-main')).not.toBeNull();
    await waitFor(() => expect(document.querySelector('.dz-project.is-active')).not.toBeNull());
  });

  it('设计：进入设计视图时隐藏对话历史栏，左侧按钮改为折叠设计项目栏；切回对话恢复原样', async () => {
    await renderApp();
    const history = (): Element | null => document.querySelector('aside.sidebar');
    expect(history()).not.toBeNull();
    expect(screen.getByRole('button', { name: '收起侧边栏' })).toBeTruthy();

    fireEvent.click(viewTab('设计'));
    expect(history()).toBeNull(); // 不再有「新对话 / 搜索历史」那条栏
    expect(screen.queryByRole('button', { name: '新对话' })).toBeNull();
    expect(document.querySelector('.app')!.classList.contains('left-collapsed')).toBe(true);
    const side = (): Element | null => document.querySelector('.dz-side');
    expect(side()).not.toBeNull();
    // 设置 · 更新 · 回收站入口移到设计项目栏底部
    expect(side()!.querySelector('.sidebar-foot')).not.toBeNull();
    expect(within(side() as HTMLElement).getByRole('button', { name: '设置' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /收起侧边栏|展开侧边栏/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '收起设计项目栏' }));
    expect(side()).toBeNull();
    expect(JSON.parse(localStorage.getItem('designSideCollapsed')!)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '展开设计项目栏' }));
    expect(side()).not.toBeNull();
    // 对话历史栏的折叠状态不受影响
    expect(localStorage.getItem('leftCollapsed')).toBeNull();

    fireEvent.click(viewTab('对话'));
    expect(history()).not.toBeNull();
    expect(document.querySelector('.app')!.classList.contains('left-collapsed')).toBe(false);
    expect(screen.getByRole('button', { name: '收起侧边栏' })).toBeTruthy();
    // 设计视图隐藏后不再重复渲染底栏入口
    expect(document.querySelectorAll('.sidebar-foot')).toHaveLength(1);
  });

  it('设计：在设计视图里打开设置，不会冒出对话历史栏；关闭后回到设计', async () => {
    await renderApp();
    fireEvent.click(viewTab('设计'));
    fireEvent.click(within(document.querySelector('.dz-side') as HTMLElement).getByRole('button', { name: '设置' }));
    expect(document.querySelector('.settings-main')).not.toBeNull();
    expect(document.querySelector('aside.sidebar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /关闭设置（Esc）/ }));
    expect(document.querySelector('.design-main')!.hasAttribute('data-view-hidden')).toBe(false);
    expect(document.querySelector('aside.sidebar')).toBeNull();
  });
});
