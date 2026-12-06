import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ReplayResult, WsListResult } from '../../host/rpc';
import type {
  AgentId,
  AvailabilityMap,
  QuotaMap,
  RemoteCheck,
  RemoteDirEntry,
  RemoteHost,
  RemoteHostPatch,
  RemoteHostUsage,
  RemoteStatus,
  RunSummary,
  WorkspaceUri,
} from '@shared/types';
import type { AgentAdapter } from '../agents/types';
import type { SettingsStore } from '../settings';
import type { RemoteWorkspaceTransport } from '../workspace/types';
import {
  hostOfWorkspace,
  isRemoteWorkspaceUri,
  normalizeRelativeSegments,
  parseWorkspaceUri,
  pathApiFor,
  toUriPath,
} from '../workspace/uri';
import { RemoteAdapter } from './adapter';
import { RemoteConnection } from './connection';
import {
  deployHost,
  parseSshError,
  probeRemoteEnv,
  runRemoteChecks,
  uninstallHost,
  type DeployOptions,
  type DeployResult,
} from './deploy';
import {
  assertStrictBoolean,
  assertValidHostId,
  isHostKnown,
  RemoteHostRegistry,
  resolveSshTarget,
  scanHostFingerprint,
  validateAddManualInput,
  validateRemoteHostPatch,
  writeKnownHostKey,
} from './hosts';
import { buildTerminalLaunchSpec } from './sshArgs';

export interface RemoteManagerOptions {
  settings?: SettingsStore;
  getLocalMcpPort: () => number;
  deployOptions?: DeployOptions;
  extraEnv?: Record<string, string>;
  /** 列出未在回收站的运行记录（用于 remoteUsage / remoteUninstall） */
  listRuns?: () => RunSummary[];
  /** 判断对话当前是否有进行中的轮次（参考 engine.isBusy） */
  isRunBusy?: (runId: string) => boolean;
  /** 返回指定设备上所有活跃中的 runId（含尚未落盘的 startChat 轮次与恢复中的远程任务） */
  activeRunIdsForHost?: (hostId: string) => Iterable<string>;
  /** 可选覆盖 ~/.ssh/config 路径（测试用） */
  sshConfigPath?: string;
  /** 可选覆盖卸载执行器（测试用） */
  uninstallHostImpl?: typeof uninstallHost;
  /** 可选覆盖主机指纹信任检测（测试用） */
  isHostKnownImpl?: typeof isHostKnown;
  /** 可选覆盖 SSH 目标解析（测试用） */
  resolveSshTargetImpl?: typeof resolveSshTarget;
}

function findWindowsTerminalBin(): string | null {
  if (process.platform !== 'win32') return null;
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const wt = join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe');
    if (existsSync(wt)) return wt;
  }
  return null;
}

/**
 * 远程设备总管理器（review-w3 #1/#3/#9/#10/#14 加固版）：
 * - 统一主机指纹信任校验（connect / check / openTerminal 共用），仅写入用户确认的那一把公钥并一次性消费
 * - disconnect / 取消向导时立即中止进行中的探测与部署，防止关闭后状态回弹
 * - openTerminal 彻底消除本机 shell 拼接注入面（macOS 0700 .command / Windows 参数数组 windowsHide=false / Linux 参数数组）
 */
export class RemoteManager extends EventEmitter<{ status: [RemoteStatus] }> {
  readonly registry: RemoteHostRegistry;
  private readonly connections = new Map<string, RemoteConnection>();
  /** 独立 endpoint / dedicated 连接（如恢复旧版退位 daemon 时的旁路连接） */
  private readonly dedicatedConnections = new Map<string, Set<RemoteConnection>>();
  private readonly lastDeploys = new Map<string, DeployResult>();
  private readonly statuses = new Map<string, RemoteStatus>();
  private readonly connectingPromises = new Map<string, Promise<RemoteStatus>>();
  private readonly connectAborts = new Map<string, AbortController>();
  /** 每台设备的操作互斥锁（串行化 connect / updateHost / setHidden / removeHost / uninstall） */
  private readonly hostLocks = new Map<string, Promise<void>>();
  /** 正在卸载远程组件的设备集合（供 engine 拒绝新轮次） */
  private readonly uninstallingHosts = new Set<string>();
  /** 每台设备的连接代次号：旧连接/旧在途 connect 回调不再推送状态或回写元数据 */
  private readonly hostGenerations = new Map<string, number>();

  constructor(private readonly opts: RemoteManagerOptions) {
    super();
    this.registry = new RemoteHostRegistry(opts.settings, opts.sshConfigPath);
  }

  private getGen(hostId: string): number {
    return this.hostGenerations.get(hostId) ?? 0;
  }

  private bumpGen(hostId: string): number {
    const next = this.getGen(hostId) + 1;
    this.hostGenerations.set(hostId, next);
    return next;
  }

  private async withHostLock<T>(hostId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.hostLocks.get(hostId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.hostLocks.set(hostId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.hostLocks.get(hostId) === tail) {
        this.hostLocks.delete(hostId);
      }
    }
  }

  /** 判断指定设备当前是否正在卸载远程组件（供 engine 门禁检查） */
  isUninstalling(hostId: string): boolean {
    return this.uninstallingHosts.has(hostId);
  }

  /** 登记一条独立 endpoint / dedicated 连接（用于断开/改地址/隐藏/删除/卸载时统一清理） */
  trackDedicatedConnection(hostId: string, conn: RemoteConnection): void {
    let set = this.dedicatedConnections.get(hostId);
    if (!set) {
      set = new Set();
      this.dedicatedConnections.set(hostId, set);
    }
    set.add(conn);
  }

  private disconnectAllForHost(
    hostId: string,
    opts: { stripMeta?: boolean; clearLastDeploy?: boolean } = {},
  ): void {
    // 先递增代次号，立即屏蔽所有旧连接与在途 connect 的状态回调
    this.bumpGen(hostId);

    const inflightAbort = this.connectAborts.get(hostId);
    if (inflightAbort) {
      inflightAbort.abort();
      this.connectAborts.delete(hostId);
    }
    this.connectingPromises.delete(hostId);
    this.registry.clearPendingTrust(hostId);

    const conn = this.connections.get(hostId);
    if (conn) {
      this.connections.delete(hostId);
      conn.disconnect();
    }

    const dedicated = this.dedicatedConnections.get(hostId);
    if (dedicated) {
      this.dedicatedConnections.delete(hostId);
      for (const side of [...dedicated]) {
        side.disconnect();
      }
    }

    if (opts.clearLastDeploy) {
      this.lastDeploys.delete(hostId);
    }

    if (opts.stripMeta) {
      // 最终推送一次干净的 disconnected，不带旧的 fingerprint / hostVersion
      this.emitStatus({ hostId, state: 'disconnected' });
      return;
    }

    const host = this.registry.get(hostId);
    this.emitStatus({
      hostId,
      state: 'disconnected',
      ...(host?.platform ? { platform: host.platform } : {}),
      ...(host?.fingerprint ? { fingerprint: host.fingerprint } : {}),
      ...(host?.hostVersion ? { hostVersion: host.hostVersion } : {}),
    });
  }

  listHosts(): RemoteHost[] {
    return this.registry.list();
  }

  getHost(hostId: string): RemoteHost | undefined {
    return this.registry.get(hostId);
  }

  addHost(input: { label: string; target: string; port?: number }): RemoteHost {
    const valid = validateAddManualInput(input);
    return this.registry.addManual(valid);
  }

  async updateHost(hostId: string, patch: RemoteHostPatch): Promise<RemoteHost> {
    const safeId = assertValidHostId(hostId);
    const validPatch = validateRemoteHostPatch(patch);
    // 若准备变更连接地址/端口，提前中止在途 connect 以便尽快拿到设备互斥锁
    const previewHost = this.registry.get(safeId);
    if (
      previewHost &&
      previewHost.source === 'manual' &&
      ((validPatch.target !== undefined && validPatch.target.trim() !== previewHost.target) ||
        (validPatch.port !== undefined && (validPatch.port ?? undefined) !== previewHost.port))
    ) {
      this.connectAborts.get(safeId)?.abort();
    }

    return this.withHostLock(safeId, () => {
      const before = this.registry.get(safeId);
      const updated = this.registry.update(safeId, validPatch);
      const connectionChanged = !before || before.target !== updated.target || before.port !== updated.port;
      if (connectionChanged) {
        this.disconnectAllForHost(safeId, { stripMeta: true, clearLastDeploy: true });
      }
      return updated;
    });
  }

  async setHidden(hostId: string, hidden: boolean): Promise<void> {
    const safeId = assertValidHostId(hostId);
    const safeHidden = assertStrictBoolean(hidden, 'hidden');
    if (safeHidden) {
      this.connectAborts.get(safeId)?.abort();
    }

    return this.withHostLock(safeId, () => {
      const host = this.registry.get(safeId);
      if (!host) {
        throw new Error(`找不到远程设备「${safeId}」`);
      }
      if (host.source !== 'ssh-config') {
        throw new Error('手动添加的设备不支持隐藏，请直接删除');
      }
      if (safeHidden) {
        this.disconnectAllForHost(safeId, { stripMeta: true, clearLastDeploy: true });
      }
      this.registry.setHidden(safeId, safeHidden);
    });
  }

  async removeHost(hostId: string): Promise<void> {
    const safeId = assertValidHostId(hostId);
    const preview = this.registry.get(safeId);
    if (preview && preview.source !== 'ssh-config') {
      this.connectAborts.get(safeId)?.abort();
    }

    return this.withHostLock(safeId, () => {
      const host = this.registry.get(safeId);
      if (!host) return;
      if (host.source === 'ssh-config') {
        throw new Error('此设备来自 SSH 配置，无法直接删除，请改为隐藏或在 ~/.ssh/config 中移除');
      }
      this.disconnectAllForHost(safeId, { stripMeta: true, clearLastDeploy: true });
      this.statuses.delete(safeId);
      this.registry.remove(safeId);
    });
  }

  usage(hostId: string): RemoteHostUsage {
    const safeId = assertValidHostId(hostId);
    const allRuns = [...(this.opts.listRuns?.() ?? [])].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    let runs = 0;
    const activeIds = new Set<string>();
    const workspaces: string[] = [];
    const seenWs = new Set<string>();

    for (const s of allRuns) {
      const runHost =
        s.host ?? (s.workspace && isRemoteWorkspaceUri(s.workspace) ? hostOfWorkspace(s.workspace) : 'local');
      if (runHost !== safeId) continue;
      runs++;
      if ((this.opts.isRunBusy?.(s.id) ?? false) || s.status === 'running') {
        activeIds.add(s.id);
      }
      if (s.workspace && workspaces.length < 10) {
        const parsed = parseWorkspaceUri(s.workspace);
        if (parsed.isRemote) {
          const wsPath = parsed.looksWin32 ? parsed.uriPath.slice(1) : parsed.uriPath;
          const dedupKey = parsed.looksWin32 ? wsPath.toLowerCase() : wsPath;
          if (!seenWs.has(dedupKey)) {
            seenWs.add(dedupKey);
            workspaces.push(wsPath);
          }
        }
      }
    }

    // 合并 engine 内存中尚未落盘的新建轮次（如 startChat 预检阶段）
    if (this.opts.activeRunIdsForHost) {
      for (const id of this.opts.activeRunIdsForHost(safeId)) {
        activeIds.add(id);
      }
    }

    return { hostId: safeId, runs, activeRuns: activeIds.size, workspaces };
  }

  async uninstall(hostId: string): Promise<void> {
    const safeId = assertValidHostId(hostId);
    // 先中止在途 connect，确保互斥锁尽快让出
    this.connectAborts.get(safeId)?.abort();

    return this.withHostLock(safeId, async () => {
      const host = this.registry.get(safeId);
      if (!host) {
        throw new Error(`找不到远程设备「${safeId}」`);
      }

      // 拿到锁后立即设置 uninstalling 标记（engine 会同步拦截新轮次），再二次统计 activeRuns
      this.uninstallingHosts.add(safeId);
      try {
        const u = this.usage(safeId);
        if (u.activeRuns > 0) {
          throw new Error(`该设备上有 ${u.activeRuns} 个对话正在运行，请先停止`);
        }

        const resolveFn = this.opts.resolveSshTargetImpl ?? resolveSshTarget;
        const knownFn = this.opts.isHostKnownImpl ?? isHostKnown;
        const resolved = await resolveFn(host.target, host.port, host.source);
        if (!(await knownFn(resolved))) {
          throw new Error(`尚未信任 ${resolved.knownHostsEntry} 的 SSH 主机指纹，请先连接并信任后再卸载`);
        }

        const knownPlatform = this.getConnection(safeId)?.platform ?? host.platform;
        // 卸载前断开该设备的全部连接（含主连接、dedicated/endpoint 连接与在途 connect Promise）
        this.disconnectAllForHost(safeId, { stripMeta: true, clearLastDeploy: true });

        const uninstallFn = this.opts.uninstallHostImpl ?? uninstallHost;
        try {
          await uninstallFn(host, {
            remoteHostDir: this.opts.deployOptions?.remoteHostDir,
            platform: knownPlatform,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // 若已知 Triumvir 文件已清理但因未知内容保留了目录，仍需清除 hostVersion 并推送干净 disconnected
          if (msg.includes('已清理 Triumvir 远程组件')) {
            this.registry.updateMeta(safeId, { hostVersion: null });
            this.emitStatus({ hostId: safeId, state: 'disconnected' });
          }
          throw err;
        }

        this.lastDeploys.delete(safeId);
        this.registry.updateMeta(safeId, { hostVersion: null });
        this.emitStatus({ hostId: safeId, state: 'disconnected' });
      } finally {
        this.uninstallingHosts.delete(safeId);
      }
    });
  }

  status(hostId?: string): RemoteStatus[] {
    if (hostId) {
      const existing = this.statuses.get(hostId);
      if (existing) return [existing];
      const host = this.registry.get(hostId);
      return [
        {
          hostId,
          state: 'disconnected',
          ...(host?.platform ? { platform: host.platform } : {}),
          ...(host?.fingerprint ? { fingerprint: host.fingerprint } : {}),
          ...(host?.hostVersion ? { hostVersion: host.hostVersion } : {}),
        },
      ];
    }
    return this.registry.list().map((h) => {
      return (
        this.statuses.get(h.id) ?? {
          hostId: h.id,
          state: 'disconnected',
          ...(h.platform ? { platform: h.platform } : {}),
          ...(h.fingerprint ? { fingerprint: h.fingerprint } : {}),
          ...(h.hostVersion ? { hostVersion: h.hostVersion } : {}),
        }
      );
    });
  }

  private emitStatus(s: RemoteStatus): RemoteStatus {
    this.statuses.set(s.hostId, s);
    this.emit('status', s);
    return s;
  }

  getConnection(hostId: string): RemoteConnection | undefined {
    const conn = this.connections.get(hostId);
    return conn?.isConnected ? conn : undefined;
  }

  getAnyConnection(hostId: string): RemoteConnection | undefined {
    return this.connections.get(hostId);
  }

  getTransport(hostId: string): RemoteWorkspaceTransport | undefined {
    return this.getConnection(hostId);
  }

  /** 为指定远程设备创建 AgentAdapter */
  adapterFor(hostId: string, agent: AgentId): AgentAdapter {
    const conn = this.getConnection(hostId);
    if (!conn) {
      throw new Error(`远程设备「${hostId}」尚未连接。请连接后重试。`);
    }
    return new RemoteAdapter(agent, conn);
  }

  /** 在远程 daemon 上获取/释放工作区写锁（覆盖整轮操作，review-w3 #10） */
  async acquireWorkspaceLock(workspaceUri: WorkspaceUri, ownerId: string): Promise<void> {
    const parsed = parseWorkspaceUri(workspaceUri);
    if (!parsed.isRemote) return;
    const conn = this.getConnection(parsed.host);
    if (!conn) throw new Error(`远程设备「${parsed.host}」尚未连接。请连接后重试。`);
    const nativeRoot = parseWorkspaceUri(workspaceUri, conn.platform).nativePath;
    await conn.rpc('ws.lock', { root: nativeRoot, ownerId });
  }

  async releaseWorkspaceLock(workspaceUri: WorkspaceUri, ownerId: string): Promise<void> {
    const parsed = parseWorkspaceUri(workspaceUri);
    if (!parsed.isRemote) return;
    const conn = this.getConnection(parsed.host);
    if (!conn) return;
    const nativeRoot = parseWorkspaceUri(workspaceUri, conn.platform).nativePath;
    await conn.rpc('ws.unlock', { root: nativeRoot, ownerId }).catch(() => undefined);
  }

  /** 连接指定远程设备（含隐藏/卸载门禁、设备操作互斥锁、代次隔离、主机指纹检测 -> 平台检测 -> 部署 -> attach） */
  async connect(hostId: string, opts?: { endpoint?: string }): Promise<RemoteStatus> {
    const safeId = assertValidHostId(hostId);
    if (this.uninstallingHosts.has(safeId)) {
      throw new Error('该设备正在卸载远程组件');
    }
    const quickHost = this.registry.get(safeId);
    if (quickHost?.hidden) {
      throw new Error('该设备已隐藏，请先取消隐藏');
    }

    if (!opts?.endpoint) {
      const inflight = this.connectingPromises.get(safeId);
      if (inflight) return inflight;
    }

    return this.withHostLock(safeId, () => this.connectLocked(safeId, opts));
  }

  private async connectLocked(hostId: string, opts?: { endpoint?: string }): Promise<RemoteStatus> {
    if (this.uninstallingHosts.has(hostId)) {
      throw new Error('该设备正在卸载远程组件');
    }
    const host = this.registry.get(hostId);
    if (!host) {
      throw new Error(`找不到远程设备「${hostId}」`);
    }
    if (host.hidden) {
      throw new Error('该设备已隐藏，请先取消隐藏');
    }

    if (!opts?.endpoint) {
      const existingConn = this.connections.get(hostId);
      if (existingConn?.isConnected) {
        return existingConn.status;
      }
    }

    const myGen = this.bumpGen(hostId);
    const ac = new AbortController();
    this.connectAborts.set(hostId, ac);
    const task = this.doConnect(hostId, ac.signal, myGen, opts?.endpoint).finally(() => {
      if (this.connectingPromises.get(hostId) === task) {
        this.connectingPromises.delete(hostId);
      }
      if (this.connectAborts.get(hostId) === ac) {
        this.connectAborts.delete(hostId);
      }
    });
    if (!opts?.endpoint) {
      this.connectingPromises.set(hostId, task);
    }
    return task;
  }

  private async doConnect(
    hostId: string,
    signal: AbortSignal,
    myGen: number,
    explicitEndpoint?: string,
  ): Promise<RemoteStatus> {
    const host = this.registry.get(hostId);
    if (!host) {
      throw new Error(`找不到远程设备「${hostId}」`);
    }
    if (host.hidden) {
      throw new Error('该设备已隐藏，请先取消隐藏');
    }

    const isStale = (): boolean => signal.aborted || this.getGen(hostId) !== myGen;

    const emitIfActive = (s: RemoteStatus): RemoteStatus => {
      if (isStale()) {
        return { hostId, state: 'disconnected' };
      }
      return this.emitStatus(s);
    };

    emitIfActive({
      hostId,
      state: 'connecting',
      detail: '正在检查 SSH 连接和主机指纹',
      platform: host.platform,
    });

    try {
      // 1. 主机指纹校验（绝不使用 StrictHostKeyChecking=no，仅信任用户确认的那一把公钥）
      const resolveFn = this.opts.resolveSshTargetImpl ?? resolveSshTarget;
      const knownFn = this.opts.isHostKnownImpl ?? isHostKnown;
      const resolved = await resolveFn(host.target, host.port, host.source);
      if (isStale()) return { hostId, state: 'disconnected' };
      const known = await knownFn(resolved);
      if (isStale()) return { hostId, state: 'disconnected' };
      if (!known) {
        const scanned = await scanHostFingerprint(resolved);
        if (isStale()) return { hostId, state: 'disconnected' };
        this.registry.setPendingTrust({
          hostId,
          target: host.target,
          port: host.port,
          fingerprint: scanned.fingerprint,
          keyLine: scanned.keyLine,
          resolved,
          createdAt: Date.now(),
        });
        return emitIfActive({
          hostId,
          state: 'needs-trust',
          fingerprint: scanned.fingerprint,
          detail: `首次连接 ${resolved.knownHostsEntry}，请核对 SSH 主机指纹`,
          platform: host.platform,
        });
      }

      // 2. 探测远程平台与 Node/npm/磁盘环境
      emitIfActive({
        hostId,
        state: 'deploying',
        detail: '正在检查远程操作系统和 Node.js',
        platform: host.platform,
      });
      const envInfo = await probeRemoteEnv(host, {
        remoteHostDir: this.opts.deployOptions?.remoteHostDir,
        signal,
      });
      if (isStale()) return { hostId, state: 'disconnected' };
      this.registry.updateMeta(hostId, { platform: envInfo.platform });

      // 3. 原子部署或复用 triumvir-host
      const deploy = await deployHost(host, envInfo, {
        ...this.opts.deployOptions,
        signal,
        onProgress: (step) => {
          emitIfActive({
            hostId,
            state: 'deploying',
            detail: step,
            platform: envInfo.platform,
          });
        },
      });
      if (isStale()) return { hostId, state: 'disconnected' };

      // 4. 启动 SSH attach + -R 反向转发并握手
      emitIfActive({
        hostId,
        state: 'connecting',
        detail: '正在启动远程组件并建立 SSH 通道',
        platform: deploy.platform,
        hostVersion: deploy.version,
      });

      const old = this.connections.get(hostId);
      if (old) {
        this.connections.delete(hostId);
        old.disconnect();
      }

      this.lastDeploys.set(hostId, deploy);

      const conn = new RemoteConnection({
        host: { ...host, platform: deploy.platform },
        deploy,
        localMcpPort: this.opts.getLocalMcpPort(),
        ...(explicitEndpoint ? { endpoint: explicitEndpoint } : {}),
        extraEnv: this.opts.extraEnv,
      });
      conn.on('status', (st) => {
        if (!isStale()) {
          if (st.state === 'connected') {
            this.registry.updateMeta(hostId, {
              platform: st.platform ?? deploy.platform,
              hostVersion: st.hostVersion ?? deploy.version,
              lastConnectedAt: Date.now(),
            });
          }
          this.emitStatus(st);
        }
      });
      this.connections.set(hostId, conn);

      await conn.connect();
      if (isStale()) {
        conn.disconnect();
        if (this.connections.get(hostId) === conn) this.connections.delete(hostId);
        return { hostId, state: 'disconnected' };
      }
      this.registry.updateMeta(hostId, {
        platform: deploy.platform,
        hostVersion: deploy.version,
        lastConnectedAt: Date.now(),
      });
      return conn.status;
    } catch (err) {
      if (isStale()) {
        return { hostId, state: 'disconnected' };
      }
      const msg = err instanceof Error ? err.message : parseSshError(err).message;
      return emitIfActive({
        hostId,
        state: 'error',
        detail: msg,
        platform: host.platform,
      });
    }
  }

  /**
   * 连接到旧版已退位 daemon 的独立 endpoint（用于恢复升级前残留的远程任务，review-w3 #9）。
   * 不覆盖主连接 this.connections，但登记到 dedicatedConnections，改地址/隐藏/删除/卸载时统一清理。
   */
  async connectToEndpoint(hostId: string, endpoint: string): Promise<RemoteConnection> {
    const safeId = assertValidHostId(hostId);
    if (this.uninstallingHosts.has(safeId)) {
      throw new Error('该设备正在卸载远程组件');
    }
    const host = this.registry.get(safeId);
    if (!host) throw new Error(`找不到远程设备「${safeId}」`);
    if (host.hidden) throw new Error('该设备已隐藏，请先取消隐藏');

    let deploy = this.lastDeploys.get(safeId);
    if (!deploy) {
      await this.connect(safeId);
      deploy = this.lastDeploys.get(safeId);
    }
    if (!deploy) throw new Error(`远程设备「${safeId}」尚未完成部署`);
    const myGen = this.getGen(safeId);
    const conn = new RemoteConnection({
      host: { ...host, platform: deploy.platform },
      deploy,
      localMcpPort: this.opts.getLocalMcpPort(),
      endpoint,
      extraEnv: this.opts.extraEnv,
    });
    this.trackDedicatedConnection(safeId, conn);
    conn.on('status', (st) => {
      if (st.state === 'disconnected') {
        this.dedicatedConnections.get(safeId)?.delete(conn);
      }
    });
    try {
      await conn.connect();
      if (this.getGen(safeId) !== myGen) {
        conn.disconnect();
        this.dedicatedConnections.get(safeId)?.delete(conn);
        throw new Error('设备连接已变更，旧端点连接已中止');
      }
      return conn;
    } catch (err) {
      this.dedicatedConnections.get(safeId)?.delete(conn);
      throw err;
    }
  }

  /** 用户确认主机指纹后仅写入该把已确认公钥并一次性消费 pendingTrust，然后继续连接（review-w3 #3） */
  async trust(hostId: string, fingerprint: string): Promise<RemoteStatus> {
    const safeId = assertValidHostId(hostId);
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
      throw new Error('无效的主机指纹');
    }
    return this.withHostLock(safeId, async () => {
      const host = this.registry.get(safeId);
      if (!host) throw new Error(`找不到远程设备「${safeId}」`);
      if (host.hidden) throw new Error('该设备已隐藏，请先取消隐藏');
      const pending = this.registry.consumePendingTrust(host, fingerprint);
      writeKnownHostKey(pending.keyLine, pending.resolved.knownHostsFiles[0]);
      this.registry.updateMeta(safeId, { fingerprint });
      return this.connectLocked(safeId);
    });
  }

  /** 断开连接并立即中止任何进行中的探测/部署、dedicated 连接与待确认指纹（review-w3 #3/#14） */
  disconnect(hostId: string): void {
    const safeId = assertValidHostId(hostId);
    this.disconnectAllForHost(safeId);
  }

  /** 仅断开所有本机 attach（保留远程 daemon 任务继续运行；用于 App 退出选择“让远程任务继续运行”） */
  detachAll(): void {
    for (const ac of this.connectAborts.values()) ac.abort();
    this.connectAborts.clear();
    this.connectingPromises.clear();
    for (const hostId of [...this.connections.keys(), ...this.dedicatedConnections.keys()]) {
      this.bumpGen(hostId);
    }
    for (const conn of this.connections.values()) {
      conn.detach();
    }
    this.connections.clear();
    for (const set of this.dedicatedConnections.values()) {
      for (const side of set) side.detach();
    }
    this.dedicatedConnections.clear();
  }

  disconnectAll(): void {
    for (const ac of this.connectAborts.values()) ac.abort();
    this.connectAborts.clear();
    const ids = new Set<string>([...this.connections.keys(), ...this.dedicatedConnections.keys()]);
    for (const id of ids) {
      this.disconnectAllForHost(id);
    }
  }

  async check(hostId: string): Promise<RemoteCheck[]> {
    const safeId = assertValidHostId(hostId);
    const host = this.registry.get(safeId);
    if (!host) throw new Error(`找不到远程设备「${safeId}」`);
    if (host.hidden) throw new Error('该设备已隐藏，请先取消隐藏');
    // 与 connect 共享同一主机指纹信任门禁（review-w3 #3）
    const resolveFn = this.opts.resolveSshTargetImpl ?? resolveSshTarget;
    const knownFn = this.opts.isHostKnownImpl ?? isHostKnown;
    const resolved = await resolveFn(host.target, host.port, host.source);
    if (!(await knownFn(resolved))) {
      return [
        {
          id: 'ssh',
          ok: false,
          detail: `尚未信任 ${resolved.knownHostsEntry} 的 SSH 主机指纹，请先核对并信任指纹`,
        },
      ];
    }
    const conn = this.getConnection(safeId);
    return runRemoteChecks(host, {
      ...this.opts.deployOptions,
      getHealth: conn ? () => conn.rpc('health') : undefined,
    });
  }

  async listDir(hostId: string, dirPath?: string): Promise<{ path: string; entries: RemoteDirEntry[] }> {
    const safeId = assertValidHostId(hostId);
    const conn = this.getConnection(safeId);
    if (!conn) {
      throw new Error(`远程设备「${safeId}」尚未连接。请连接后再浏览文件夹。`);
    }
    const res = await conn.rpc<WsListResult>('ws.list', dirPath ? { dir: dirPath } : {});
    return { path: res.path, entries: res.entries };
  }

  async forward(hostId: string, url: string): Promise<string> {
    const safeId = assertValidHostId(hostId);
    const conn = this.getConnection(safeId);
    if (!conn) {
      throw new Error(`远程设备「${safeId}」尚未连接。请连接后再打开远程地址。`);
    }
    return conn.forwardLocalUrl(url);
  }

  async availabilityFor(hostId: string, refresh = false): Promise<AvailabilityMap> {
    const conn = this.getConnection(hostId);
    if (!conn) {
      throw new Error(`远程设备「${hostId}」尚未连接`);
    }
    if (!refresh && conn.status.availability) {
      return conn.status.availability;
    }
    const st = await conn.refreshHealthAndQuota();
    if (!st.availability) {
      return conn.rpc<AvailabilityMap>('availability');
    }
    return st.availability;
  }

  async quotaFor(hostId: string, refresh = false): Promise<QuotaMap> {
    const conn = this.getConnection(hostId);
    if (!conn) {
      throw new Error(`远程设备「${hostId}」尚未连接`);
    }
    if (!refresh && conn.status.quota) {
      return conn.status.quota;
    }
    const st = await conn.refreshHealthAndQuota();
    if (!st.quota) {
      return conn.rpc<QuotaMap>('quota');
    }
    return st.quota;
  }

  /** 将远程工作区文件下载到 os.tmpdir()/triumvir-remote/<hostId>/ 并返回本机路径（contract-w3 #7） */
  async downloadRemoteFile(workspaceUri: WorkspaceUri, relPath: string): Promise<string> {
    const parsed = parseWorkspaceUri(workspaceUri);
    if (!parsed.isRemote) {
      throw new Error('不是远程工作区');
    }
    const conn = this.getConnection(parsed.host);
    if (!conn) {
      throw new Error(`远程设备「${parsed.host}」尚未连接。请连接后再打开远程文件。`);
    }
    const nativeRoot = parseWorkspaceUri(workspaceUri, conn.platform).nativePath;
    await conn.rpc('ws.authorize', { root: nativeRoot });
    const segs = normalizeRelativeSegments(relPath);
    const safeRel = segs.join('/');
    const res = await conn.rpc<{ dataBase64: string }>('ws.read', {
      root: nativeRoot,
      rel: safeRel,
    });
    const safeHost = parsed.host.replace(/[^a-zA-Z0-9._-]/g, '_');
    const localTarget = join(tmpdir(), 'triumvir-remote', safeHost, ...segs);
    mkdirSync(dirname(localTarget), { recursive: true });
    writeFileSync(localTarget, Buffer.from(res.dataBase64, 'base64'));
    return localTarget;
  }

  /** 构造 VS Code Remote-SSH 打开链接（vscode://vscode-remote/ssh-remote+<target><path>） */
  vscodeRemoteUrl(workspaceUri: WorkspaceUri, relPath: string): { url: string; remotePath: string } {
    const parsed = parseWorkspaceUri(workspaceUri);
    if (!parsed.isRemote) {
      throw new Error('不是远程工作区');
    }
    const host = this.registry.get(parsed.host);
    const target = host?.target ?? parsed.host;
    const platform = this.getConnection(parsed.host)?.platform ?? host?.platform ?? (parsed.looksWin32 ? 'win32' : 'linux');
    const pApi = pathApiFor(platform);
    const segs = normalizeRelativeSegments(relPath);
    const nativeFull = pApi.resolve(parseWorkspaceUri(workspaceUri, platform).nativePath, ...segs);
    const uriFull = toUriPath(nativeFull);
    return {
      url: `vscode://vscode-remote/ssh-remote+${encodeURIComponent(target)}${uriFull}`,
      remotePath: nativeFull,
    };
  }

  /**
   * 打开本机终端并安全连接到远程设备（review-w3 #1 / #3）：
   * - 强制校验 target/port 与主机指纹已信任
   * - macOS：写入 0700 临时 .command 脚本并由 open -a Terminal 启动（无 AppleScript/shell 注入）
   * - Windows：直接传参数数组给 wt.exe 或 ssh.exe，windowsHide=false 显示终端
   * - Linux：x-terminal-emulator -e ssh ... 参数数组
   */
  async openTerminal(hostId: string): Promise<void> {
    const safeId = assertValidHostId(hostId);
    const host = this.registry.get(safeId);
    if (!host) throw new Error(`找不到远程设备「${safeId}」`);
    if (host.hidden) throw new Error('该设备已隐藏，请先取消隐藏');

    const resolveFn = this.opts.resolveSshTargetImpl ?? resolveSshTarget;
    const knownFn = this.opts.isHostKnownImpl ?? isHostKnown;
    const resolved = await resolveFn(host.target, host.port, host.source);
    if (!(await knownFn(resolved))) {
      throw new Error(`尚未信任 ${resolved.knownHostsEntry} 的 SSH 主机指纹，请先核对并信任后再打开终端`);
    }

    const macCommandFile =
      process.platform === 'darwin'
        ? join(tmpdir(), `triumvir-ssh-${randomBytes(6).toString('hex')}.command`)
        : undefined;
    const spec = buildTerminalLaunchSpec(host, {
      platform: process.platform,
      env: process.env,
      macCommandFile,
      windowsTerminalBin: findWindowsTerminalBin(),
    });

    if (spec.commandFileContent && macCommandFile) {
      writeFileSync(macCommandFile, spec.commandFileContent, { encoding: 'utf8', mode: 0o700 });
      chmodSync(macCommandFile, 0o700);
    }

    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: spec.windowsHide,
    });
    child.unref();
  }

  /** 重放某远程运行记录的事件 */
  async replayRun(hostId: string, runKey: string, afterSeq: number): Promise<ReplayResult> {
    const conn = this.getConnection(hostId);
    if (!conn) {
      throw new Error(`远程设备「${hostId}」尚未连接`);
    }
    return conn.rpc<ReplayResult>('events.replay', { runKey, afterSeq }, 15_000);
  }
}
