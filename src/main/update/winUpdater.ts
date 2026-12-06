import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CancellationToken, NsisUpdater } from 'electron-updater';
import type { UpdateChannel } from '@shared/types';
import { LanReleaseServer } from './lanServer';
import {
  isUpdateCancelledError,
  mapNetworkErrorMessage,
  resolveSourceBase,
  UpdateCancelledError,
  UpdateSourceClient,
  type FetchOptions,
} from './source';
import type { WinLatestManifest } from './manifest';

export interface WinCheckResult {
  version: string;
  notes?: string;
  releasedAt?: number;
  fullBytes?: number;
  downloadBytes?: number;
}

export interface WinUpdaterCallbacks {
  onProgress: (progress: number, transferred?: number, total?: number) => void;
  onDownloaded: () => void;
  onError: (err: Error) => void;
}

export interface WinUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  disableWebInstaller: boolean;
  disableDifferentialDownload: boolean;
  allowDowngrade: boolean;
  verifyUpdateCodeSignature: (publisherName: string[], path: string) => Promise<string | null>;
  logger: unknown;
  updateConfigPath: string | null;
  channel: string | null;
  setFeedURL(options: unknown): void;
  checkForUpdates(): Promise<{
    isUpdateAvailable: boolean;
    updateInfo: {
      version: string;
      releaseNotes?: unknown;
      releaseDate?: string;
      files?: Array<{ size?: number }>;
    };
    cancellationToken?: CancellationToken;
  } | null>;
  downloadUpdate(cancellationToken?: CancellationToken): Promise<string[]>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface WinUpdaterDriverHooks {
  /** 可注入 NsisUpdater 构造工厂（测试用） */
  createUpdater?: () => Promise<WinUpdaterLike> | WinUpdaterLike;
  /** 可注入 CancellationToken 工厂（测试用） */
  createCancellationToken?: () => Promise<CancellationToken> | CancellationToken;
}

interface ActiveUpdaterInstance {
  gen: number;
  updater: WinUpdaterLike;
  callbacks: WinUpdaterCallbacks;
}

/**
 * Windows（NSIS 未签名）更新驱动：
 * - 基于 electron-updater 的 `NsisUpdater` + generic provider
 * - 关闭代码签名校验（`verifyUpdateCodeSignature = async () => null`）
 * - 支持 `.blockmap` 差分下载（本机目录来源通过临时 127.0.0.1 静态服务转接，以支持 Range 差分）
 * - 通道映射：stable -> `latest.yml`（channel=null），beta -> `beta.yml`（channel='beta'），并强制禁止自动降级
 * - 切换更新源或通道时销毁旧 `NsisUpdater` 实例并新建，所有事件按实例与代数隔离，避免复用旧 `checkForUpdates` / 晚到事件污染新代。
 *   注：electron-updater 差分下载的 Range 请求本身不响应取消，属上游库行为。
 */
export class WinUpdaterDriver {
  private instanceGeneration = 0;
  private activeInstance: ActiveUpdaterInstance | null = null;
  private pendingCancellationToken: CancellationToken | null = null;
  private activeCancellationToken: CancellationToken | null = null;
  private activeDownloadPromise: Promise<unknown> | null = null;
  private pendingCleanup: Promise<void> = Promise.resolve();
  private localBridgeServer: LanReleaseServer | null = null;
  private localBridgeDir: string | null = null;
  private fallbackConfigPath: string | null = null;
  private activeSourceIsGithub = true;

  constructor(
    private readonly userDataDir: string,
    private readonly sourceClientOptions?: FetchOptions,
    private readonly hooks?: WinUpdaterDriverHooks,
  ) {}

  cancelActiveDownload(): void {
    const active = this.activeCancellationToken;
    this.activeCancellationToken = null;
    this.pendingCancellationToken = null;
    if (active && !active.cancelled) {
      try {
        active.cancel();
      } catch {
        // 忽略重复取消异常
      }
    }
  }

  /**
   * 切换更新源或通道时销毁旧的 NsisUpdater 实例：
   * 立即递增实例代数、解绑旧监听器、取消进行中的下载，并等待旧下载清理完成。
   */
  async resetForSourceOrChannelChange(): Promise<void> {
    this.instanceGeneration += 1;
    const prevInstance = this.activeInstance;
    this.activeInstance = null;
    try {
      prevInstance?.updater.removeAllListeners?.();
    } catch {
      // 忽略清理监听异常
    }

    const prevDownload = this.activeDownloadPromise;
    this.cancelActiveDownload();

    const cleanup = (prevDownload ? prevDownload.catch(() => undefined) : Promise.resolve()).then(() => undefined);
    this.pendingCleanup = this.pendingCleanup.catch(() => undefined).then(() => cleanup);
    await this.pendingCleanup;
  }

  private async ensureUpdater(cb: WinUpdaterCallbacks, expectedGen: number): Promise<WinUpdaterLike> {
    await this.pendingCleanup;
    if (expectedGen !== this.instanceGeneration) {
      throw new UpdateCancelledError();
    }
    if (this.activeInstance && this.activeInstance.gen === expectedGen) {
      this.activeInstance.callbacks = cb;
      return this.activeInstance.updater;
    }

    const updater: WinUpdaterLike = this.hooks?.createUpdater
      ? await this.hooks.createUpdater()
      : new (await import('electron-updater')).NsisUpdater();

    if (expectedGen !== this.instanceGeneration) {
      try {
        updater.removeAllListeners?.();
      } catch {
        // 忽略
      }
      throw new UpdateCancelledError();
    }

    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.disableDifferentialDownload = false;
    updater.allowDowngrade = false;
    updater.verifyUpdateCodeSignature = async () => null;
    updater.logger = null;

    // 若安装包里没有随附 resources/app-update.yml，提供兜底配置以免 getOrCreateDownloadHelper() 报 ENOENT
    const packagedConfig = process.resourcesPath ? join(process.resourcesPath, 'app-update.yml') : '';
    if (!packagedConfig || !existsSync(packagedConfig)) {
      const cfgDir = join(this.userDataDir, 'updates');
      mkdirSync(cfgDir, { recursive: true });
      const cfgPath = join(cfgDir, 'fallback-app-update.yml');
      writeFileSync(
        cfgPath,
        [
          'provider: generic',
          'url: https://github.com/LeslieH666/Triumvir/releases/latest/download',
          'updaterCacheDirName: agent-hub-updater',
          '',
        ].join('\n'),
        'utf8',
      );
      this.fallbackConfigPath = cfgPath;
      updater.updateConfigPath = cfgPath;
    }

    const instance: ActiveUpdaterInstance = { gen: expectedGen, updater, callbacks: cb };
    const isCurrentInstance = (): boolean =>
      this.activeInstance === instance && this.instanceGeneration === expectedGen;

    updater.on('download-progress', (info: { percent?: number; transferred?: number; total?: number }) => {
      if (!isCurrentInstance()) return;
      const ratio = Number.isFinite(info?.percent) ? Math.max(0, Math.min(1, (info.percent ?? 0) / 100)) : 0;
      instance.callbacks.onProgress(ratio, info?.transferred, info?.total);
    });
    updater.on('update-downloaded', () => {
      if (!isCurrentInstance()) return;
      instance.callbacks.onDownloaded();
    });
    updater.on('error', (err: unknown) => {
      if (!isCurrentInstance()) return;
      instance.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    });

    this.activeInstance = instance;
    return updater;
  }

  async resolveFeedUrl(source: string, channel: UpdateChannel, sharedClient?: UpdateSourceClient): Promise<string> {
    const resolved = resolveSourceBase(source);
    if (resolved.kind === 'github') {
      const client = sharedClient ?? new UpdateSourceClient(source, this.sourceClientOptions);
      const requiredAsset = channel === 'beta' ? 'beta.yml' : 'latest.yml';
      return await client.resolveGithubReleaseDownloadBase(channel, requiredAsset);
    }
    if (resolved.kind === 'http') {
      return `${resolved.baseUrl}/${channel}`;
    }

    if (!this.localBridgeServer || this.localBridgeDir !== resolved.dir) {
      await this.localBridgeServer?.stop();
      this.localBridgeDir = resolved.dir;
      this.localBridgeServer = new LanReleaseServer(resolved.dir, '127.0.0.1', 0);
      await this.localBridgeServer.start();
    }
    return `http://127.0.0.1:${this.localBridgeServer.listeningPort}/${channel}`;
  }

  async check(
    source: string,
    channel: UpdateChannel,
    cb: WinUpdaterCallbacks,
    sharedClient?: UpdateSourceClient,
  ): Promise<WinCheckResult | null> {
    const gen = this.instanceGeneration;
    const updater = await this.ensureUpdater(cb, gen);
    const resolved = resolveSourceBase(source);
    const isGithub = resolved.kind === 'github';
    this.activeSourceIsGithub = isGithub;
    const client = sharedClient ?? new UpdateSourceClient(source, this.sourceClientOptions);
    const requiredAsset = channel === 'beta' ? 'beta.yml' : 'latest.yml';

    let selectedGithubTag: string | null = null;
    let feedUrl: string;
    if (isGithub) {
      selectedGithubTag = await client.resolveGithubTag(channel, requiredAsset);
      feedUrl = client.githubReleaseDownloadBaseForTag(selectedGithubTag);
    } else {
      feedUrl = await this.resolveFeedUrl(source, channel, client);
    }
    if (gen !== this.instanceGeneration) {
      return null;
    }

    // stable 使用默认通道名（对应 latest.yml）；beta 对应 beta.yml
    updater.channel = channel === 'beta' ? 'beta' : null;
    // AppUpdater.channel setter 会自动将 allowDowngrade 设为 true，必须显式改回 false
    updater.allowDowngrade = false;
    updater.setFeedURL({
      provider: 'generic',
      url: feedUrl,
      channel: channel === 'beta' ? 'beta' : undefined,
      useMultipleRangeRequest: false,
    });

    let result;
    try {
      result = await updater.checkForUpdates();
    } catch (err) {
      if (gen !== this.instanceGeneration) return null;
      throw new Error(mapNetworkErrorMessage(err, isGithub, 'winUpdater.check'), { cause: err });
    }
    if (gen !== this.instanceGeneration) {
      return null;
    }
    if (!result || !result.isUpdateAvailable) {
      this.pendingCancellationToken = null;
      return null;
    }
    this.pendingCancellationToken = result.cancellationToken ?? null;

    const info = result.updateInfo;
    let extraMeta: WinLatestManifest | null = null;
    try {
      extraMeta = selectedGithubTag
        ? await client.readJsonForGithubTag<WinLatestManifest>(selectedGithubTag, 'latest-win.json')
        : await client.readJson<WinLatestManifest>(`${channel}/latest-win.json`);
    } catch {
      // 可选补充字段；缺失时从 UpdateInfo 提取
    }
    if (gen !== this.instanceGeneration) {
      return null;
    }

    const rawNotes = typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined;
    const fileSize = info.files?.[0]?.size;
    const releasedAt =
      extraMeta?.releasedAt ?? (info.releaseDate ? Date.parse(info.releaseDate) || undefined : undefined);

    return {
      version: info.version,
      notes: extraMeta?.notes ?? rawNotes,
      releasedAt,
      fullBytes: extraMeta?.fullBytes ?? fileSize,
      downloadBytes: fileSize,
    };
  }

  async download(cb: WinUpdaterCallbacks, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new UpdateCancelledError();
    }
    const gen = this.instanceGeneration;
    await this.pendingCleanup;
    if (signal?.aborted || gen !== this.instanceGeneration) {
      throw new UpdateCancelledError();
    }
    // 若上一代 Windows 下载仍在运行，先取消并等待其清理内部 pending 缓存目录后再启动新下载，
    // 防止 NsisUpdater 复用旧 downloadPromise 或竞争共享 pending 目录。
    if (this.activeDownloadPromise) {
      this.cancelActiveDownload();
      await this.activeDownloadPromise.catch(() => undefined);
    }
    if (signal?.aborted || gen !== this.instanceGeneration) {
      throw new UpdateCancelledError();
    }

    const updater = await this.ensureUpdater(cb, gen);
    const token: CancellationToken =
      this.pendingCancellationToken && !this.pendingCancellationToken.cancelled
        ? this.pendingCancellationToken
        : this.hooks?.createCancellationToken
          ? await this.hooks.createCancellationToken()
          : new (await import('electron-updater')).CancellationToken();
    this.pendingCancellationToken = null;
    this.activeCancellationToken = token;

    const onAbort = (): void => {
      if (!token.cancelled) {
        try {
          token.cancel();
        } catch {
          // 忽略重复取消异常
        }
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // 注册监听后立即再检查一次 signal.aborted，消除注册竞态窗口
    if (signal?.aborted || gen !== this.instanceGeneration) {
      onAbort();
      signal?.removeEventListener('abort', onAbort);
      if (this.activeCancellationToken === token) {
        this.activeCancellationToken = null;
      }
      throw new UpdateCancelledError();
    }

    const run = updater.downloadUpdate(token);
    this.activeDownloadPromise = run;
    try {
      await run;
      if (signal?.aborted || token.cancelled || gen !== this.instanceGeneration) {
        throw new UpdateCancelledError();
      }
    } catch (err) {
      if (
        signal?.aborted ||
        token.cancelled ||
        gen !== this.instanceGeneration ||
        isUpdateCancelledError(err) ||
        (err instanceof Error && err.name === 'CancellationError')
      ) {
        throw new UpdateCancelledError();
      }
      throw new Error(mapNetworkErrorMessage(err, this.activeSourceIsGithub, 'winUpdater.download'), { cause: err });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (this.activeCancellationToken === token) {
        this.activeCancellationToken = null;
      }
      if (this.activeDownloadPromise === run) {
        this.activeDownloadPromise = null;
      }
    }
  }

  async install(isPackaged: boolean, cb: WinUpdaterCallbacks): Promise<void> {
    if (!isPackaged) {
      throw new Error('开发模式不支持应用内更新');
    }
    const gen = this.instanceGeneration;
    const updater = await this.ensureUpdater(cb, gen);
    updater.quitAndInstall(false, true);
  }

  async dispose(): Promise<void> {
    await this.resetForSourceOrChannelChange();
    await this.localBridgeServer?.stop();
    this.localBridgeServer = null;
    this.localBridgeDir = null;
    void this.fallbackConfigPath;
  }
}

export type { NsisUpdater };
