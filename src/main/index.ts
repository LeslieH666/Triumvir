import { app, BrowserWindow, dialog, ipcMain, nativeTheme, screen, shell } from 'electron';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { AgentId, ModelChoice, PermissionMode, RoleSettings, ThemeMode, Workflow } from '@shared/types';
import { agentIcons } from './agents/icons';
import { listModels, resolveModel } from './agents/models';
import { adapters } from './agents/registry';
import { ContextHub } from './context/store';
import { startMcpServer } from './mcp/server';
import { QuotaService } from './quota';
import { RunStore } from './runs/store';
import { SettingsStore } from './settings';
import { WorkflowEngine } from './workflow/engine';
import { sampleWorkflow } from './workflow/sample';

/**
 * 已安装的 App 与开发版（npm run dev / start）互不干扰：
 * 开发版使用独立的 MCP 端口和数据目录，可以在 Triumvir 里开发 Triumvir 本身，
 * 同时运行两份也不会抢端口、互相覆盖历史与设置。
 * 数据目录沿用改名前的 agent-hub，保留已有的历史、设置与共享上下文。
 */
const IS_DEV = !app.isPackaged;
const IS_MAC = process.platform === 'darwin';
const MCP_PORT = Number(process.env.AGENT_HUB_MCP_PORT ?? (IS_DEV ? 47831 : 47821));

app.setName(IS_DEV ? 'Triumvir Dev' : 'Triumvir');
app.setPath('userData', join(app.getPath('appData'), IS_DEV ? 'agent-hub-dev' : 'agent-hub'));

/**
 * 从“访达”启动的 App 只拿到系统最小 PATH（/usr/bin:/bin…），找不到 node、npm、brew 安装的工具，
 * Agent 运行命令会失败。启动时从用户的登录 shell 读取完整 PATH。
 */
function loadShellPath(): void {
  if (!IS_MAC) return;
  try {
    const shellBin = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shellBin, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = out.match(/__PATH__(.*)__PATH__/);
    if (m?.[1]) {
      const merged = [...new Set([...m[1].split(':'), ...(process.env.PATH ?? '').split(':')])].filter(Boolean);
      process.env.PATH = merged.join(':');
    }
  } catch {
    // 读取失败时补上常见位置
    process.env.PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');
  }
}
loadShellPath();

/** 开发模式下 Dock 显示 Triumvir 图标（打包后的 App 使用 build/icon.icns） */
const iconPath = join(app.getAppPath(), 'build', 'icon.png');

let win: BrowserWindow | null = null;
let mcpUrl = '';

const dataDir = (): string => app.getPath('userData');
const workflowsDir = (): string => join(dataDir(), 'workflows');
const defaultWorkspace = join(homedir(), 'AgentHub', 'workspace');

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

async function bootstrap(): Promise<void> {
  mkdirSync(workflowsDir(), { recursive: true });
  mkdirSync(defaultWorkspace, { recursive: true });

  const contexts = new ContextHub(join(dataDir(), 'context.json'), join(dataDir(), 'context'));
  contexts.on('change', (scope, list) => send('context:changed', { scope, list }));
  const store = contexts.scope();

  const { url } = await startMcpServer(contexts, MCP_PORT);
  mcpUrl = url;

  const runs = new RunStore(join(dataDir(), 'runs'));
  runs.on('change', (list) => send('runs:changed', list));

  const settings = new SettingsStore(join(dataDir(), 'settings.json'));
  const quota = new QuotaService(() => settings.choice('antigravity')?.model);
  let quotaRefresh: ReturnType<typeof setTimeout> | undefined;
  quota.on('change', (value) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('quota:changed', value);
    }
  });
  app.once('will-quit', () => {
    clearTimeout(quotaRefresh);
    quota.stop();
  });
  // 外观由 nativeTheme 决定：界面 CSS 跟随 prefers-color-scheme，原生控件与窗口背景也随之切换
  nativeTheme.themeSource = settings.theme();

  const engine = new WorkflowEngine(store, () => mcpUrl, (runId) => runs.chatInfo(runId), {
    model: (agent) => resolveModel(agent, settings.choice(agent)),
    permissionMode: () => settings.permissionMode(),
    roles: () => settings.roles(),
    projectRoles: (ws) => settings.projectRoles(ws),
    setProjectRoles: (ws, v) => settings.setProjectRoles(ws, v),
    contextFor: (runId) => contexts.scope(runId),
    dropContext: (scope) => contexts.drop(scope),
  });
  engine.on('event', (ev) => {
    runs.record(ev); // 先落盘，再推送给界面
    send('run:event', ev);
    if (ev.type === 'run-finished') {
      clearTimeout(quotaRefresh);
      quotaRefresh = setTimeout(() => void quota.refreshAfterPending(), 3000);
    }
  });

  // ---- Agent 管理 ----
  ipcMain.handle('agents:health', () => Promise.all(Object.values(adapters).map((a) => a.health())));
  ipcMain.handle('agents:icons', () => agentIcons());
  ipcMain.handle('agents:models', (_e, refresh?: boolean) => listModels(!!refresh));
  ipcMain.handle('quota:get', (_e, refresh?: boolean) => quota.get(!!refresh));
  quota.start();
  ipcMain.handle('settings:models', () => settings.models());
  ipcMain.handle('settings:setModel', (_e, agent: AgentId, choice: ModelChoice) => {
    const before = settings.choice(agent)?.model;
    const models = settings.setModel(agent, choice);
    if (agent === 'antigravity' && before !== models[agent]?.model) void quota.refreshAfterPending();
    return models;
  });
  ipcMain.handle('settings:theme', () => settings.theme());
  ipcMain.handle('settings:setTheme', (_e, mode: ThemeMode) => {
    if (!['system', 'light', 'dark'].includes(mode)) throw new Error(`未知外观：${mode}`);
    nativeTheme.themeSource = mode;
    syncTitleBarOverlay();
    return settings.setTheme(mode);
  });

  ipcMain.handle('settings:permission', () => settings.permissionMode());
  ipcMain.handle('settings:setPermission', (_e, mode: PermissionMode) => {
    if (!['ask', 'auto', 'full'].includes(mode)) throw new Error(`未知权限模式：${mode}`);
    return settings.setPermissionMode(mode);
  });
  ipcMain.handle('settings:roles', () => settings.roles());
  ipcMain.handle('settings:setRoles', (_e, r: RoleSettings) => {
    const ids = ['claude', 'codex', 'antigravity'];
    const vals = [r?.manual?.frontend, r?.manual?.backend, r?.manual?.review];
    if (!['auto', 'manual'].includes(r?.mode) || !vals.every((v) => ids.includes(v)))
      throw new Error('分工设置无效');
    return settings.setRoles({ mode: r.mode, manual: r.manual });
  });
  ipcMain.handle('settings:projectRoles', (_e, ws: string) => settings.projectRoles(ws) ?? null);

  // ---- 共享上下文 ----
  ipcMain.handle('context:list', (_e, scope?: string) => contexts.scope(scope).list());
  ipcMain.handle('context:set', (_e, key: string, value: string) => store.set(key, value, 'user'));
  ipcMain.handle('context:delete', (_e, key: string) => store.delete(key));

  // ---- 工作流 ----
  ipcMain.handle('workflow:list', (): Workflow[] => {
    const files = readdirSync(workflowsDir()).filter((f) => f.endsWith('.json'));
    const list = files.map((f) => JSON.parse(readFileSync(join(workflowsDir(), f), 'utf8')) as Workflow);
    return list.length ? list : [sampleWorkflow(defaultWorkspace)];
  });
  ipcMain.handle('workflow:save', (_e, wf: Workflow) => {
    writeFileSync(join(workflowsDir(), `${wf.id}.json`), JSON.stringify(wf, null, 2));
  });
  ipcMain.handle('workflow:run', (_e, wf: Workflow) => {
    if (!existsSync(wf.workspace)) throw new Error(`工作目录不存在：${wf.workspace}`);
    return engine.start(wf);
  });
  ipcMain.handle('workflow:cancel', (_e, runId: string) => engine.cancel(runId));
  ipcMain.handle('workflow:approve', (_e, runId: string, nodeId: string, ok: boolean) =>
    engine.approve(runId, nodeId, ok),
  );

  // ---- 运行历史 / 对话 ----
  ipcMain.handle('runs:list', () => runs.list());
  ipcMain.handle('runs:get', (_e, runId: string) => runs.get(runId));
  ipcMain.handle('runs:rename', (_e, runId: string, title: string) => runs.rename(runId, title));
  ipcMain.handle('runs:delete', (_e, runId: string) => {
    if (engine.isBusy(runId)) throw new Error('运行中的任务不能删除，请先停止');
    runs.delete(runId);
    contexts.drop(runId);
  });
  ipcMain.handle('runs:followUp', (_e, runId: string, nodeId: string, text: string) => {
    const info = runs.nodeSession(runId, nodeId);
    if (!info) throw new Error('找不到该节点的会话');
    void engine.followUp(runId, nodeId, info, text);
  });

  // ---- 对话任务（Claude 总负责人） ----
  ipcMain.handle('chat:start', (_e, workspace: string, text: string) => {
    if (!existsSync(workspace)) throw new Error(`工作区不存在：${workspace}`);
    return engine.startChat(workspace, text);
  });
  ipcMain.handle('chat:send', (_e, runId: string, text: string) => engine.chatSend(runId, text));
  ipcMain.handle('run:permission', (_e, requestId: string, allow: boolean) => engine.respondPermission(requestId, allow));

  ipcMain.handle('app:pickDirectory', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('app:info', () => ({ mcpUrl, defaultWorkspace }));

  // ---- 产物：打开文件 / 在访达中显示 / 打开本地服务地址 ----
  // 路径来自 Agent 的申报，只允许工作区内的路径
  const inside = (workspace: string, p: string): string => {
    const full = resolve(workspace, p);
    const rel = relative(resolve(workspace), full);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('只能打开工作区内的文件');
    if (!existsSync(full)) throw new Error(`文件不存在：${p}`);
    return full;
  };
  ipcMain.handle('app:openPath', async (_e, workspace: string, p: string) => {
    const err = await shell.openPath(inside(workspace, p));
    if (err) throw new Error(err);
  });
  ipcMain.handle('app:revealPath', (_e, workspace: string, p: string) => shell.showItemInFolder(inside(workspace, p)));
  ipcMain.handle('app:openUrl', (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('只能打开 http(s) 地址');
    return shell.openExternal(url);
  });
}

function titleBarOverlay() {
  // 与 renderer 的 --bg-side 和主要文字颜色保持一致。
  return nativeTheme.shouldUseDarkColors
    ? { height: 52, color: '#121211', symbolColor: '#ecebe6' }
    : { height: 52, color: '#f5f4f0', symbolColor: '#1c1b19' };
}

function syncTitleBarOverlay(): void {
  if (!IS_MAC && win && !win.isDestroyed()) win.setTitleBarOverlay(titleBarOverlay());
}

function createWindow(): void {
  const { workArea, workAreaSize } = screen.getPrimaryDisplay();
  const width = Math.min(1440, workAreaSize.width);
  const height = Math.min(900, workAreaSize.height);
  const x = workArea.x + Math.floor((workArea.width - width) / 2);
  const y = workArea.y + Math.floor((workArea.height - height) / 2);
  win = new BrowserWindow({
    width,
    height,
    title: IS_DEV ? 'Triumvir Dev' : 'Triumvir',
    icon: existsSync(iconPath) ? iconPath : undefined,
    ...(IS_MAC
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 17 } } as const
      : {
        x,
        y,
        titleBarStyle: 'hidden',
        titleBarOverlay: titleBarOverlay(),
        autoHideMenuBar: true,
      } as const),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161719' : '#f7f7f5',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      sandbox: false, // ESM preload 需要关闭 sandbox
      contextIsolation: true,
    },
  });
  if (process.platform === 'win32') {
    // 缩放后的原生窗口边框可能让实际外框比构造参数略大。
    const actual = win.getBounds();
    if (actual.width > width || actual.height > height) {
      win.setBounds({
        x,
        y,
        width: width - Math.max(0, actual.width - width),
        height: height - Math.max(0, actual.height - height),
      });
    }
  }
  if (!IS_MAC) win.setMenuBarVisibility(false);
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(join(import.meta.dirname, '../renderer/index.html'));
}

app.whenReady().then(async () => {
  if (IS_MAC && !app.isPackaged && existsSync(iconPath)) app.dock?.setIcon(iconPath);
  try {
    await bootstrap();
  } catch (err) {
    dialog.showErrorBox('Triumvir 启动失败', String(err));
  }
  createWindow();
  if (!IS_MAC) nativeTheme.on('updated', syncTitleBarOverlay);
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => {
  if (!IS_MAC) app.quit();
});

