import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NsisUpdater } from 'electron-updater';
import type { UpdateChannel } from '@shared/types';
import { LanReleaseServer } from './lanServer';
import { resolveSourceBase, UpdateSourceClient } from './source';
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

/**
 * Windows（NSIS 未签名）更新驱动：
 * - 基于 electron-updater 的 `NsisUpdater` + generic provider
 * - 关闭代码签名校验（`verifyUpdateCodeSignature = async () => null`）
 * - 支持 `.blockmap` 差分下载（本机目录来源通过临时 127.0.0.1 静态服务转接，以支持 Range 差分）
 * - 通道映射：stable -> `latest.yml`（channel=null），beta -> `beta.yml`（channel='beta'），并强制禁止自动降级
 */
export class WinUpdaterDriver {
  private updater: NsisUpdater | null = null;
  private localBridgeServer: LanReleaseServer | null = null;
  private localBridgeDir: string | null = null;
  private fallbackConfigPath: string | null = null;

  constructor(private readonly userDataDir: string) {}

  private async ensureUpdater(cb: WinUpdaterCallbacks): Promise<NsisUpdater> {
    if (this.updater) return this.updater;

    const { NsisUpdater: NsisUpdaterCtor } = await import('electron-updater');
    const updater = new NsisUpdaterCtor();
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
          'url: http://127.0.0.1:47900/stable',
          'updaterCacheDirName: agent-hub-updater',
          '',
        ].join('\n'),
        'utf8',
      );
      this.fallbackConfigPath = cfgPath;
      updater.updateConfigPath = cfgPath;
    }

    updater.on('download-progress', (info) => {
      const ratio = Number.isFinite(info.percent) ? Math.max(0, Math.min(1, info.percent / 100)) : 0;
      cb.onProgress(ratio, info.transferred, info.total);
    });
    updater.on('update-downloaded', () => {
      cb.onDownloaded();
    });
    updater.on('error', (err) => {
      cb.onError(err instanceof Error ? err : new Error(String(err)));
    });

    this.updater = updater;
    return updater;
  }

  private async resolveFeedUrl(source: string, channel: UpdateChannel): Promise<string> {
    const resolved = resolveSourceBase(source);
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

  async check(source: string, channel: UpdateChannel, cb: WinUpdaterCallbacks): Promise<WinCheckResult | null> {
    const updater = await this.ensureUpdater(cb);
    const feedUrl = await this.resolveFeedUrl(source, channel);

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

    const result = await updater.checkForUpdates();
    if (!result || !result.isUpdateAvailable) {
      return null;
    }

    const info = result.updateInfo;
    let extraMeta: WinLatestManifest | null = null;
    try {
      const client = new UpdateSourceClient(source);
      extraMeta = await client.readJson<WinLatestManifest>(`${channel}/latest-win.json`);
    } catch {
      // 可选补充字段；缺失时从 UpdateInfo 提取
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

  async download(cb: WinUpdaterCallbacks): Promise<void> {
    const updater = await this.ensureUpdater(cb);
    await updater.downloadUpdate();
  }

  async install(isPackaged: boolean, cb: WinUpdaterCallbacks): Promise<void> {
    const updater = await this.ensureUpdater(cb);
    if (!isPackaged) {
      throw new Error('开发模式不支持应用内更新');
    }
    updater.quitAndInstall(false, true);
  }

  async dispose(): Promise<void> {
    await this.localBridgeServer?.stop();
    this.localBridgeServer = null;
    this.localBridgeDir = null;
    void this.fallbackConfigPath;
  }
}
