import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  RpcChannel,
  type AgentEventNotification,
  type HelloResult,
  type McpSetUpstreamResult,
  type PermAskParams,
  type PermAskResult,
  type PermResolvedNotification,
  type ReplayResult,
} from '../../host/rpc';
import type { AvailabilityMap, QuotaMap, RemoteHost, RemotePlatform, RemoteStatus } from '@shared/types';
import type { RemoteWorkspaceTransport } from '../workspace/types';
import type { DeployResult } from './deploy';
import {
  buildRemoteAttachCommand,
  buildSshAttachArgs,
  buildSshLocalForwardArgs,
  computeBackoffMs,
  parseAllocatedPort,
  pickRandomRemotePort,
  RECONNECT_BASE_MS,
  RECONNECT_DEADLINE_MS,
  RECONNECT_MAX_MS,
  resolveOpenSshBin,
  rewriteMcpUrl,
} from './sshArgs';

export interface ActiveStreamSub {
  runKey: string;
  lastSeq: number;
  onEvent: (note: AgentEventNotification) => void;
  onPermission?: (
    tool: string,
    input: Record<string, unknown>,
    meta?: { requestId: string; expiresAt?: number },
  ) => Promise<boolean>;
  onPermissionResolved?: (info: PermResolvedNotification) => void;
  onFatalDisconnect: (err: Error) => void;
}

interface InternalSub {
  sub: ActiveStreamSub;
  replaying: boolean;
  liveBuffer: AgentEventNotification[];
  ended: boolean;
}

interface LocalForwardEntry {
  remotePort: number;
  localPort: number;
  proc: ChildProcess;
}

export interface RemoteConnectionOptions {
  host: RemoteHost;
  deploy: DeployResult;
  localMcpPort: number;
  /** 可选覆盖远程 daemon 端点（隔离冒烟测试或续接旧版本 daemon 时使用，review-w3 #9/#15） */
  endpoint?: string;
  extraEnv?: Record<string, string>;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectDeadlineMs?: number;
}

/**
 * 纯函数：合并 replay 历史事件与补拉期间缓冲的直播事件，按 seq 升序去重并检测缺口（review-w3 #6）。
 */
export function mergeOrderedEvents(
  lastSeq: number,
  replayed: Array<{ seq: number; event: AgentEventNotification['event'] }>,
  buffered: AgentEventNotification[],
  runKey: string,
): { merged: AgentEventNotification[]; nextSeq: number; gaps: Array<{ expected: number; got: number }> } {
  const bySeq = new Map<number, AgentEventNotification>();
  for (const item of replayed) {
    if (item.seq > lastSeq) {
      bySeq.set(item.seq, { runKey, seq: item.seq, event: item.event });
    }
  }
  for (const item of buffered) {
    if (item.seq > lastSeq && !bySeq.has(item.seq)) {
      bySeq.set(item.seq, item);
    }
  }
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const gaps: Array<{ expected: number; got: number }> = [];
  let cursor = lastSeq;
  for (const ev of sorted) {
    if (cursor > 0 && ev.seq > cursor + 1) {
      gaps.push({ expected: cursor + 1, got: ev.seq });
    }
    cursor = ev.seq;
  }
  return { merged: sorted, nextSeq: cursor, gaps };
}

async function allocateFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('无法分配本地转发端口'));
      });
    });
  });
}

async function waitForLocalPortReady(port: number, proc: ChildProcess, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`SSH 本地端口转发进程已退出（code=${proc.exitCode}）`);
    }
    const ok = await new Promise<boolean>((resolve) => {
      const sock = netConnect({ host: '127.0.0.1', port });
      const t = setTimeout(() => {
        sock.destroy();
        resolve(false);
      }, 300);
      sock.once('connect', () => {
        clearTimeout(t);
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        clearTimeout(t);
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await sleep(120);
  }
  throw new Error('打开远程地址超时。请确认远程服务已启动并重试。');
}

/**
 * 单台远程设备的 SSH attach 连接（review-w3 #5/#6/#8/#9 加固版）：
 * - 连接 daemon 固定回环 MCP 代理端口（mcpProxyPort），重连换 -R 端口后主动 mcp.setUpstream 保持 Agent 侧 URL 稳定
 * - 断线指数退避重连严格受 10 分钟总截止时间约束，使用代次（connGen）防止并发掉线误报 connected
 * - 补拉期间缓冲直播事件并按 seq 升序去重合并，保留断线期间发起的 pendingCancels 在重连后补发
 * - 同步远程 perm.resolved（含 15 分钟到期）通知以收掉本机审批提示
 */
export class RemoteConnection
  extends EventEmitter<{ status: [RemoteStatus] }>
  implements RemoteWorkspaceTransport
{
  readonly hostId: string;
  readonly platform: RemotePlatform;
  readonly hostVersion: string;
  readonly clientId = randomUUID();

  private proc: ChildProcess | null = null;
  private channel: RpcChannel | null = null;
  private connGen = 0;
  private _remoteMcpPort = 0;
  private _mcpProxyPort = 0;
  private _endpoint = '';
  private _status: RemoteStatus;
  private intentionalDisconnect = false;
  private reconnecting = false;
  private reconnectAbort: AbortController | null = null;
  private readonly subs = new Map<string, InternalSub>();
  private readonly pendingCancels = new Set<string>();
  private readonly forwards = new Map<number, LocalForwardEntry>();

  constructor(private readonly opts: RemoteConnectionOptions) {
    super();
    this.hostId = opts.host.id;
    this.platform = opts.deploy.platform;
    this.hostVersion = opts.deploy.version;
    this._status = {
      hostId: this.hostId,
      state: 'connecting',
      platform: this.platform,
      hostVersion: this.hostVersion,
    };
  }

  get status(): RemoteStatus {
    return this._status;
  }

  /** 当前 SSH -R 反向转发分配到的临时远端端口 */
  get remoteMcpPort(): number {
    return this._remoteMcpPort;
  }

  /** daemon 侧固定回环代理端口（Agent 使用此端口，重连不变） */
  get mcpProxyPort(): number {
    return this._mcpProxyPort;
  }

  get endpoint(): string {
    return this._endpoint;
  }

  get isConnected(): boolean {
    return this._status.state === 'connected' && !!this.channel && !this.channel.isClosed;
  }

  private setStatus(next: Partial<RemoteStatus> & { state: RemoteStatus['state'] }): void {
    this._status = {
      ...this._status,
      ...next,
      hostId: this.hostId,
      platform: this.platform,
      hostVersion: this.hostVersion,
    };
    this.emit('status', this._status);
  }

  /** 建立 SSH attach + -R 反向转发连接、完成 hello 握手并正向确认 MCP 上游就绪 */
  async connect(timeoutMs = 30_000): Promise<HelloResult> {
    this.intentionalDisconnect = false;
    const deadline = Date.now() + timeoutMs;
    const { channel, proc, remotePort, hello } = await this.openAttachSession(deadline);
    const myGen = this.bindChannel(channel, proc, remotePort, hello);

    // 拉取远程可用性与额度（失败不阻塞连接，且检查代次防止已断线仍误报 connected）
    const [availability, quota] = await Promise.all([
      this.rpc<AvailabilityMap>('availability', undefined, Math.max(2000, deadline - Date.now())).catch(() => undefined),
      this.rpc<QuotaMap>('quota', undefined, Math.max(2000, deadline - Date.now())).catch(() => undefined),
    ]);
    if (this.connGen !== myGen || this.channel !== channel || this.intentionalDisconnect) {
      throw new Error('连接在初始化期间断开');
    }
    this.setStatus({
      state: 'connected',
      detail: undefined,
      ...(availability ? { availability } : {}),
      ...(quota ? { quota } : {}),
    });
    return hello;
  }

  private async openAttachSession(deadline: number): Promise<{
    channel: RpcChannel;
    proc: ChildProcess;
    remotePort: number;
    hello: HelloResult;
  }> {
    const localMcpPort = this.opts.localMcpPort;
    const attempts: number[] =
      localMcpPort > 0 ? [0, pickRandomRemotePort(), pickRandomRemotePort(), pickRandomRemotePort()] : [0];
    let lastError: unknown;

    for (let i = 0; i < attempts.length; i++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('连接超时');
      }
      const reqPort = attempts[i];
      try {
        return await this.trySpawnAttach(reqPort, Math.min(20_000, remaining));
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (i === 0 && localMcpPort > 0 && /forward|port|allocated|bind|不可达/i.test(msg)) {
          continue;
        }
        if (i > 0 && /forward|port|bind|不可达/i.test(msg) && i < attempts.length - 1) {
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async trySpawnAttach(
    requestedReversePort: number,
    timeoutMs: number,
  ): Promise<{
    channel: RpcChannel;
    proc: ChildProcess;
    remotePort: number;
    hello: HelloResult;
  }> {
    const sshBin = resolveOpenSshBin('ssh');
    const remoteCommand = buildRemoteAttachCommand({
      platform: this.opts.deploy.platform,
      nodeBin: this.opts.deploy.nodeBin,
      hostScriptPath: this.opts.deploy.hostScriptPath,
      hostDir: this.opts.deploy.hostDir,
      version: this.opts.deploy.version,
      endpoint: this.opts.endpoint,
      extraEnv: this.opts.extraEnv,
    });
    const args = buildSshAttachArgs({
      target: this.opts.host.target,
      source: this.opts.host.source,
      port: this.opts.host.port,
      reversePort: requestedReversePort,
      localMcpPort: this.opts.localMcpPort,
      remoteCommand,
    });

    const proc = spawn(sshBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderrBuf = '';
    let allocatedPort: number | null = requestedReversePort > 0 ? requestedReversePort : null;
    let forwardFailed = false;
    let resolvePortWaiter: ((p: number) => void) | null = null;

    proc.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrBuf += text;
      if (stderrBuf.length > 16_384) stderrBuf = stderrBuf.slice(-8_192);
      if (/remote port forwarding failed|Administratively prohibited/i.test(stderrBuf)) {
        forwardFailed = true;
      }
      if (allocatedPort === null) {
        const parsed = parseAllocatedPort(stderrBuf);
        if (parsed) {
          allocatedPort = parsed;
          resolvePortWaiter?.(parsed);
        }
      }
    });

    const channel = new RpcChannel(proc.stdout, proc.stdin);
    let spawnErr: Error | undefined;
    proc.once('error', (err) => {
      spawnErr = err;
      channel.close();
    });

    const startTs = Date.now();
    const remain = (): number => Math.max(500, timeoutMs - (Date.now() - startTs));

    try {
      const hello = await channel.request<HelloResult>(
        'hello',
        { version: this.opts.deploy.version, clientId: this.clientId },
        remain(),
      );
      if (spawnErr) throw spawnErr;

      if (this.opts.localMcpPort > 0) {
        if (forwardFailed) {
          throw new Error(`SSH 反向端口转发失败：${stderrBuf.trim()}`);
        }
        if (allocatedPort === null) {
          allocatedPort = await new Promise<number | null>((resolve) => {
            const t = setTimeout(() => {
              resolvePortWaiter = null;
              resolve(null);
            }, Math.min(2000, remain()));
            resolvePortWaiter = (p) => {
              clearTimeout(t);
              resolvePortWaiter = null;
              resolve(p);
            };
            const again = parseAllocatedPort(stderrBuf);
            if (again) {
              clearTimeout(t);
              resolvePortWaiter = null;
              resolve(again);
            }
          });
        }
        if (forwardFailed || !allocatedPort) {
          throw new Error(
            `未能解析远程反向转发端口（requested=${requestedReversePort}）：${stderrBuf.trim() || '未收到 Allocated port'}`,
          );
        }
        // 正向确认反向转发端口在远端已可连通，并绑定到 daemon 固定回环代理（review-w3 #5）
        await channel.request<McpSetUpstreamResult>('mcp.setUpstream', { port: allocatedPort }, remain());
      }
      return { channel, proc, remotePort: allocatedPort ?? 0, hello };
    } catch (err) {
      channel.close();
      try {
        proc.kill();
      } catch {
        // 忽略
      }
      const baseMsg = err instanceof Error ? err.message : String(err);
      const stderrTail = stderrBuf.trim();
      throw new Error(stderrTail && !baseMsg.includes(stderrTail) ? `${baseMsg}（${stderrTail}）` : baseMsg);
    }
  }

  private bindChannel(channel: RpcChannel, proc: ChildProcess, remotePort: number, hello: HelloResult): number {
    const gen = ++this.connGen;
    this.channel = channel;
    this.proc = proc;
    this._remoteMcpPort = remotePort;
    if (hello.mcpProxyPort) this._mcpProxyPort = hello.mcpProxyPort;
    if (hello.endpoint) this._endpoint = hello.endpoint;

    channel.onNotification<AgentEventNotification>('agent.event', (note) => {
      if (this.connGen !== gen || !note?.runKey) return;
      const entry = this.subs.get(note.runKey);
      if (!entry || entry.ended) return;
      // 补拉阶段先入缓冲，禁止提前抬高 lastSeq（review-w3 #6）
      if (entry.replaying) {
        entry.liveBuffer.push(note);
        return;
      }
      if (note.seq <= entry.sub.lastSeq) return;
      entry.sub.lastSeq = note.seq;
      if (note.event.kind === 'end') entry.ended = true;
      entry.sub.onEvent(note);
    });

    channel.onRequest<PermAskParams, PermAskResult>('perm.ask', async (params) => {
      const entry = this.subs.get(params.runKey);
      if (!entry?.sub.onPermission) return { allow: false };
      const allow = await entry.sub.onPermission(params.tool, params.input, {
        requestId: params.requestId,
        expiresAt: params.expiresAt,
      });
      return { allow };
    });

    channel.onNotification<PermResolvedNotification>('perm.resolved', (info) => {
      if (this.connGen !== gen || !info?.runKey) return;
      const entry = this.subs.get(info.runKey);
      entry?.sub.onPermissionResolved?.(info);
    });

    const onDrop = (): void => {
      if (this.connGen !== gen || this.channel !== channel) return;
      this.connGen++;
      this.channel = null;
      this.proc = null;
      if (this.intentionalDisconnect) return;
      if (!this.reconnecting) {
        void this.startReconnectLoop();
      }
    };

    channel.onClose(onDrop);
    proc.once('exit', onDrop);
    return gen;
  }

  /**
   * 断线指数退避重连（1s -> 30s，严格受 10 分钟总截止时间约束，review-w3 #6）：
   * - 重连成功后，先将全部活跃订阅置为 replaying=true 缓冲直播事件
   * - 发送 pendingCancels、逐个 events.replay 并与 liveBuffer 按 seq 升序去重合并
   * - 任意步骤中若再次掉线（connGen 变化），绝不误报 connected，而是直接继续退避循环
   */
  private async startReconnectLoop(): Promise<void> {
    if (this.reconnecting || this.intentionalDisconnect) return;
    this.reconnecting = true;
    const ac = new AbortController();
    this.reconnectAbort = ac;

    const deadlineMs = this.opts.reconnectDeadlineMs ?? RECONNECT_DEADLINE_MS;
    const baseMs = this.opts.reconnectBaseMs ?? RECONNECT_BASE_MS;
    const maxMs = this.opts.reconnectMaxMs ?? RECONNECT_MAX_MS;
    const deadline = Date.now() + deadlineMs;
    let attempt = 0;

    try {
      while (!this.intentionalDisconnect && !ac.signal.aborted && Date.now() < deadline) {
        const remainingBeforeWait = deadline - Date.now();
        if (remainingBeforeWait <= 0) break;
        const waitMs = Math.min(computeBackoffMs(attempt, baseMs, maxMs), remainingBeforeWait);
        this.setStatus({
          state: 'reconnecting',
          detail: `连接中断，将在 ${Math.max(1, Math.ceil(waitMs / 1000))} 秒后重试（第 ${attempt + 1} 次）`,
        });
        if (waitMs > 0) {
          await sleep(waitMs, undefined, { signal: ac.signal }).catch(() => undefined);
        }
        if (this.intentionalDisconnect || ac.signal.aborted || Date.now() >= deadline) break;

        attempt++;
        try {
          // 1. 建立新连接前把所有活跃订阅切换为 replaying 状态以缓冲直播事件
          for (const entry of this.subs.values()) {
            if (!entry.ended) {
              entry.replaying = true;
              entry.liveBuffer = [];
            }
          }

          const { channel, proc, remotePort, hello } = await this.openAttachSession(deadline);
          const myGen = this.bindChannel(channel, proc, remotePort, hello);

          // 2. 补发断线期间积压的取消请求
          for (const runKey of [...this.pendingCancels]) {
            if (this.connGen !== myGen) throw new Error('重连期间通道再次断开');
            const rem = Math.max(500, deadline - Date.now());
            await channel.request('agent.cancel', { runKey }, Math.min(10_000, rem));
            this.pendingCancels.delete(runKey);
          }

          // 3. 逐个补拉事件并与直播缓冲按序合并去重
          for (const entry of [...this.subs.values()]) {
            if (entry.ended) continue;
            if (this.connGen !== myGen) throw new Error('重连期间通道再次断开');
            const rem = deadline - Date.now();
            if (rem <= 0) throw new Error('重连总超时');

            const rep = await channel.request<ReplayResult>(
              'events.replay',
              { runKey: entry.sub.runKey, afterSeq: entry.sub.lastSeq },
              Math.min(15_000, rem),
            );
            if (this.connGen !== myGen) throw new Error('重连期间通道再次断开');

            if (!rep.found) {
              entry.replaying = false;
              entry.liveBuffer = [];
              entry.ended = true;
              entry.sub.onFatalDisconnect(new Error('远程设备已重启或任务记录已丢失'));
              continue;
            }

            const { merged } = mergeOrderedEvents(entry.sub.lastSeq, rep.events, entry.liveBuffer, entry.sub.runKey);
            entry.liveBuffer = [];
            for (const ev of merged) {
              if (ev.seq <= entry.sub.lastSeq) continue;
              entry.sub.lastSeq = ev.seq;
              if (ev.event.kind === 'end') entry.ended = true;
              entry.sub.onEvent(ev);
            }
            // 若 daemon 报告任务已结束但事件被环缓冲裁掉而缺失 end，则显式补发终态
            if (!rep.running && !entry.ended && rep.finished) {
              entry.ended = true;
              const synthSeq = entry.sub.lastSeq + 1;
              entry.sub.lastSeq = synthSeq;
              entry.sub.onEvent({ runKey: entry.sub.runKey, seq: synthSeq, event: { kind: 'end', ...rep.finished } });
            }
            entry.replaying = false;
          }

          // 4. 刷新远程可用性与额度（受总截止时间与代次双重约束）
          const remRefresh = Math.max(1000, Math.min(10_000, deadline - Date.now()));
          const [availability, quota] = await Promise.all([
            channel.request<AvailabilityMap>('availability', undefined, remRefresh).catch(() => undefined),
            channel.request<QuotaMap>('quota', undefined, remRefresh).catch(() => undefined),
          ]);
          if (this.connGen !== myGen || this.channel !== channel || this.intentionalDisconnect) {
            throw new Error('重连刷新期间通道再次断开');
          }

          this.setStatus({
            state: 'connected',
            detail: undefined,
            ...(availability ? { availability } : {}),
            ...(quota ? { quota } : {}),
          });
          return;
        } catch {
          // 若在本次尝试期间发生掉线或异常，继续下一轮退避直至达到 10 分钟总期限
        }
      }

      if (!this.intentionalDisconnect && !ac.signal.aborted) {
        const err = new Error('与远程设备的连接中断');
        this.setStatus({ state: 'error', detail: err.message });
        this.closeAllForwards();
        for (const entry of [...this.subs.values()]) {
          if (!entry.ended) {
            entry.ended = true;
            entry.sub.onFatalDisconnect(err);
          }
        }
      }
    } finally {
      this.reconnecting = false;
      if (this.reconnectAbort === ac) this.reconnectAbort = null;
      // 若循环结束前恰好又触发了断线且尚未主动断开，确保不会遗漏重连
      if (!this.intentionalDisconnect && !this.channel && this._status.state !== 'error' && this._status.state !== 'disconnected') {
        void this.startReconnectLoop();
      }
    }
  }

  /**
   * 改写本机 MCP URL 为远程稳定地址：
   * 优先使用 daemon 的固定回环代理端口（mcpProxyPort），重连切换 -R 端口后在途 Agent 无需修改 URL（review-w3 #5）。
   */
  rewriteMcpUrl(localUrl: string): string {
    const port = this._mcpProxyPort || this._remoteMcpPort;
    if (!port) {
      throw new Error(`远程设备「${this.hostId}」未建立 MCP 反向转发端口`);
    }
    return rewriteMcpUrl(localUrl, port);
  }

  /** 执行 JSON-RPC 请求 */
  async rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    if (!this.channel || this.channel.isClosed) {
      throw new Error(`远程设备「${this.hostId}」当前未连接`);
    }
    return this.channel.request<T>(method, params, timeoutMs);
  }

  /** 发送远程任务取消；若当前处于断线重连窗口则排队待重连后补发（review-w3 #6） */
  cancelRun(runKey: string): void {
    this.pendingCancels.add(runKey);
    if (this.channel && !this.channel.isClosed) {
      void this.channel
        .request('agent.cancel', { runKey }, 10_000)
        .then(() => {
          this.pendingCancels.delete(runKey);
        })
        .catch(() => {
          // 保留在 pendingCancels，重连后补发
        });
    }
  }

  /** 订阅一个远程任务流；initialReplay=true 时先缓冲直播再执行有序 replay，杜绝漏事件窗口（review-w3 #7） */
  subscribeRun(sub: ActiveStreamSub, opts?: { initialReplay?: boolean }): () => void {
    const entry: InternalSub = {
      sub,
      replaying: !!opts?.initialReplay,
      liveBuffer: [],
      ended: false,
    };
    this.subs.set(sub.runKey, entry);
    return () => {
      if (this.subs.get(sub.runKey) === entry) {
        this.subs.delete(sub.runKey);
      }
    };
  }

  /** 对已通过 subscribeRun(..., { initialReplay: true }) 登记的任务执行无窗口有序补拉 */
  async completeInitialReplay(runKey: string): Promise<ReplayResult> {
    const entry = this.subs.get(runKey);
    if (!entry) throw new Error(`未订阅远程任务：${runKey}`);
    const rep = await this.rpc<ReplayResult>('events.replay', { runKey, afterSeq: entry.sub.lastSeq }, 15_000);
    if (!rep.found) {
      entry.replaying = false;
      entry.liveBuffer = [];
      entry.ended = true;
      return rep;
    }
    const { merged } = mergeOrderedEvents(entry.sub.lastSeq, rep.events, entry.liveBuffer, runKey);
    entry.liveBuffer = [];
    for (const ev of merged) {
      if (ev.seq <= entry.sub.lastSeq) continue;
      entry.sub.lastSeq = ev.seq;
      if (ev.event.kind === 'end') entry.ended = true;
      entry.sub.onEvent(ev);
    }
    if (!rep.running && !entry.ended && rep.finished) {
      entry.ended = true;
      const synthSeq = entry.sub.lastSeq + 1;
      entry.sub.lastSeq = synthSeq;
      entry.sub.onEvent({ runKey, seq: synthSeq, event: { kind: 'end', ...rep.finished } });
    }
    entry.replaying = false;
    return rep;
  }

  /** 刷新远程可用性与额度 */
  async refreshHealthAndQuota(): Promise<RemoteStatus> {
    const [availability, quota] = await Promise.all([
      this.rpc<AvailabilityMap>('availability').catch(() => undefined),
      this.rpc<QuotaMap>('quota').catch(() => undefined),
    ]);
    this.setStatus({
      state: this._status.state,
      ...(availability ? { availability } : {}),
      ...(quota ? { quota } : {}),
    });
    return this._status;
  }

  /** 为远程 http://localhost:PORT 建立 ssh -L 本地转发，返回本机可访问 URL */
  async forwardLocalUrl(remoteUrl: string): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(remoteUrl);
    } catch {
      throw new Error(`无效的访问地址：${remoteUrl}`);
    }
    if (!/^https?:$/i.test(parsed.protocol)) {
      throw new Error('仅支持转发 HTTP 或 HTTPS 地址');
    }
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())) {
      return remoteUrl;
    }
    const remotePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) {
      throw new Error(`无效的远程端口：${remoteUrl}`);
    }

    const existing = this.forwards.get(remotePort);
    if (existing && existing.proc.exitCode === null) {
      const u = new URL(remoteUrl);
      u.hostname = '127.0.0.1';
      u.port = String(existing.localPort);
      return u.toString();
    }

    const localPort = await allocateFreeLocalPort();
    const sshBin = resolveOpenSshBin('ssh');
    const args = buildSshLocalForwardArgs({
      target: this.opts.host.target,
      source: this.opts.host.source,
      port: this.opts.host.port,
      localPort,
      remotePort,
    });
    const proc = spawn(sshBin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const entry: LocalForwardEntry = { remotePort, localPort, proc };
    this.forwards.set(remotePort, entry);
    proc.once('exit', () => {
      if (this.forwards.get(remotePort) === entry) {
        this.forwards.delete(remotePort);
      }
    });

    try {
      await waitForLocalPortReady(localPort, proc, 6000);
    } catch (err) {
      this.forwards.delete(remotePort);
      try {
        proc.kill();
      } catch {
        // 忽略
      }
      throw err;
    }

    const u = new URL(remoteUrl);
    u.hostname = '127.0.0.1';
    u.port = String(localPort);
    return u.toString();
  }

  closeAllForwards(): void {
    for (const [, entry] of this.forwards) {
      try {
        entry.proc.kill();
      } catch {
        // 忽略
      }
    }
    this.forwards.clear();
  }

  /** 仅断开本机 attach 与转发（不取消远程 daemon 上运行中的任务；用于退出时“让远程任务继续运行”或测试断线重连） */
  detach(): void {
    this.intentionalDisconnect = true;
    this.connGen++;
    this.reconnectAbort?.abort();
    this.closeAllForwards();
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    if (this.proc) {
      try {
        this.proc.stdin?.end();
        this.proc.kill();
      } catch {
        // 忽略
      }
      this.proc = null;
    }
    this.setStatus({ state: 'disconnected', detail: undefined });
  }

  /** 主动断开连接：通知活跃订阅终止并清理所有转发 */
  disconnect(): void {
    const err = new Error('已手动断开远程设备连接');
    this.detach();
    for (const entry of [...this.subs.values()]) {
      if (!entry.ended) {
        entry.ended = true;
        entry.sub.onFatalDisconnect(err);
      }
    }
    this.subs.clear();
    this.pendingCancels.clear();
  }
}
