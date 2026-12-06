import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateChannel, UpdateSettings, UpdateStatus } from '@shared/types';
import { DEFAULT_LAN_PORT, LanReleaseServer } from './lanServer';
import type { MacLatestManifest, MacManifestDiff, WinLatestManifest } from './manifest';
import {
  applyMacDeltaUpdate,
  computeMacUpdatePlan,
  isMacAppWritable,
  READONLY_APP_ERROR,
  resolveCurrentMacAppPath,
  spawnMacSwapHelper,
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
import { WinUpdaterDriver } from './winUpdater';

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
  private stagedMacAppPath: string | null = null;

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
      void this.check().catch(() => undefined);
    }, STARTUP_CHECK_DELAY_MS);
    this.startupTimer.unref?.();

    const intervalMs = Math.min(MAX_TIMEOUT_MS, Math.max(60_000, Math.round(checkIntervalHours * 3600 * 1000)));
    this.intervalTimer = setInterval(() => {
      void this.check().catch(() => undefined);
    }, intervalMs);
    this.intervalTimer.unref?.();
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
      this.stagedMacAppPath = null;
      this.checkInFlight = null;
      if (this.status.phase !== 'installing') {
        this.downloadInFlight = null;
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
    if (!this.deps.isPackaged) {
      return this.publishStatus({ phase: 'unsupported' });
    }
    if (this.checkInFlight) return this.checkInFlight;

    const rev = this.settingsRevision;
    const run = this.doCheck(rev).finally(() => {
      if (this.checkInFlight === run) {
        this.checkInFlight = null;
      }
    });
    this.checkInFlight = run;
    return run;
  }

  private async doCheck(rev: number): Promise<UpdateStatus> {
    const settings = this.currentSettings();
    this.publishStatus({
      phase: 'checking',
      error: undefined,
      progress: undefined,
    });

    try {
      if (this.deps.platform === 'darwin') {
        return await this.checkMac(settings, rev);
      }
      if (this.deps.platform === 'win32') {
        return await this.checkWin(settings, rev);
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

  private async checkMac(settings: UpdateSettings, rev: number): Promise<UpdateStatus> {
    const client = new UpdateSourceClient(settings.source, this.deps.sourceClientOptions);
    const manifest = await client.readJson<MacLatestManifest>(`${settings.channel}/latest-mac.json`);
    if (rev !== this.settingsRevision) return this.getStatus();
    if (!manifest?.version || !manifest.files) {
      throw new Error('更新清单缺少版本号或文件列表');
    }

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

    if (settings.autoDownload && rev === this.settingsRevision) {
      return await this.download();
    }
    return next;
  }

  private getWinDriver(): WinUpdaterDriver {
    if (!this.winDriver) {
      this.winDriver = new WinUpdaterDriver(this.deps.userDataDir, this.deps.sourceClientOptions);
    }
    return this.winDriver;
  }

  private winCallbacks(rev: number, source: string) {
    return {
      onProgress: (progress: number, transferred?: number, total?: number) => {
        if (rev !== this.settingsRevision) return;
        if (this.status.phase === 'downloading') {
          this.publishStatus({
            progress,
            ...(total ? { downloadBytes: total } : {}),
            ...(transferred !== undefined && !total ? {} : {}),
          });
        }
      },
      onDownloaded: () => {
        if (rev !== this.settingsRevision) return;
        this.publishStatus({
          phase: 'ready',
          progress: 1,
          error: undefined,
        });
      },
      onError: (err: Error) => {
        if (rev !== this.settingsRevision) return;
        this.publishStatus({
          phase: 'error',
          error: errorMessage(err, source),
        });
      },
    };
  }

  private async checkWin(settings: UpdateSettings, rev: number): Promise<UpdateStatus> {
    const driver = this.getWinDriver();
    const cb = this.winCallbacks(rev, settings.source);
    const client = new UpdateSourceClient(settings.source, this.deps.sourceClientOptions);
    const available = await driver.check(settings.source, settings.channel, cb, client);
    if (rev !== this.settingsRevision) return this.getStatus();

    if (!available || !isNewerVersion(available.version, this.deps.currentVersion)) {
      // 若通道内有 latest-win.json 但版本更低，同样遵守不提示降级原则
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

    if (settings.autoDownload && rev === this.settingsRevision) {
      return await this.download();
    }
    return next;
  }

  async download(): Promise<UpdateStatus> {
    if (!this.deps.isPackaged) {
      return this.publishStatus({ phase: 'unsupported' });
    }
    if (this.downloadInFlight) return this.downloadInFlight;

    const rev = this.settingsRevision;
    const run = this.doDownload(rev).finally(() => {
      if (this.downloadInFlight === run) {
        this.downloadInFlight = null;
      }
    });
    this.downloadInFlight = run;
    return run;
  }

  private async doDownload(rev: number): Promise<UpdateStatus> {
    if (rev !== this.settingsRevision) return this.getStatus();
    if (this.status.phase === 'ready') return this.getStatus();
    if (this.status.phase !== 'available') {
      await this.check();
      if (rev !== this.settingsRevision) return this.getStatus();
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

      this.publishStatus({ phase: 'downloading', progress: 0, error: undefined });
      try {
        const blobsDir = join(this.deps.userDataDir, 'updates', 'mac-blobs');
        const stagedPath = await applyMacDeltaUpdate({
          currentAppPath: plan.appPath,
          blobsDir,
          channel: plan.channel,
          manifest: plan.manifest,
          diff: plan.diff,
          source: plan.client,
          onProgress: (done, total) => {
            if (rev !== this.settingsRevision) return;
            const ratio = total > 0 ? Math.min(1, done / total) : 1;
            this.publishStatus({ phase: 'downloading', progress: ratio });
          },
        });
        if (rev !== this.settingsRevision) {
          try {
            rmSync(stagedPath, { recursive: true, force: true });
          } catch {
            // 忽略过期暂存清理异常
          }
          return this.getStatus();
        }
        this.stagedMacAppPath = stagedPath;
        return this.publishStatus({ phase: 'ready', progress: 1, error: undefined });
      } catch (err) {
        if (rev !== this.settingsRevision) return this.getStatus();
        this.stagedMacAppPath = null;
        return this.publishStatus({ phase: 'error', error: errorMessage(err, plan.source) });
      }
    }

    if (this.deps.platform === 'win32') {
      const settings = this.currentSettings();
      this.publishStatus({ phase: 'downloading', progress: 0, error: undefined });
      try {
        await this.getWinDriver().download(this.winCallbacks(rev, settings.source));
        if (rev !== this.settingsRevision) return this.getStatus();
        return this.publishStatus({ phase: 'ready', progress: 1, error: undefined });
      } catch (err) {
        if (rev !== this.settingsRevision) return this.getStatus();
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

    if (this.deps.confirmInstall) {
      const ok = await this.deps.confirmInstall();
      if (!ok) return;
    }

    this.publishStatus({ phase: 'installing', error: undefined });

    if (this.deps.platform === 'darwin') {
      const appPath = this.pendingMacPlan?.appPath ?? this.deps.macAppPath ?? resolveCurrentMacAppPath();
      const stagedPath = this.stagedMacAppPath;
      if (!appPath || !stagedPath) {
        this.publishStatus({ phase: 'error', error: '暂存更新包不存在，请重新下载' });
        throw new Error('暂存更新包不存在，请重新下载');
      }
      if (!isMacAppWritable(appPath)) {
        this.publishStatus({ phase: 'error', error: READONLY_APP_ERROR });
        throw new Error(READONLY_APP_ERROR);
      }
      spawnMacSwapHelper({
        currentAppPath: appPath,
        stagedAppPath: stagedPath,
        helperDir: join(this.deps.userDataDir, 'updates'),
      });
      this.deps.quitApp?.();
      return;
    }

    if (this.deps.platform === 'win32') {
      await this.getWinDriver().install(this.deps.isPackaged, this.winCallbacks(this.settingsRevision, this.currentSettings().source));
      return;
    }

    throw new Error(`不支持的平台: ${this.deps.platform}`);
  }
}
