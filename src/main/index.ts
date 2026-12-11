import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, screen, shell } from 'electron';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PROJECT_CONTEXT_BUDGET_TOKENS, formatTokens } from '@shared/context';
import type {
  AgentId,
  ChatSendOptions,
  ForkOptions,
  LifecycleSettings,
  ModelChoice,
  PermissionMode,
  RoleSettings,
  RunsGetOptions,
  ThemeMode,
  UpdateSettings,
  Workflow,
} from '@shared/types';
import { AvailabilityService } from './agents/availability';
import {
  applyCliPathSetting,
  clearCliCache,
  configureCliLocator,
  validateCliPath,
  type CliAgentId,
} from './agents/cliLocator';
import { agentIcons } from './agents/icons';
import { clearModelsCache, listModels, resolveModel } from './agents/models';
import { adapters } from './agents/registry';
import { CheckpointStore } from './checkpoints';
import { ContextHub, isProjectScope } from './context/store';
import { registerDesignIpc } from './design/ipc';
import { VIDEO_SCHEME } from './design/video-protocol';
import { loadOrCreateMcpToken, startMcpServer } from './mcp/server';
import { QuotaService } from './quota';
import {
  assertStrictBoolean,
  assertValidHostId,
  RemoteManager,
  validateAddManualInput,
  validateRemoteHostPatch,
} from './remote';
import { LifecycleManager } from './runs/lifecycle';
import { RunStore } from './runs/store';
import { TrashStore } from './runs/trash';
import { SettingsStore } from './settings';
import { UpdateService } from './update/service';
import { readJsonSafe, writeJsonAtomic } from './util/fsAtomic';
import { ensureProjectIdWs, projectScopeFor, projectScopeForWs, readProjectId } from './util/project';
import { BranchManager, getLastClaudeMessageId } from './workflow/branch';
import { WorkflowEngine } from './workflow/engine';
import { sampleWorkflow } from './workflow/sample';
import { hostOfWorkspace, isRemoteWorkspaceUri, WorkspaceResolver } from './workspace';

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
let engineRef: WorkflowEngine | null = null;
let remoteRef: RemoteManager | null = null;
let forceQuit = false;
let quitInProgress = false;
let quitting = false;
let disposeDesign: (() => void) | undefined;

const dataDir = (): string => app.getPath('userData');
const workflowsDir = (): string => join(dataDir(), 'workflows');
const defaultWorkspace = join(homedir(), 'AgentHub', 'workspace');

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload);
  }
}

/** 有运行中任务时弹窗确认退出；若有远程任务，提供“让远程任务继续运行”选项（contract-w3 #6） */
function confirmQuitIfRunning(): boolean {
  if (forceQuit || !engineRef?.hasActiveRuns()) return true;
  if (quitInProgress) return false;

  const hasRemote = engineRef.hasActiveRemoteRuns();
  if (hasRemote) {
    const choice = dialog.showMessageBoxSync(win ?? undefined!, {
      type: 'warning',
      buttons: ['取消', '让远程任务继续运行', '停止所有任务并退出'],
      defaultId: 0,
      cancelId: 0,
      title: '仍有远程任务正在运行',
      message: '选择让远程任务继续运行后，下次打开 Triumvir 时会尝试重新连接并同步进度。此计算机上的任务会在退出时停止。',
    });
    if (choice === 0) return false;
    quitInProgress = true;
    const action =
      choice === 1
        ? engineRef.cancelLocalRunsOnly().then(() => {
            remoteRef?.detachAll();
          })
        : engineRef.cancelAll().then(() => {
            remoteRef?.disconnectAll();
          });
    void action
      .catch(() => undefined)
      .finally(() => {
        forceQuit = true;
        quitInProgress = false;
        app.quit();
      });
    return false;
  }

  const choice = dialog.showMessageBoxSync(win ?? undefined!, {
    type: 'warning',
    buttons: ['取消', '仍然退出'],
    defaultId: 0,
    cancelId: 0,
    title: '仍有任务正在运行',
    message: '退出会停止正在运行的成员任务。确定退出吗？',
  });
  if (choice !== 1) return false;
  quitInProgress = true;
  void engineRef
    .cancelAll()
    .catch(() => undefined)
    .finally(() => {
      forceQuit = true;
      quitInProgress = false;
      app.quit();
    });
  return false;
}

/** 安装更新退出前的确认：复用与退出一致的弹窗提示，并在确认后同步等待任务收尾 */
async function confirmQuitForUpdateInstall(): Promise<boolean> {
  if (forceQuit || !engineRef?.hasActiveRuns()) {
    forceQuit = true;
    return true;
  }
  if (quitInProgress) return false;

  const hasRemote = engineRef.hasActiveRemoteRuns();
  if (hasRemote) {
    const choice = dialog.showMessageBoxSync(win ?? undefined!, {
      type: 'warning',
      buttons: ['取消', '让远程任务继续运行并更新', '停止所有任务并更新'],
      defaultId: 0,
      cancelId: 0,
      title: '仍有远程任务正在运行',
      message: '选择让远程任务继续运行后，重启完成更新时会自动尝试重新连接并同步进度。此计算机上的任务会在重启时停止。',
    });
    if (choice === 0) return false;
    quitInProgress = true;
    try {
      if (choice === 1) {
        await engineRef.cancelLocalRunsOnly();
        remoteRef?.detachAll();
      } else {
        await engineRef.cancelAll();
        remoteRef?.disconnectAll();
      }
      forceQuit = true;
      return true;
    } finally {
      quitInProgress = false;
    }
  }

  const choice = dialog.showMessageBoxSync(win ?? undefined!, {
    type: 'warning',
    buttons: ['取消', '停止任务并重启更新'],
    defaultId: 0,
    cancelId: 0,
    title: '仍有任务正在运行',
    message: '重启完成更新会停止正在运行的成员任务。确定现在更新吗？',
  });
  if (choice !== 1) return false;
  quitInProgress = true;
  try {
    await engineRef.cancelAll();
    forceQuit = true;
    return true;
  } finally {
    quitInProgress = false;
  }
}

async function bootstrap(): Promise<void> {
  mkdirSync(workflowsDir(), { recursive: true });
  mkdirSync(defaultWorkspace, { recursive: true });

  const contexts = new ContextHub(join(dataDir(), 'context.json'), join(dataDir(), 'context'));
  contexts.on('change', (scope, list) => send('context:changed', { scope, list }));
  const store = contexts.scope();

  const runs = new RunStore(join(dataDir(), 'runs'));
  runs.on('change', (list) => send('runs:changed', list));

  const checkpoints = new CheckpointStore(join(dataDir(), 'checkpoints'));
  const trash = new TrashStore(join(dataDir(), 'trash'), runs, contexts);
  trash.purgeExpired();

  const mcpToken = loadOrCreateMcpToken(join(dataDir(), 'mcp-token'));
  const mcpServer = await startMcpServer(contexts, MCP_PORT, {
    token: mcpToken,
    resolveRun: (runId) => {
      const info = runs.chatInfo(runId);
      if (!info) return null;
      let projectScope: string | undefined;
      if (isRemoteWorkspaceUri(info.workspace)) {
        const pid = readProjectId(info.workspace) ?? runs.getMeta(runId)?.projectId;
        if (pid) projectScope = `project-${pid}`;
      } else if (existsSync(info.workspace)) {
        projectScope = projectScopeFor(info.workspace);
      }
      return {
        projectScope,
        leadAgent: info.leadAgent,
        taskAgent: (taskId) => info.tasks[taskId]?.agent,
      };
    },
  });
  mcpUrl = mcpServer.url;
  const mcpActualPort = (() => {
    const addr = mcpServer.server.address();
    return typeof addr === 'object' && addr ? addr.port : MCP_PORT;
  })();

  const settings = new SettingsStore(join(dataDir(), 'settings.json'));
  configureCliLocator({
    isPackaged: app.isPackaged,
    getCustomPath: (agent) => settings.cliPath(agent),
  });
  const remote = new RemoteManager({
    settings,
    getLocalMcpPort: () => mcpActualPort,
    listRuns: () => runs.list(),
    isRunBusy: (runId) => engineRef?.isBusy(runId) ?? false,
    activeRunIdsForHost: (hostId) => engineRef?.activeRunIdsForHost(hostId) ?? [],
  });
  remoteRef = remote;
  remote.on('status', (st) => broadcast('remote:statusChanged', st));
  const workspaces = new WorkspaceResolver((hostId) => remote.getTransport(hostId));

  const quota = new QuotaService(() => settings.choice('antigravity')?.model);
  const availability = new AvailabilityService(quota);
  disposeDesign = registerDesignIpc(dataDir(), join(import.meta.dirname, '..', 'renderer'), () => availability.get());
  let quotaRefresh: ReturnType<typeof setTimeout> | undefined;
  quota.on('change', (value) => broadcast('quota:changed', value));
  availability.on('change', (value) => broadcast('availability:changed', value));
  app.once('will-quit', () => {
    clearTimeout(quotaRefresh);
    quota.stop();
    if (!forceQuit) {
      remote.disconnectAll();
    }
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
    projectContextFor: (ws) => contexts.scope(projectScopeFor(ws)),
    projectContextForWs: async (ws) => contexts.scope(await projectScopeForWs(ws)),
    dropContext: (scope) => contexts.drop(scope),
    availability: (refresh) => availability.get(!!refresh),
    availabilityForWorkspace: (ws, refresh) =>
      isRemoteWorkspaceUri(ws) ? remote.availabilityFor(hostOfWorkspace(ws), !!refresh) : availability.get(!!refresh),
    invalidateAvailability: () => availability.invalidate(),
    quota: () => quota.get(false),
    quotaForWorkspace: (ws) =>
      isRemoteWorkspaceUri(ws) ? remote.quotaFor(hostOfWorkspace(ws), false) : quota.get(false),
    resolveWorkspace: (uri) => workspaces.resolve(uri),
    adapterFor: (ws, agent) =>
      isRemoteWorkspaceUri(ws) ? remote.adapterFor(hostOfWorkspace(ws), agent) : adapters[agent],
    hostLabel: (hostId) => remote.getHost(hostId)?.label ?? hostId,
    onRemoteProgress: (runId, info) => {
      const conn = remote.getAnyConnection(info.hostId);
      runs.upsertRemoteCursor(runId, {
        ...info,
        ...(conn?.hostVersion ? { hostVersion: conn.hostVersion } : {}),
        ...(conn?.endpoint ? { endpoint: conn.endpoint } : {}),
      });
    },
    onRemoteRunDone: (runId, runKey) => runs.removeRemoteCursor(runId, runKey),
    clearRemoteProgress: (runId) => runs.setRemoteDetached(runId, undefined),
    acquireRemoteWorkspaceLock: (ws, ownerId) => remote.acquireWorkspaceLock(ws, ownerId),
    releaseRemoteWorkspaceLock: (ws, ownerId) => remote.releaseWorkspaceLock(ws, ownerId),
    isHostUninstalling: (hostId) => remote.isUninstalling(hostId),
    leadMcpUrl: (runId) => mcpServer.leadUrl(runId),
    teamMcpUrl: (runId) => mcpServer.teamUrl(runId),
    taskMcpUrl: (runId, taskId) => mcpServer.taskUrl(runId, taskId),
    readOnlyMcpUrl: (scope) => mcpServer.readOnlyUrl(scope),
    registerTeam: (runId, deps) => mcpServer.registerTeam(runId, deps),
    unregisterTeam: (runId) => mcpServer.unregisterTeam(runId),
    registerReadOnly: (scope) => mcpServer.registerReadOnly(scope),
    unregisterReadOnly: (scope) => mcpServer.unregisterReadOnly(scope),
    setTaskMeta: (runId, taskId, meta) => runs.setTaskMeta(runId, taskId, meta),
    handoffSummary: (runId) => runs.handoffSummary(runId),
    taskSummary: (runId, taskId) => runs.taskSummary(runId, taskId),
    allModels: () => settings.models(),
    lifecycleSettings: () => settings.lifecycle(),
    createCheckpointSnapshot: (ws, prev) =>
      isRemoteWorkspaceUri(ws)
        ? { state: 'none', reason: '远程工作区暂不支持恢复文件' }
        : checkpoints.createSnapshot(ws, prev),
    eventCount: (runId) => runs.eventCount(runId),
    lastLeadMessageId: (agent, sid, ws) =>
      !isRemoteWorkspaceUri(ws) && agent === 'claude' ? getLastClaudeMessageId(sid, ws) : Promise.resolve(undefined),
    setHeadManifest: (runId, manifestId) => runs.setHeadManifest(runId, manifestId),
    setWorkspaceHead: (ws, runId) => settings.setWorkspaceHead(ws, runId),
    setCheckpointMeta: (runId, turn, data) => runs.setCheckpointMeta(runId, turn, data),
    clearStaleNotice: (runId) => runs.clearStaleNotice(runId),
  });
  engineRef = engine;
  const branches = new BranchManager({
    runs,
    contexts,
    checkpoints,
    settings,
    engine,
    resolveWorkspace: (uri) => workspaces.resolve(uri),
  });
  const lifecycle = new LifecycleManager({
    runs,
    contexts,
    settings,
    trash,
    checkpoints,
    isBusy: (id) => engine.isBusy(id),
    isWorkspaceBusy: (ws) => engine.isWorkspaceBusy(ws),
    availability: () => availability.get(false),
    readOnlyMcpUrl: (scope) => mcpServer.readOnlyUrl(scope),
    resolveWorkspace: (uri) => workspaces.resolve(uri),
    isHostConnected: (hostId) => !!remote.getConnection(hostId),
  });
  lifecycle.scheduleStartupSweep();
  app.once('will-quit', () => {
    lifecycle.stop();
  });

  const updater = new UpdateService({
    isPackaged: app.isPackaged,
    currentVersion: app.getVersion(),
    platform: process.platform,
    userDataDir: dataDir(),
    settings,
    confirmInstall: confirmQuitForUpdateInstall,
    quitApp: () => app.quit(),
  });
  updater.on('status', (st) => broadcast('update:status', st));
  void updater.start();
  app.once('will-quit', () => {
    void updater.stop();
  });

  ipcMain.handle('update:status', () => updater.getStatus());
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:download', () => updater.download());
  ipcMain.handle('update:install', () => updater.install());
  ipcMain.handle('update:settings', () => updater.getSettings());
  ipcMain.handle('update:setSettings', (_e, s: UpdateSettings) => updater.setSettings(s));

  engine.on('event', (ev) => {
    const persisted = runs.record(ev); // 先落盘（含超长文本截断外置），再推送给界面
    send('run:event', persisted);
    if (persisted.type === 'run-finished') {
      clearTimeout(quotaRefresh);
      quotaRefresh = setTimeout(() => void quota.refreshAfterPending(), 3000);
    }
  });

  // ---- Agent 管理 ----
  // 共享同一轮 CLI 探测（不主动清缓存）；显式刷新统一通过 refresh=true 或 availability(true) 触发一次失效
  ipcMain.handle('agents:health', (_e, refresh?: boolean) => {
    if (refresh) clearCliCache();
    return Promise.all(Object.values(adapters).map((a) => a.health()));
  });
  ipcMain.handle('agents:icons', () => agentIcons());
  ipcMain.handle('agents:models', (_e, refresh?: boolean) => listModels(!!refresh));
  ipcMain.handle('agents:availability', (_e, refresh?: boolean) => availability.get(!!refresh));
  ipcMain.handle('agents:launch', (_e, agent: AgentId) => availability.launch(agent));
  ipcMain.handle('quota:get', (_e, refresh?: boolean) => quota.get(!!refresh));
  quota.start();
  void availability.get().catch(() => undefined);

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
      throw new Error('无法保存分工，请重新选择成员');
    return settings.setRoles({ mode: r.mode, manual: r.manual });
  });
  ipcMain.handle('settings:cliPaths', () => settings.cliPaths());
  ipcMain.handle('settings:setCliPath', (_e, agent: CliAgentId, filePath: string | null) =>
    applyCliPathSetting(agent, filePath, {
      validate: validateCliPath,
      savePath: (a, p) => settings.setCliPath(a, p),
      clearCache: (a) => {
        clearCliCache(a);
        clearModelsCache();
      },
      // 先 invalidate 递增代数（使旧在途探测失效），再用 get(false) 触发新一代探测并等待完成，
      // 避免再次无差别清空另一家 Agent 的 CLI 缓存
      refreshAvailability: async () => {
        availability.invalidate();
        await availability.get(false);
      },
    }),
  );
  ipcMain.handle('settings:pickCliPath', async (_e, agent: CliAgentId) => {
    if (agent !== 'claude' && agent !== 'codex') {
      throw new Error('请选择 Claude Code 或 Codex。');
    }
    const label = agent === 'claude' ? 'Claude Code' : 'Codex';
    const r = await dialog.showOpenDialog(win ?? undefined!, {
      title: `选择 ${label} 的程序文件`,
      properties: IS_MAC ? ['openFile', 'showHiddenFiles', 'treatPackageAsDirectory'] : ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: '可执行文件', extensions: ['exe'] }] } : {}),
    });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle('settings:projectRoles', (_e, ws: string) => settings.projectRoles(ws) ?? null);
  ipcMain.handle('settings:projectScope', async (_e, workspace: string) => {
    const ws = workspaces.resolve(workspace);
    if (!(await ws.exists())) throw new Error(`找不到工作区「${workspace}」，请确认文件夹位置`);
    return projectScopeForWs(ws);
  });

  // ---- 共享上下文 ----
  ipcMain.handle('context:list', (_e, scope?: string) => contexts.scope(scope).list());
  ipcMain.handle('context:set', (_e, scope: string, key: string, value: string, expectedVersion?: number) => {
    const target = contexts.scope(scope);
    if (isProjectScope(scope)) {
      const check = target.wouldExceedBudget(key, value, PROJECT_CONTEXT_BUDGET_TOKENS);
      if (check.exceeded) {
        throw new Error(
          `项目层写入被拒绝：写入后约 ${formatTokens(check.tokens)} tokens，超过项目层 ${formatTokens(check.budget)} tokens 上限。请先精简内容或删除旧条目。`,
        );
      }
    }
    return target.set(key, value, 'user', { expectedVersion });
  });
  ipcMain.handle('context:delete', (_e, scope: string, key: string) => contexts.scope(scope).delete(key));
  ipcMain.handle('context:promote', async (_e, runId: string, key: string) => {
    const wsUri = runs.workspaceOf(runId);
    if (!wsUri) throw new Error('找不到此对话的工作区，请从历史记录重新打开对话');
    const ws = workspaces.resolve(wsUri);
    if (!(await ws.exists())) throw new Error(`找不到工作区「${wsUri}」，请确认文件夹位置`);
    const entry = contexts.scope(runId).get(key);
    if (!entry) throw new Error(`对话层没有「${key}」，请刷新条目后重试`);
    const projStore = contexts.scope(await projectScopeForWs(ws));
    const check = projStore.wouldExceedBudget(key, entry.value, PROJECT_CONTEXT_BUDGET_TOKENS);
    if (check.exceeded) {
      throw new Error(
        `提升到项目层失败：写入后约 ${formatTokens(check.tokens)} tokens，超过项目层 ${formatTokens(check.budget)} tokens 上限。请先精简项目层内容。`,
      );
    }
    const res = projStore.set(key, entry.value, entry.author, { taskId: entry.taskId });
    if (!res.ok) throw new Error(`无法将「${key}」提升到项目层，请检查项目层后重试`);
    return res.entry;
  });
  ipcMain.handle('context:restore', (_e, scope: string, key: string, version: number) =>
    contexts.scope(scope).restore(key, version, 'user'),
  );

  // ---- 工作流 ----
  ipcMain.handle('workflow:list', (): Workflow[] => {
    const files = readdirSync(workflowsDir()).filter((f) => f.endsWith('.json'));
    const list = files
      .map((f) => readJsonSafe<Workflow>(join(workflowsDir(), f)))
      .filter((w): w is Workflow => !!w?.id);
    return list.length ? list : [sampleWorkflow(defaultWorkspace)];
  });
  ipcMain.handle('workflow:save', (_e, wf: Workflow) => {
    writeJsonAtomic(join(workflowsDir(), `${wf.id}.json`), wf);
  });
  ipcMain.handle('workflow:run', (_e, wf: Workflow) => {
    if (isRemoteWorkspaceUri(wf.workspace)) {
      throw new Error('工作流画布暂只支持本机工作区');
    }
    if (!existsSync(wf.workspace)) throw new Error(`找不到工作区「${wf.workspace}」，请重新选择工作区`);
    return engine.start(wf);
  });
  ipcMain.handle('workflow:cancel', (_e, runId: string) => engine.cancel(runId));
  ipcMain.handle('workflow:approve', (_e, runId: string, nodeId: string, ok: boolean) =>
    engine.approve(runId, nodeId, ok),
  );

  // ---- 运行历史 / 对话 / 分支 / 生命周期 / 回收站 ----
  ipcMain.handle('runs:list', () => runs.list());
  ipcMain.handle('runs:get', (_e, runId: string, opts?: RunsGetOptions) => runs.get(runId, opts));
  ipcMain.handle('runs:rename', (_e, runId: string, title: string) => runs.rename(runId, title));
  ipcMain.handle('runs:delete', (_e, runId: string, withBranches?: boolean) => {
    trash.deleteRun(runId, !!withBranches, (id) => engine.isBusy(id));
  });
  ipcMain.handle('runs:followUp', (_e, runId: string, nodeId: string, text: string) => {
    const info = runs.nodeSession(runId, nodeId);
    if (!info) throw new Error('找不到此节点的会话，请确认它已运行');
    return engine.followUp(runId, nodeId, info, text);
  });

  ipcMain.handle('chat:rewindPreview', (_e, runId: string, keepTurns: number) =>
    branches.rewindPreview(runId, keepTurns),
  );
  ipcMain.handle('chat:fork', (_e, runId: string, opts: ForkOptions) => branches.fork(runId, opts));
  ipcMain.handle('chat:checkout', (_e, runId: string) => branches.checkout(runId));
  ipcMain.handle('chat:checkoutPreview', (_e, runId: string) => branches.checkoutPreview(runId));
  ipcMain.handle('workspace:head', (_e, workspace: string) => branches.workspaceHead(workspace));

  ipcMain.handle('settings:lifecycle', () => settings.lifecycle());
  ipcMain.handle('settings:setLifecycle', (_e, s: LifecycleSettings) => settings.setLifecycle(s));
  ipcMain.handle('runs:unarchive', (_e, runId: string) => lifecycle.unarchive(runId));
  ipcMain.handle('runs:relocate', (_e, oldWorkspace: string, newWorkspace: string) =>
    lifecycle.relocate(oldWorkspace, newWorkspace),
  );
  ipcMain.handle('trash:list', () => trash.list());
  ipcMain.handle('trash:restore', (_e, id: string) => trash.restore(id));
  ipcMain.handle('trash:purge', (_e, id?: string) => {
    trash.purge(id);
    lifecycle.runCheckpointGc();
  });

  // ---- 对话任务（统筹 + 排队 + 单任务停止 + 附件） ----
  ipcMain.handle('chat:start', async (_e, workspace: string, text: string, opts?: ChatSendOptions) => {
    const ws = workspaces.resolve(workspace);
    if (!(await ws.exists())) throw new Error(`找不到工作区「${workspace}」，请确认文件夹位置`);
    // 预先确保 .triumvir/project.json 并缓存远程 projectId，供 MCP 路由同步解析项目层上下文
    await ensureProjectIdWs(ws).catch(() => undefined);
    return engine.startChat(workspace, text, opts);
  });
  ipcMain.handle('chat:send', (_e, runId: string, text: string, opts?: ChatSendOptions) =>
    engine.chatSend(runId, text, opts),
  );
  ipcMain.handle('chat:queueEdit', (_e, runId: string, id: string, text: string) => engine.queueEdit(runId, id, text));
  ipcMain.handle('chat:queueWithdraw', (_e, runId: string, id: string) => engine.queueWithdraw(runId, id));
  ipcMain.handle('task:cancel', (_e, runId: string, taskId: string) => engine.taskCancel(runId, taskId));
  ipcMain.handle('run:permission', (_e, requestId: string, allow: boolean) => engine.respondPermission(requestId, allow));

  // ---- 远程工作区（§9 / contract-w3） ----
  ipcMain.handle('remote:hosts', () => remote.listHosts());
  ipcMain.handle('remote:addHost', (_e, h: unknown) => remote.addHost(validateAddManualInput(h)));
  ipcMain.handle('remote:removeHost', (_e, hostId: unknown) => remote.removeHost(assertValidHostId(hostId)));
  ipcMain.handle('remote:updateHost', (_e, hostId: unknown, patch: unknown) =>
    remote.updateHost(assertValidHostId(hostId), validateRemoteHostPatch(patch)),
  );
  ipcMain.handle('remote:setHidden', (_e, hostId: unknown, hidden: unknown) =>
    remote.setHidden(assertValidHostId(hostId), assertStrictBoolean(hidden, 'hidden')),
  );
  ipcMain.handle('remote:usage', (_e, hostId: unknown) => remote.usage(assertValidHostId(hostId)));
  ipcMain.handle('remote:uninstall', (_e, hostId: unknown) => remote.uninstall(assertValidHostId(hostId)));
  ipcMain.handle('remote:connect', (_e, hostId: unknown) => remote.connect(assertValidHostId(hostId)));
  ipcMain.handle('remote:disconnect', (_e, hostId: unknown) => remote.disconnect(assertValidHostId(hostId)));
  ipcMain.handle('remote:trust', (_e, hostId: unknown, fingerprint: unknown) => {
    const safeId = assertValidHostId(hostId);
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) throw new Error('无效的主机指纹');
    return remote.trust(safeId, fingerprint);
  });
  ipcMain.handle('remote:status', (_e, hostId?: unknown) =>
    remote.status(hostId === undefined ? undefined : assertValidHostId(hostId)),
  );
  ipcMain.handle('remote:check', (_e, hostId: unknown) => remote.check(assertValidHostId(hostId)));
  ipcMain.handle('remote:list', (_e, hostId: unknown, dirPath?: unknown) => {
    const safeId = assertValidHostId(hostId);
    if (dirPath !== undefined && typeof dirPath !== 'string') throw new Error('无效的目录路径');
    return remote.listDir(safeId, dirPath);
  });
  ipcMain.handle('remote:forward', (_e, hostId: unknown, url: unknown) => {
    const safeId = assertValidHostId(hostId);
    if (typeof url !== 'string' || !url.trim()) throw new Error('无效的访问地址');
    return remote.forward(safeId, url);
  });
  ipcMain.handle('remote:openTerminal', (_e, hostId: unknown) => remote.openTerminal(assertValidHostId(hostId)));

  // 启动时自动重连并补齐上次退出选择“让远程任务继续运行”的多游标对话记录（contract-w3 #6 / review-w3 #7/#8/#9）
  const detachedRemotes = runs.detachedRemoteRuns();
  if (detachedRemotes.length > 0) {
    void (async () => {
      const connectWithRetry = async (
        hostId: string,
        endpoint?: string,
      ): Promise<{ conn: import('./remote/connection').RemoteConnection; dedicated: boolean } | null> => {
        const backoffs = [0, 1500, 4000];
        for (const delay of backoffs) {
          if (delay > 0) await sleep(delay);
          try {
            const st = await remote.connect(hostId);
            if (st.state !== 'connected') continue;
            const mainConn = remote.getConnection(hostId);
            if (!mainConn) continue;
            // 若记录了旧版已退位 daemon 的独立 endpoint，单独 attach 该 endpoint 以免覆盖新版主连接
            if (endpoint && mainConn.endpoint && endpoint !== mainConn.endpoint) {
              try {
                const sideConn = await remote.connectToEndpoint(hostId, endpoint);
                return { conn: sideConn, dedicated: true };
              } catch {
                // 旧版 daemon 可能已自行退出，回退检查主连接
              }
            }
            return { conn: mainConn, dedicated: false };
          } catch {
            // 下一次退避重试
          }
        }
        return null;
      };

      for (const item of detachedRemotes) {
        try {
          if (remote.getHost(item.hostId)?.hidden) {
            runs.markInterrupted(item.runId);
            continue;
          }
          const attached = await connectWithRetry(item.hostId, item.endpoint);
          if (!attached) {
            runs.markInterrupted(item.runId);
            continue;
          }
          const { conn, dedicated } = attached;
          const activeKeys = new Set(item.cursors.map((c) => c.runKey));
          const hasLead = item.cursors.some((c) => c.nodeId === 'lead');
          const unsubs: Array<() => void> = [];
          const recoveredAbort = new AbortController();
          let runFinalized = false;

          const unregisterCancel = engine.registerRecoveredCancel(item.runId, () => {
            recoveredAbort.abort();
            for (const runKey of activeKeys) {
              conn.cancelRun(runKey);
            }
          });

          const cleanupAll = (): void => {
            while (unsubs.length) unsubs.pop()?.();
            unregisterCancel();
            if (dedicated) conn.disconnect();
          };

          const finalizeRun = (ok: boolean, error?: string): void => {
            if (runFinalized) return;
            runFinalized = true;
            if (runs.getMeta(item.runId)?.summary.status === 'running') {
              const finEv = runs.record({
                type: 'run-finished',
                ok,
                ...(error ? { error } : {}),
                runId: item.runId,
                ts: Date.now(),
              });
              send('run:event', finEv);
            }
            cleanupAll();
          };

          const handleCursorEvent = (
            cursor: (typeof item.cursors)[number],
            note: import('../host/rpc').AgentEventNotification,
          ): void => {
            const ev = note.event;
            if (ev.kind === 'end') {
              const stateEv = runs.record({
                type: 'node-state',
                nodeId: cursor.nodeId,
                state: ev.ok ? 'done' : 'failed',
                runId: item.runId,
                ts: Date.now(),
              });
              send('run:event', stateEv);
              activeKeys.delete(cursor.runKey);
              runs.removeRemoteCursor(item.runId, cursor.runKey);
              // 仅在统筹结束（或本 run 仅含非 lead 节点且全部结束）时收束整场对话
              if (cursor.nodeId === 'lead' || (!hasLead && activeKeys.size === 0)) {
                finalizeRun(ev.ok, ev.error);
              } else if (activeKeys.size === 0) {
                cleanupAll();
              }
              return;
            }
            const persisted = runs.record({
              type: 'node-event',
              nodeId: cursor.nodeId,
              event: ev,
              runId: item.runId,
              ts: Date.now(),
            });
            send('run:event', persisted);
            // 仅在事件成功落盘后推进该游标的已提交 lastSeq
            runs.upsertRemoteCursor(item.runId, {
              hostId: item.hostId,
              runKey: cursor.runKey,
              nodeId: cursor.nodeId,
              lastSeq: note.seq,
              ...(cursor.agent ? { agent: cursor.agent } : {}),
              ...(conn.hostVersion ? { hostVersion: conn.hostVersion } : {}),
              ...(conn.endpoint ? { endpoint: conn.endpoint } : {}),
            });
          };

          // 先以 initialReplay=true 登记所有游标订阅（缓冲直播），再执行有序 replay，杜绝漏事件窗口
          for (const cursor of item.cursors) {
            const unsub = conn.subscribeRun(
              {
                runKey: cursor.runKey,
                lastSeq: cursor.lastSeq,
                onEvent: (note) => handleCursorEvent(cursor, note),
                onPermission: (tool, input, meta) =>
                  engine.requestRecoveredPermission(
                    item.runId,
                    cursor.nodeId,
                    item.workspace,
                    conn.platform,
                    tool,
                    input,
                    meta,
                    recoveredAbort.signal,
                  ),
                onPermissionResolved: (info) => {
                  engine.resolveRemotePermission(info.requestId, info.allow, !!info.expired);
                },
                onFatalDisconnect: (err) => {
                  activeKeys.delete(cursor.runKey);
                  if (cursor.nodeId === 'lead' || activeKeys.size === 0) {
                    finalizeRun(false, err.message);
                  }
                },
              },
              { initialReplay: true },
            );
            unsubs.push(unsub);
          }

          let anyFound = false;
          for (const cursor of item.cursors) {
            const rep = await conn.completeInitialReplay(cursor.runKey);
            if (rep.found) {
              anyFound = true;
            } else {
              activeKeys.delete(cursor.runKey);
              runs.removeRemoteCursor(item.runId, cursor.runKey);
            }
          }

          if (!anyFound && !runFinalized) {
            cleanupAll();
            runs.markInterrupted(item.runId);
          } else if (activeKeys.size === 0 && !runFinalized) {
            cleanupAll();
          }
        } catch {
          runs.markInterrupted(item.runId);
        }
      }
    })();
  }

  ipcMain.handle('app:pickDirectory', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('app:info', () => ({ mcpUrl, defaultWorkspace }));

  // ---- 产物：打开文件 / 在访达中显示 / 打开本地服务地址 ----
  // 路径来自 Agent 的申报，用 realpath 严格约束在工作区内（阻断符号链接越界）
  const inside = (workspace: string, p: string): string => {
    const full = resolve(workspace, p);
    const rel = relative(resolve(workspace), full);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('请选择工作区内的文件');
    if (!existsSync(full)) throw new Error(`找不到文件「${p}」，请确认文件位置`);
    const wsReal = realpathSync(workspace);
    const fullReal = realpathSync(full);
    const realRel = relative(wsReal, fullReal);
    if (realRel.startsWith('..') || isAbsolute(realRel)) throw new Error('请选择工作区内的文件');
    return fullReal;
  };
  ipcMain.handle('app:openPath', async (_e, workspace: string, p: string) => {
    if (isRemoteWorkspaceUri(workspace)) {
      const localPath = await remote.downloadRemoteFile(workspace, p);
      const err = await shell.openPath(localPath);
      if (err) throw new Error(err);
      return;
    }
    const err = await shell.openPath(inside(workspace, p));
    if (err) throw new Error(err);
  });
  ipcMain.handle('app:revealPath', async (_e, workspace: string, p: string) => {
    if (isRemoteWorkspaceUri(workspace)) {
      const { url, remotePath } = remote.vscodeRemoteUrl(workspace, p);
      try {
        await shell.openExternal(url);
      } catch {
        throw new Error(`无法在 VS Code 中打开远程路径「${remotePath}」。可连接到设备后手动打开。`);
      }
      return;
    }
    shell.showItemInFolder(inside(workspace, p));
  });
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

async function loadMainWindow(window: BrowserWindow): Promise<void> {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  const renderer = join(import.meta.dirname, '../renderer/index.html');
  const load = () => devUrl ? window.loadURL(devUrl) : window.loadFile(renderer);
  try {
    await load();
  } catch (firstError) {
    if (quitting || window.isDestroyed()) return;
    console.warn('[main-window] Initial navigation failed, retrying:', firstError);
    await sleep(500);
    if (quitting || window.isDestroyed()) return;
    try {
      await load();
    } catch (error) {
      if (quitting || window.isDestroyed()) return;
      console.error('[main-window] Navigation retry failed:', error);
      dialog.showErrorBox('Triumvir 界面加载失败', String(error));
    }
  }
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
      ? ({ titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 17 } } as const)
      : ({
          x,
          y,
          titleBarStyle: 'hidden',
          titleBarOverlay: titleBarOverlay(),
          autoHideMenuBar: true,
        } as const)),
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
  win.on('close', (e) => {
    // Windows 关闭窗口即退出应用；macOS 关闭窗口不退出，但若已触发 quit 或非 macOS 则需确认
    if (!IS_MAC && !confirmQuitIfRunning()) {
      e.preventDefault();
    }
  });
  win.once('closed', () => {
    win = null;
    if (!IS_MAC && !quitting) app.quit();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[main-window] Renderer process gone:', details);
  });
  void loadMainWindow(win);
}

app.on('before-quit', (e) => {
  if (!confirmQuitIfRunning()) {
    e.preventDefault();
    return;
  }
  quitting = true;
  disposeDesign?.();
});

protocol.registerSchemesAsPrivileged([{
  scheme: VIDEO_SCHEME,
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
}]);

app.whenReady().then(async () => {
  if (IS_MAC && !app.isPackaged && existsSync(iconPath)) app.dock?.setIcon(iconPath);
  try {
    await bootstrap();
  } catch (err) {
    dialog.showErrorBox('Triumvir 启动失败', String(err));
  }
  if (quitting) return;
  createWindow();
  if (!IS_MAC) nativeTheme.on('updated', syncTitleBarOverlay);
  app.on('activate', () => {
    if (!quitting && (!win || win.isDestroyed())) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!IS_MAC && !quitting) app.quit();
});
