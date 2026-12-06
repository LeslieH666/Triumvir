import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateChannel, UpdateSettings, UpdateStatus } from '@shared/types';
import { DEFAULT_LAN_PORT, LanReleaseServer } from './lanServer';
import type { MacLatestManifest, MacManifestDiff, WinLatestManifest } from './manifest';
import {
  acquireMacUpdateLock,
  applyMacDeltaUpdate,
  cleanupStaleMacStagingDirs,
  computeMacUpdatePlan,
  createMacStagingAppPath,
  isMacAppWritable,
  MAC_INVALID_MANIFEST_ERROR,
  MAC_STAGED_UNAVAILABLE_ERROR,
  READONLY_APP_ERROR,
  resolveCurrentMacAppPath,
  safeRemoveStagingPath,
  spawnMacSwapHelper,
  validateMacManifestStructure,
  type ApplyMacUpdateOptions,
  type SwapHelperOptions,
} from './macUpdater';
import { isBetaVersion, isNewerVersion } from './semver';
import {
  DEFAULT_RELEASE_DIR,
  formatSourceLabel,
  mapNetworkErrorMessage,
  resolveSourceBase,
  UpdateSourceClient,
  type FetchOptions,
} from './source';
import { WinUpdaterDriver, type WinUpdaterDriverHooks } from './winUpdater';

const STARTUP_CHECK_DELAY_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647; // Node setTimeout 32-bit 有符号上限
const SWITCH_TO_STABLE_NOTE = '切换到正式版将在下一个正式版发布时生效';

export interface UpdateSettingsRepo {
  update(defaultChannel?: UpdateChannel): UpdateSettings;
  setUpdate(s: UpdateSettings): UpdateSettings;
}

export interface UpdateServiceDeps {
  isPackaged: boolean;
  currentVersion: string;
  platform: NodeJS.Platform;
  userDataDir: string;
  settings: UpdateSettingsRepo;
  /** 退出并安装前确认（有运行中任务时由主进程弹窗确认；返回 false 表示用户取消） */
  confirmInstall?: () => Promise<boolean> | boolean;
  /** 触发应用退出（通常为 () => app.quit()） */
  quitApp?: () => void;
  /** 可覆盖当前 macOS .app 路径（测试用） */
  macAppPath?: string;
  /** 局域网静态服务端口（默认 47900） */
  lanPort?: number;
  /** 可选传递给 UpdateSourceClient 的网络/GitHub 选项（测试用） */
  sourceClientOptions?: FetchOptions;
  /** 可选覆盖 macOS 增量更新钩子（测试用，避免执行真实 codesign 或控制并发时序） */
  macUpdateHooks?: Pick<ApplyMacUpdateOptions, 'signApp' | 'verifyApp' | 'getAppSignatureInfo' | 'cloneApp'>;
  /** 可选覆盖 macOS 切换 helper 启动函数（测试用） */
  spawnMacSwapHelper?: (opts: SwapHelperOptions) => string;
  /** 可选覆盖 Windows 更新驱动底层实例工厂（测试用） */
  winDriverHooks?: WinUpdaterDriverHooks;
}

function isGithubSource(source?: string): boolean {
  try {
    return resolveSourceBase(source ?? '').kind === 'github';
  } catch {
    return false;
  }
}

function errorMessage(err: unknown, source?: string): string {
  return mapNetworkErrorMessage(err, isGithubSource(source), 'UpdateService');
}

/**
 * 应用内更新服务：管理状态机、定时检查、macOS 文件级增量更新、Windows NSIS 差分更新与局域网只读分发。
 */
export class UpdateService extends EventEmitter {
  private status: UpdateStatus;
  private lanServer: LanReleaseServer | null = null;
  private winDriver: WinUpdaterDriver | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private checkInFlight: Promise<UpdateStatus> | null = null;
  private downloadInFlight: Promise<UpdateStatus> | null = null;
  /** 设置修订号：切换来源或通道时递增，丢弃旧修订号下晚到的检查/下载结果 */
  private settingsRevision = 0;
  /** 下载代数计数：每次新下载或切换来源/通道时递增，作废上一代下载任务 */
  private downloadGeneration = 0;
  private activeDownloadAbort: AbortController | null = null;
  /** 当前仍在运行中的 macOS 下载任务各自的暂存路径（用于防误删与任务隔离） */
  private readonly activeMacStagingPaths = new Set<string>();

  // macOS 已检查/已暂存的更新上下文
  private pendingMacPlan: {
    revision: number;
    channel: UpdateChannel;
    source: string;
    client: UpdateSourceClient;
    manifest: MacLatestManifest;
    diff: MacManifestDiff;
    appPath: string;
  } | null = null;
  private stagedMacApp: {
    appPath: string;
    stagedPath: string;
    taskId: string;
    expectedTeamId: string | null;
    revision: number;
    generation: number;
    version: string;
  } | null = null;
  // Windows 已检查的更新上下文（用于确认下载完成时版本、通道、来源一致）
  private pendingWinPlan: {
    revision: number;
    channel: UpdateChannel;
    source: string;
    version: string;
  } | null = null;

  constructor(private readonly deps: UpdateServiceDeps) {
    super();
    const initialSettings = this.currentSettings();
    this.status = {
      phase: deps.isPackaged ? 'idle' : 'unsupported',
      currentVersion: deps.currentVersion,
      channel: initialSettings.channel,
      sourceLabel: formatSourceLabel(initialSettings.source),
    };
  }

  private currentSettings(): UpdateSettings {
    const fallbackChannel: UpdateChannel = isBetaVersion(this.deps.currentVersion) ? 'beta' : 'stable';
    return this.deps.settings.update(fallbackChannel);
  }

  getStatus(): UpdateStatus {
    return { ...this.status };
  }

  getSettings(): UpdateSettings {
    return this.currentSettings();
  }

  /** 返回当前 ready 状态记录的 macOS 已校验暂存路径（未 ready 时返回 null） */
  getStagedMacAppPath(): string | null {
    return this.stagedMacApp?.stagedPath ?? null;
  }

  private protectedMacStagingPaths(extraPath?: string): string[] {
    const keep: string[] = [...this.activeMacStagingPaths];
    if (this.stagedMacApp?.stagedPath) {
      keep.push(this.stagedMacApp.stagedPath);
    }
    if (extraPath) {
      keep.push(extraPath);
    }
    return keep;
  }

  private cleanupStaleMacStaging(appPath: string | null | undefined, extraPreserve?: string): void {
    if (this.deps.platform !== 'darwin' || !appPath) return;
    cleanupStaleMacStagingDirs(appPath, this.protectedMacStagingPaths(extraPreserve));
  }

  private cancelInFlightDownload(): void {
    this.downloadGeneration += 1;
    const ctrl = this.activeDownloadAbort;
    this.activeDownloadAbort = null;
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
    }
    this.winDriver?.cancelActiveDownload();
    this.downloadInFlight = null;
  }

  private discardReadyMacStagedApp(): void {
    const prevPath = this.stagedMacApp?.stagedPath ?? null;
    this.stagedMacApp = null;
    if (prevPath) {
      try {
        safeRemoveStagingPath(prevPath);
      } catch {
        // 忽略过期暂存清理异常
      }
    }
  }

  private publishStatus(patch: Partial<UpdateStatus>): UpdateStatus {
    const settings = this.currentSettings();
    this.status = {
      ...this.status,
      ...patch,
      currentVersion: this.deps.currentVersion,
      channel: settings.channel,
      lanUrl: this.lanServer?.lanUrl,
      sourceLabel: formatSourceLabel(settings.source),
    };
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async start(): Promise<void> {
    try {
      await this.syncLanServer();
    } catch (err) {
      console.warn('[update] 启动局域网分发服务失败:', errorMessage(err));
    }
    if (!this.deps.isPackaged) {
      this.publishStatus({ phase: 'unsupported' });
      return;
    }
    if (this.deps.platform === 'darwin') {
      const appPath = this.deps.macAppPath ?? resolveCurrentMacAppPath();
      this.cleanupStaleMacStaging(appPath);
    }
    this.scheduleTimers();
  }

  async stop(): Promise<void> {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.cancelInFlightDownload();
    await this.lanServer?.stop();
    this.lanServer = null;
    await this.winDriver?.dispose();
    this.winDriver = null;
  }

  private scheduleTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (!this.deps.isPackaged) return;

    const { checkIntervalHours } = this.currentSettings();
    if (checkIntervalHours <= 0) return;

    this.startupTimer = setTimeout(() => {
      void this.runBackgroundCheck().catch(() => undefined);
    }, STARTUP_CHECK_DELAY_MS);
    this.startupTimer.unref?.();

    const intervalMs = Math.min(MAX_TIMEOUT_MS, Math.max(60_000, Math.round(checkIntervalHours * 3600 * 1000)));
    this.intervalTimer = setInterval(() => {
      void this.runBackgroundCheck().catch(() => undefined);
    }, intervalMs);
    this.intervalTimer.unref?.();
  }

  /** 定时后台检查：在 ready / downloading / installing 阶段直接跳过，绝不覆盖正在下载或已就绪的更新状态 */
  async runBackgroundCheck(): Promise<UpdateStatus> {
    if (
      this.status.phase === 'ready' ||
      this.status.phase === 'downloading' ||
      this.status.phase === 'installing'
    ) {
      return this.getStatus();
    }
    return this.runCheck(true, true);
  }

  private async syncLanServer(): Promise<void> {
    const settings = this.currentSettings();
    const releaseDir = DEFAULT_RELEASE_DIR();

    if (!settings.serveOnLan) {
      if (this.lanServer) {
        await this.lanServer.stop();
        this.lanServer = null;
      }
      return;
    }

    if (!this.lanServer) {
      this.lanServer = new LanReleaseServer(releaseDir, '0.0.0.0', this.deps.lanPort ?? DEFAULT_LAN_PORT);
      try {
        await this.lanServer.start();
      } catch (err) {
        this.lanServer = null;
        throw new Error(`启动局域网更新服务失败（端口 ${this.deps.lanPort ?? DEFAULT_LAN_PORT}）：${errorMessage(err)}`);
      }
    } else {
      this.lanServer.setRootDir(releaseDir);
    }
  }

  async setSettings(next: UpdateSettings): Promise<UpdateSettings> {
    const prev = this.currentSettings();
    const saved = this.deps.settings.setUpdate(next);

    let lanError: string | undefined;
    try {
      await this.syncLanServer();
    } catch (err) {
      // 保留其它设置，但关闭 serveOnLan 并返回明确错误
      this.deps.settings.setUpdate({ ...saved, serveOnLan: false });
      lanError = errorMessage(err);
    }

    const channelChanged = prev.channel !== saved.channel;
    const sourceChanged = prev.source !== saved.source;
    if (channelChanged || sourceChanged) {
      this.settingsRevision += 1;
      this.pendingMacPlan = null;
      this.pendingWinPlan = null;
      this.checkInFlight = null;
      if (this.status.phase !== 'installing') {
        this.cancelInFlightDownload();
        this.discardReadyMacStagedApp();
        if (this.winDriver) {
          void this.winDriver.resetForSourceOrChannelChange();
        }
      }
      if (this.deps.isPackaged && this.status.phase !== 'installing') {
        const switchingBetaToStable = saved.channel === 'stable' && isBetaVersion(this.deps.currentVersion);
        this.publishStatus({
          phase: switchingBetaToStable ? 'up-to-date' : 'idle',
          version: undefined,
          notes: switchingBetaToStable ? SWITCH_TO_STABLE_NOTE : undefined,
          releasedAt: undefined,
          downloadBytes: undefined,
          fullBytes: undefined,
          progress: undefined,
          error: undefined,
        });
      } else {
        this.publishStatus({});
      }
    } else {
      this.publishStatus({});
    }

    this.scheduleTimers();
    if (lanError) {
      throw new Error(lanError);
    }
    return this.currentSettings();
  }

  async check(): Promise<UpdateStatus> {
    return this.runCheck(true, false);
  }

  private async runCheck(allowAutoDownload: boolean, isBackground = false): Promise<UpdateStatus> {
    if (!this.deps.isPackaged) {
      return this.publishStatus({ phase: 'unsupported' });
    }
    if (
      this.status.phase === 'downloading' ||
      this.status.phase === 'installing' ||
      (isBackground && this.status.phase === 'ready')
    ) {
      return this.getStatus();
    }
    if (this.checkInFlight) return this.checkInFlight;

    const rev = this.settingsRevision;
    const run = this.doCheck(rev, allowAutoDownload, isBackground).finally(() => {
      if (this.checkInFlight === run) {
        this.checkInFlight = null;
      }
    });
    this.checkInFlight = run;
    return run;
  }

  private async doCheck(rev: number, allowAutoDownload: boolean, isBackground: boolean): Promise<UpdateStatus> {
    if (
      this.status.phase === 'downloading' ||
      this.status.phase === 'installing' ||
      (isBackground && this.status.phase === 'ready')
    ) {
      return this.getStatus();
    }
    const settings = this.currentSettings();
    this.publishStatus({
      phase: 'checking',
      error: undefined,
      progress: undefined,
    });

    try {
      if (this.deps.platform === 'darwin') {
        return await this.checkMac(settings, rev, allowAutoDownload);
      }
      if (this.deps.platform === 'win32') {
        return await this.checkWin(settings, rev, allowAutoDownload);
      }
      throw new Error(`当前平台暂不支持应用内更新: ${this.deps.platform}`);
    } catch (err) {
      if (rev !== this.settingsRevision) {
        return this.getStatus();
      }
      return this.publishStatus({
        phase: 'error',
        error: errorMessage(err, settings.source),
        checkedAt: Date.now(),
      });
    }
  }

  private handleNoNewerVersion(settings: UpdateSettings): UpdateStatus {
    const switchingBetaToStable = settings.channel === 'stable' && isBetaVersion(this.deps.currentVersion);
    return this.publishStatus({
      phase: 'up-to-date',
      version: undefined,
      notes: switchingBetaToStable ? SWITCH_TO_STABLE_NOTE : undefined,
      releasedAt: undefined,
      downloadBytes: undefined,
      fullBytes: undefined,
      progress: undefined,
      error: undefined,
      checkedAt: Date.now(),
    });
  }

  private async checkMac(settings: UpdateSettings, rev: number, allowAutoDownload: boolean): Promise<UpdateStatus> {
    const client = new UpdateSourceClient(settings.source, this.deps.sourceClientOptions);
    const manifest = await client.readJson<MacLatestManifest>(`${settings.channel}/latest-mac.json`);
    if (rev !== this.settingsRevision) return this.getStatus();
    if (!manifest?.version || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
      console.error('[update][mac-manifest] 更新清单缺少版本号或文件列表');
      throw new Error(MAC_INVALID_MANIFEST_ERROR);
    }
    // 读取清单时即校验所有文件 SHA-256、blobLocations 键、符号链接目标与目录结构
    validateMacManifestStructure(manifest.files, undefined, manifest.blobLocations);

    // 不提示降级
    if (!isNewerVersion(manifest.version, this.deps.currentVersion)) {
      if (rev !== this.settingsRevision) return this.getStatus();
      this.pendingMacPlan = null;
      return this.handleNoNewerVersion(settings);
    }

    const appPath = this.deps.macAppPath ?? resolveCurrentMacAppPath();
    if (!appPath) {
      throw new Error('无法定位当前 Triumvir.app 路径');
    }

    const { diff } = await computeMacUpdatePlan(appPath, manifest);
    if (rev !== this.settingsRevision) return this.getStatus();

    this.pendingMacPlan = {
      revision: rev,
      channel: settings.channel,
      source: settings.source,
      client,
      manifest,
      diff,
      appPath,
    };

    const next = this.publishStatus({
      phase: 'available',
      version: manifest.version,
      notes: manifest.notes,
      releasedAt: manifest.releasedAt,
      downloadBytes: diff.downloadBytes,
      fullBytes: manifest.fullBytes,
      progress: undefined,
      error: undefined,
      checkedAt: Date.now(),
    });

    if (allowAutoDownload && settings.autoDownload && rev === this.settingsRevision) {
      return await this.download();
    }
    return next;
  }

  private getWinDriver(): WinUpdaterDriver {
    if (!this.winDriver) {
      this.winDriver = new WinUpdaterDriver(
        this.deps.userDataDir,
        this.deps.sourceClientOptions,
        this.deps.winDriverHooks,
      );
    }
    return this.winDriver;
  }

  private winCallbacks(rev: number, source: string, gen?: number) {
    const isCurrent = (): boolean =>
      rev === this.settingsRevision && (gen === undefined || gen === this.downloadGeneration);
    return {
      onProgress: (progress: number, transferred?: number, total?: number) => {
        if (!isCurrent()) return;
        if (this.status.phase === 'downloading') {
          this.publishStatus({
            progress,
            ...(total ? { downloadBytes: total } : {}),
            ...(transferred !== undefined && !total ? {} : {}),
          });
        }
      },
      onDownloaded: () => {
        // ready 状态仅在当前代 download() Promise 正常结束且核对版本/通道/来源一致后由服务设置，
        // 绝不从事件监听器直接切入 ready（防止旧 NsisUpdater 实例晚到事件污染状态）。
        if (!isCurrent()) return;
      },
      onError: (err: Error) => {
        if (!isCurrent()) return;
        // 仅记录或同步进行中下载/安装之外的异步错误；doCheck/doDownload 的 catch 会统一收敛状态
        console.warn('[update][win-event] updater error:', errorMessage(err, source));
      },
    };
  }

  private async checkWin(settings: UpdateSettings, rev: number, allowAutoDownload: boolean): Promise<UpdateStatus> {
    const driver = this.getWinDriver();
    const cb = this.winCallbacks(rev, settings.source);
    const client = new UpdateSourceClient(settings.source, this.deps.sourceClientOptions);
    const available = await driver.check(settings.source, settings.channel, cb, client);
    if (rev !== this.settingsRevision) return this.getStatus();

    if (!available || !isNewerVersion(available.version, this.deps.currentVersion)) {
      // 若通道内有 latest-win.json 但版本更低，同样遵守不提示降级原则
      this.pendingWinPlan = null;
      return this.handleNoNewerVersion(settings);
    }

    let extra: WinLatestManifest | null = null;
    if (!available.notes || !available.releasedAt || !available.fullBytes) {
      try {
        extra = await client.readJson<WinLatestManifest>(`${settings.channel}/latest-win.json`);
      } catch {
        // 可选
      }
      if (rev !== this.settingsRevision) return this.getStatus();
    }

    this.pendingWinPlan = {
      revision: rev,
      channel: settings.channel,
      source: settings.source,
      version: available.version,
    };

    const next = this.publishStatus({
      phase: 'available',
      version: available.version,
      notes: available.notes ?? extra?.notes,
      releasedAt: available.releasedAt ?? extra?.releasedAt,
      downloadBytes: available.downloadBytes,
      fullBytes: available.fullBytes ?? extra?.fullBytes,
      progress: undefined,
      error: undefined,
      checkedAt: Date.now(),
    });

    if (allowAutoDownload && settings.autoDownload && rev === this.settingsRevision) {
      return await this.download();
    }
    return next;
  }

  async download(): Promise<UpdateStatus> {
    if (!this.deps.isPackaged) {
      return this.publishStatus({ phase: 'unsupported' });
    }
    if (this.downloadInFlight) return this.downloadInFlight;
    if (this.status.phase === 'ready') return this.getStatus();

    const rev = this.settingsRevision;
    this.downloadGeneration += 1;
    const gen = this.downloadGeneration;
    const prevAbort = this.activeDownloadAbort;
    const abortController = new AbortController();
    this.activeDownloadAbort = abortController;
    if (prevAbort && !prevAbort.signal.aborted) {
      prevAbort.abort();
    }

    const run = this.doDownload(rev, gen, abortController).finally(() => {
      if (this.downloadInFlight === run) {
        this.downloadInFlight = null;
      }
      if (this.activeDownloadAbort === abortController) {
        this.activeDownloadAbort = null;
      }
    });
    this.downloadInFlight = run;
    return run;
  }

  private async doDownload(rev: number, gen: number, abortController: AbortController): Promise<UpdateStatus> {
    const isCurrent = (): boolean =>
      rev === this.settingsRevision && gen === this.downloadGeneration && !abortController.signal.aborted;

    if (!isCurrent()) return this.getStatus();
    if (this.status.phase === 'ready') return this.getStatus();
    if (this.status.phase !== 'available') {
      await this.runCheck(false);
      if (!isCurrent()) return this.getStatus();
    }
    const postCheck = this.getStatus();
    if (postCheck.phase === 'ready') return postCheck;
    if (postCheck.phase !== 'available') {
      return postCheck;
    }

    if (this.deps.platform === 'darwin') {
      const plan = this.pendingMacPlan;
      if (!plan || plan.revision !== rev) {
        return this.publishStatus({ phase: 'error', error: '请先检查更新' });
      }
      if (!isMacAppWritable(plan.appPath)) {
        return this.publishStatus({ phase: 'error', error: READONLY_APP_ERROR });
      }

      const updateLock = acquireMacUpdateLock(plan.appPath);
      if (!updateLock) {
        return this.publishStatus({ phase: 'error', error: '另一个 Triumvir 实例正在更新，请稍后再试' });
      }

      const taskId = `r${rev}-g${gen}-${randomUUID().slice(0, 8)}`;
      const stagedAppPath = createMacStagingAppPath(plan.appPath, taskId);
      this.activeMacStagingPaths.add(stagedAppPath);
      let expectedTeamId: string | null = null;

      try {
        this.cleanupStaleMacStaging(plan.appPath, stagedAppPath);

        this.publishStatus({ phase: 'downloading', progress: 0, error: undefined });
        const blobsDir = join(this.deps.userDataDir, 'updates', 'mac-blobs');
        const stagedPath = await applyMacDeltaUpdate({
          currentAppPath: plan.appPath,
          stagedAppPath,
          taskId,
          signal: abortController.signal,
          blobsDir,
          channel: plan.channel,
          manifest: plan.manifest,
          diff: plan.diff,
          source: plan.client,
          ...this.deps.macUpdateHooks,
          onVerifiedSignature: (info) => {
            expectedTeamId = info.kind === 'team' ? info.teamId : null;
          },
          onProgress: (done, total) => {
            if (!isCurrent()) return;
            const ratio = total > 0 ? Math.min(1, done / total) : 1;
            this.publishStatus({ phase: 'downloading', progress: ratio });
          },
        });
        if (!isCurrent()) {
          try {
            safeRemoveStagingPath(stagedPath);
          } catch {
            // 忽略过期暂存清理异常
          }
          return this.getStatus();
        }
        const prevReadyPath = this.stagedMacApp?.stagedPath;
        if (prevReadyPath && prevReadyPath !== stagedPath) {
          try {
            safeRemoveStagingPath(prevReadyPath);
          } catch {
            // 忽略旧 ready 暂存清理异常
          }
        }
        this.stagedMacApp = {
          appPath: plan.appPath,
          stagedPath,
          taskId,
          expectedTeamId,
          revision: rev,
          generation: gen,
          version: plan.manifest.version,
        };
        return this.publishStatus({
          phase: 'ready',
          version: plan.manifest.version,
          progress: 1,
          error: undefined,
        });
      } catch (err) {
        try {
          safeRemoveStagingPath(stagedAppPath);
        } catch {
          // 忽略失败任务自有暂存目录的清理异常
        }
        if (!isCurrent()) return this.getStatus();
        this.stagedMacApp = null;
        return this.publishStatus({ phase: 'error', error: errorMessage(err, plan.source) });
      } finally {
        this.activeMacStagingPaths.delete(stagedAppPath);
        updateLock.release();
      }
    }

    if (this.deps.platform === 'win32') {
      const settings = this.currentSettings();
      const plan = this.pendingWinPlan;
      if (
        !plan ||
        plan.revision !== rev ||
        plan.source !== settings.source ||
        plan.channel !== settings.channel
      ) {
        return this.publishStatus({ phase: 'error', error: '请先检查更新' });
      }
      this.publishStatus({ phase: 'downloading', version: plan.version, progress: 0, error: undefined });
      try {
        await this.getWinDriver().download(this.winCallbacks(rev, settings.source, gen), abortController.signal);
        const latestSettings = this.currentSettings();
        if (
          !isCurrent() ||
          this.pendingWinPlan !== plan ||
          latestSettings.source !== plan.source ||
          latestSettings.channel !== plan.channel
        ) {
          return this.getStatus();
        }
        return this.publishStatus({
          phase: 'ready',
          version: plan.version,
          progress: 1,
          error: undefined,
        });
      } catch (err) {
        if (!isCurrent()) return this.getStatus();
        return this.publishStatus({ phase: 'error', error: errorMessage(err, settings.source) });
      }
    }

    return this.publishStatus({ phase: 'error', error: `不支持的平台: ${this.deps.platform}` });
  }

  async install(): Promise<void> {
    if (!this.deps.isPackaged) {
      throw new Error('开发模式不支持应用内更新');
    }
    if (this.status.phase !== 'ready') {
      throw new Error('尚无已准备好的更新');
    }

    const snapshotRev = this.settingsRevision;
    const snapshotGen = this.downloadGeneration;
    const snapshotVersion = this.status.version;
    const snapshotStagedPath = this.stagedMacApp?.stagedPath ?? null;
    const snapshotWinPlan = this.pendingWinPlan;

    if (this.deps.confirmInstall) {
      const ok = await this.deps.confirmInstall();
      if (!ok) return;
      const stillMatches =
        this.status.phase === 'ready' &&
        this.settingsRevision === snapshotRev &&
        this.downloadGeneration === snapshotGen &&
        this.status.version === snapshotVersion &&
        (this.deps.platform !== 'darwin' ||
          (this.stagedMacApp !== null &&
            this.stagedMacApp.stagedPath === snapshotStagedPath &&
            this.stagedMacApp.generation === snapshotGen &&
            this.stagedMacApp.version === snapshotVersion)) &&
        (this.deps.platform !== 'win32' || this.pendingWinPlan === snapshotWinPlan);
      if (!stillMatches) {
        console.warn('[update][install] 安装确认弹窗返回后更新状态、版本、代数或暂存路径已变化，取消本次安装');
        return;
      }
    }

    this.publishStatus({ phase: 'installing', error: undefined });

    if (this.deps.platform === 'darwin') {
      const staged = this.stagedMacApp;
      const appPath = staged?.appPath ?? this.pendingMacPlan?.appPath ?? this.deps.macAppPath ?? resolveCurrentMacAppPath();
      const stagedPath = staged?.stagedPath ?? null;
      let stagedValid = false;
      if (stagedPath) {
        try {
          const st = lstatSync(stagedPath);
          const contentsSt = lstatSync(join(stagedPath, 'Contents'));
          stagedValid = !st.isSymbolicLink() && st.isDirectory() && !contentsSt.isSymbolicLink() && contentsSt.isDirectory();
        } catch {
          stagedValid = false;
        }
      }
      if (!appPath || !stagedPath || !stagedValid) {
        console.error(
          `[update][mac-install] 暂存更新包缺失或无效 (appPath=${appPath ?? 'null'}, stagedPath=${stagedPath ?? 'null'})`,
        );
        this.stagedMacApp = null;
        this.publishStatus({ phase: 'error', error: MAC_STAGED_UNAVAILABLE_ERROR });
        return;
      }
      if (!isMacAppWritable(appPath)) {
        console.error(`[update][mac-install] 应用所在目录不可写: ${appPath}`);
        this.publishStatus({ phase: 'error', error: READONLY_APP_ERROR });
        return;
      }
      const launchHelper = this.deps.spawnMacSwapHelper ?? spawnMacSwapHelper;
      launchHelper({
        currentAppPath: appPath,
        stagedAppPath: stagedPath,
        helperDir: join(this.deps.userDataDir, 'updates'),
        taskId: staged?.taskId,
        expectedTeamId: staged?.expectedTeamId,
      });
      this.deps.quitApp?.();
      return;
    }

    if (this.deps.platform === 'win32') {
      await this.getWinDriver().install(
        this.deps.isPackaged,
        this.winCallbacks(this.settingsRevision, this.currentSettings().source, this.downloadGeneration),
      );
      return;
    }

    throw new Error(`不支持的平台: ${this.deps.platform}`);
  }
}
