import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net';
import { hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import {
  RpcChannel,
  RpcError,
  type AgentEventNotification,
  type AgentRunParams,
  type HelloResult,
  type McpSetUpstreamResult,
  type PermAskParams,
  type PermAskResult,
  type PermResolvedNotification,
} from './rpc';
import { remoteAvailability, remoteHealth, remoteQuota, runRemoteAgent } from './agents';
import { canonicalHostPath, DaemonState } from './eventBuffer';
import {
  currentRemotePlatform,
  handleFsHome,
  handleWsExists,
  handleWsList,
  handleWsListRel,
  handleWsRead,
  handleWsRealpath,
  handleWsRemove,
  handleWsSnapshot,
  handleWsWrite,
  normalizeRemoteInputPath,
} from './workspaceOps';

export const DEFAULT_IDLE_EXIT_MS = 30 * 60 * 1000; // 30 分钟
const MCP_UPSTREAM_WAIT_MS = 15_000;

let cachedWinSid: string | null | undefined;

/** 获取当前 Windows 用户 SID（缓存；非 Windows 或失败返回 null） */
export function currentWindowsSid(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedWinSid !== undefined) return cachedWinSid;
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const m = /(S-1-[0-9-]+)/.exec(out);
    cachedWinSid = m ? m[1] : null;
  } catch {
    cachedWinSid = null;
  }
  return cachedWinSid;
}

export function sanitizeVersionKey(version: string): string {
  const clean = version.replace(/[^a-zA-Z0-9._-]/g, '_');
  return clean.slice(0, 32) || 'default';
}

/** Windows CreateProcess 命令行参数安全转义（处理空格与反斜杠/引号） */
function quoteWinCmdArg(arg: string): string {
  if (!arg.length) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function quotePsSingle(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * 构造 Windows WMI Win32_Process.Create 启动脚本：
 * 由 WmiPrvSE.exe 派生 daemon，彻底脱离 OpenSSH 会话的 Windows Job Object 与控制台，
 * 确保断开 attach / SSH 会话关闭时 daemon 不被连带杀掉，且 ShowWindow=0 无弹窗闪烁。
 */
export function buildWindowsWmiLaunchScript(nodeBin: string, daemonArgs: string[], cwd: string): string {
  const cmdLine = [nodeBin, ...daemonArgs].map(quoteWinCmdArg).join(' ');
  return [
    "$ErrorActionPreference='Stop'",
    "$sc = [wmiclass]'Win32_ProcessStartup'",
    '$si = $sc.CreateInstance()',
    '$si.ShowWindow = 0',
    `$r = ([wmiclass]'Win32_Process').Create(${quotePsSingle(cmdLine)}, ${quotePsSingle(cwd)}, $si)`,
    'if ($r.ReturnValue -ne 0) { exit [int]$r.ReturnValue }',
  ].join('; ');
}

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

/**
 * 版本化 daemon 监听端点（review-w3 #2 / #9 / #15）：
 * - 显式指定 TRIUMVIR_HOST_ENDPOINT / TRIUMVIR_HOST_PIPE 时优先使用（测试/冒烟完全隔离）
 * - Windows：\\.\pipe\triumvir-host-<SID或用户>-<version>
 * - POSIX：<hostDir>/d-<shortHash(version)>.sock（避免 macOS 104 字节 Unix socket 路径限制）
 */
export function daemonEndpointFor(hostDir: string, version = '0.1.0'): string {
  if (process.env.TRIUMVIR_HOST_ENDPOINT) return process.env.TRIUMVIR_HOST_ENDPOINT;
  if (process.platform === 'win32') {
    if (process.env.TRIUMVIR_HOST_PIPE) return process.env.TRIUMVIR_HOST_PIPE;
    const sid = currentWindowsSid();
    let ident = sid ?? 'user';
    if (!sid) {
      try {
        ident = userInfo().username || process.env.USERNAME || 'user';
      } catch {
        ident = process.env.USERNAME || 'user';
      }
    }
    const safeIdent = ident.replace(/[^a-zA-Z0-9._-]/g, '_');
    return `\\\\.\\pipe\\triumvir-host-${safeIdent}-${sanitizeVersionKey(version)}`;
  }
  return join(hostDir, `d-${shortHash(version)}.sock`);
}

/** 本地认证密钥文件路径（与 endpoint 唯一对应，仅当前用户可读，0600 / SID ACL） */
export function daemonTokenFileFor(hostDir: string, endpoint: string): string {
  return join(hostDir, 'tokens', `t-${shortHash(endpoint)}.token`);
}

export function daemonMetaFileFor(hostDir: string, version: string): string {
  return join(hostDir, 'daemons', `${sanitizeVersionKey(version)}.json`);
}

/** 确保目录仅当前用户可访问（POSIX 0700 + 所有者校验，review-w3 #2） */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const st = statSync(dir);
    if (st.uid !== process.getuid()) {
      throw new Error(`安装目录「${dir}」不属于当前用户（uid=${st.uid}），拒绝启动`);
    }
    try {
      chmodSync(dir, 0o700);
    } catch {
      // 忽略只读文件系统
    }
  }
}

/** 原子写入私有文件（POSIX 0600；Windows 使用 icacls 收紧为仅当前用户 SID 可读写） */
export function writePrivateFileAtomic(file: string, content: string): void {
  ensurePrivateDir(dirname(file));
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // 忽略
    }
  }
  renameSync(tmp, file);
  if (process.platform === 'win32') {
    const sid = currentWindowsSid();
    const principal = sid ? `*${sid}` : process.env.USERNAME;
    if (principal) {
      try {
        execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${principal}:(R,W)`], {
          timeout: 5000,
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        // 尽力收紧 ACL
      }
    }
  }
}

function tokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 主动探测本机回环端口是否可连通（用于正向确认 -R 反向转发已就绪，review-w3 #5） */
function probeLoopbackPort(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = netConnect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(false);
    });
  });
}

export interface DaemonRegistryMeta {
  pid: number;
  version: string;
  endpoint: string;
  tokenFile: string;
  mcpProxyPort: number;
  startedAt: number;
  retired?: boolean;
}

export interface HostDaemonOptions {
  hostDir: string;
  version: string;
  endpoint?: string;
  idleExitMs?: number;
  permTimeoutMs?: number;
  onExit?: () => void;
}

interface ClientSession {
  channel: RpcChannel;
  socket: Socket;
  clientId: string;
  authenticated: boolean;
  deliveredPerms: Set<string>;
}

/**
 * triumvir-host 常驻守护进程（review-w3 #2/#5/#8/#9/#10 加固版）：
 * - 账号隔离：POSIX 0700 目录 + 0600 socket + 所有者校验；Windows SID 管道 + 0600/ACL 密钥文件
 * - 握手认证：所有连接必须先完成 auth { token } 才注册业务 RPC
 * - 固定回环 MCP 代理：监听 127.0.0.1:<mcpProxyPort> 转发至当前 -R 上游端口，重连换端口不断流
 * - 版本化端点：retire 后拒绝新任务但继续在原版本端点服务已有任务的 replay/cancel/perm/mcp，完成后自清理
 * - 授权工作区边界：ws.read/ws.write/ws.snapshot/ws.remove/ws.listRel 仅允许访问已授权根路径
 */
export class HostDaemon {
  readonly state: DaemonState;
  readonly endpoint: string;
  readonly tokenFile: string;
  readonly authToken: string;

  private readonly clients = new Set<ClientSession>();
  private readonly authorizedRoots = new Set<string>();
  private server: Server | null = null;
  private mcpProxyServer: Server | null = null;
  private _mcpProxyPort = 0;
  private upstreamMcpPort = 0;
  private readonly upstreamWaiters = new Set<(port: number) => void>();
  private readonly mcpProxySockets = new Set<{ client: Socket; upstream: Socket; port: number }>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private retired = false;
  private closed = false;
  private ownsSocket = false;

  constructor(private readonly opts: HostDaemonOptions) {
    this.endpoint = opts.endpoint ?? daemonEndpointFor(opts.hostDir, opts.version);
    this.tokenFile = daemonTokenFileFor(opts.hostDir, this.endpoint);
    this.authToken = randomBytes(32).toString('hex');
    this.state = new DaemonState({
      permTimeoutMs: opts.permTimeoutMs,
      lockDir: join(opts.hostDir, 'locks'),
      version: opts.version,
      onPermResolved: (info) => this.broadcastPermResolved(info),
    });
  }

  get mcpProxyPort(): number {
    return this._mcpProxyPort;
  }

  async start(): Promise<void> {
    ensurePrivateDir(this.opts.hostDir);
    ensurePrivateDir(join(this.opts.hostDir, 'tokens'));
    ensurePrivateDir(join(this.opts.hostDir, 'daemons'));
    ensurePrivateDir(join(this.opts.hostDir, 'locks'));

    if (process.platform !== 'win32' && existsSync(this.endpoint)) {
      rmSync(this.endpoint, { force: true });
    }

    // 1. 启动固定回环 MCP 代理（127.0.0.1:0 -> 动态 -R 上游端口）
    await this.startMcpProxy();

    // 2. 先落盘认证密钥再监听端点，避免客户端刚连上时 token 文件尚未就绪的竞态
    writePrivateFileAtomic(this.tokenFile, this.authToken + '\n');

    // 3. 启动主 IPC 服务
    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.endpoint, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', () => {
      // 忽略运行期瞬时 accept/pipe 错误，避免崩溃守护进程
    });
    this.ownsSocket = true;

    if (process.platform !== 'win32') {
      try {
        chmodSync(this.endpoint, 0o600);
      } catch {
        // 忽略
      }
    }

    // 4. 写入原子版本注册表并启动空闲计时器
    this.writeRegistryMeta();
    this.resetIdleTimer();
  }

  private async startMcpProxy(): Promise<void> {
    const proxy = createServer((clientSock) => {
      void this.handleMcpProxyConnection(clientSock);
    });
    this.mcpProxyServer = proxy;
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', () => {
        proxy.off('error', reject);
        const addr = proxy.address();
        this._mcpProxyPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
    proxy.on('error', () => {
      // 忽略运行期瞬时代理监听错误
    });
  }

  private async handleMcpProxyConnection(clientSock: Socket): Promise<void> {
    // 持久绑定 error 监听，防止等待上游或拆链期间出现未捕获 Socket 错误拖垮 daemon
    let upstream: Socket | null = null;
    let pair: { client: Socket; upstream: Socket; port: number } | null = null;
    const cleanup = (): void => {
      if (pair) this.mcpProxySockets.delete(pair);
      if (!clientSock.destroyed) clientSock.destroy();
      if (upstream && !upstream.destroyed) upstream.destroy();
    };
    clientSock.on('error', cleanup);

    let targetPort = this.upstreamMcpPort;
    if (!targetPort) {
      // 断线重连窗口期短暂等待新 -R 上游端口到位
      targetPort = await new Promise<number>((resolve) => {
        const timer = setTimeout(() => {
          this.upstreamWaiters.delete(onReady);
          resolve(0);
        }, MCP_UPSTREAM_WAIT_MS);
        const onReady = (p: number): void => {
          clearTimeout(timer);
          this.upstreamWaiters.delete(onReady);
          resolve(p);
        };
        this.upstreamWaiters.add(onReady);
        clientSock.once('close', () => {
          clearTimeout(timer);
          this.upstreamWaiters.delete(onReady);
          resolve(0);
        });
      });
    }

    if (clientSock.destroyed) return;
    if (!targetPort) {
      const body = '本地 MCP 通道暂时断开，请等待 SSH 重连完成';
      clientSock.end(
        `HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }

    upstream = netConnect({ host: '127.0.0.1', port: targetPort });
    pair = { client: clientSock, upstream, port: targetPort };
    this.mcpProxySockets.add(pair);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
    let upstreamErrored = false;
    upstream.on('error', () => {
      if (upstreamErrored) return;
      upstreamErrored = true;
      if (pair) this.mcpProxySockets.delete(pair);
      if (!clientSock.destroyed && !clientSock.writableEnded) {
        const body = '本地 MCP 反向转发暂不可用';
        clientSock.end(
          `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      }
      if (upstream && !upstream.destroyed) upstream.destroy();
    });
    upstream.once('close', () => {
      if (pair) this.mcpProxySockets.delete(pair);
      if (!clientSock.destroyed) clientSock.destroy();
    });
    clientSock.once('close', () => {
      if (pair) this.mcpProxySockets.delete(pair);
      if (upstream && !upstream.destroyed) upstream.destroy();
    });
  }

  private setUpstreamMcpPort(port: number): void {
    const prev = this.upstreamMcpPort;
    this.upstreamMcpPort = port;
    // 上游 -R 端口切换时主动关闭旧连接，防止 HTTP/1.1 keep-alive 连接池继续粘在旧端口上
    if (prev !== port) {
      for (const pair of [...this.mcpProxySockets]) {
        if (pair.port !== port) {
          this.mcpProxySockets.delete(pair);
          pair.client.destroy();
          pair.upstream.destroy();
        }
      }
    }
    if (port > 0) {
      for (const wake of [...this.upstreamWaiters]) {
        wake(port);
      }
    }
  }

  private writeRegistryMeta(): void {
    const meta: DaemonRegistryMeta = {
      pid: process.pid,
      version: this.opts.version,
      endpoint: this.endpoint,
      tokenFile: this.tokenFile,
      mcpProxyPort: this._mcpProxyPort,
      startedAt: Date.now(),
      ...(this.retired ? { retired: true } : {}),
    };
    try {
      writePrivateFileAtomic(daemonMetaFileFor(this.opts.hostDir, this.opts.version), JSON.stringify(meta, null, 2) + '\n');
      if (!this.retired && !this.opts.endpoint && !process.env.TRIUMVIR_HOST_ENDPOINT && !process.env.TRIUMVIR_HOST_PIPE) {
        writePrivateFileAtomic(join(this.opts.hostDir, 'current.json'), JSON.stringify(meta, null, 2) + '\n');
      }
    } catch {
      // 忽略元信息写入失败
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed) return;
    const ms = this.opts.idleExitMs ?? Number(process.env.TRIUMVIR_DAEMON_IDLE_MS || DEFAULT_IDLE_EXIT_MS);
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.state.activeRunCount === 0) {
        void this.shutdown();
      } else {
        this.resetIdleTimer();
      }
    }, ms);
    this.idleTimer.unref?.();
  }

  private handleConnection(socket: Socket): void {
    // 永久挂兜底 error 监听：即使 RpcChannel.handleClose() 卸载了自身 error 监听，Windows 命名管道断链的 EPIPE/ECONNRESET 也绝不会拖垮 daemon
    socket.on('error', () => {
      // 由 channel.onClose / socket.destroy 统一清理
    });
    const channel = new RpcChannel(socket, socket);
    const session: ClientSession = {
      channel,
      socket,
      clientId: randomUUID(),
      authenticated: false,
      deliveredPerms: new Set(),
    };
    this.clients.add(session);
    this.resetIdleTimer();

    channel.onClose(() => {
      this.clients.delete(session);
      session.deliveredPerms.clear();
      socket.destroy();
      if (this.clients.size === 0) {
        // 无存活客户端时清空旧 -R 上游端口，待新连接建立后由 mcp.setUpstream 更新
        this.upstreamMcpPort = 0;
      }
      this.checkRetiredExit();
    });

    // 认证前只开放 auth 握手，严禁注册任何敏感 RPC（review-w3 #2）
    channel.onRequest('auth', (params: { token?: string; clientId?: string } | undefined) => {
      const provided = typeof params?.token === 'string' ? params.token.trim() : '';
      if (!provided || !tokenEquals(provided, this.authToken)) {
        throw new RpcError(-32001, 'daemon 认证失败：密钥无效');
      }
      if (params?.clientId && typeof params.clientId === 'string') {
        session.clientId = params.clientId;
      }
      if (!session.authenticated) {
        session.authenticated = true;
        this.registerAuthenticatedHandlers(session);
      }
      return { ok: true, clientId: session.clientId, version: this.opts.version };
    });
  }

  private authorizeRoot(root: string): string {
    const native = normalizeRemoteInputPath(root);
    const canon = canonicalHostPath(native);
    this.authorizedRoots.add(canon);
    return canon;
  }

  private assertAuthorizedRoot(root: string): void {
    const native = normalizeRemoteInputPath(root);
    const canon = canonicalHostPath(native);
    if (!this.authorizedRoots.has(canon)) {
      throw new RpcError(-32003, '工作区根目录未授权访问，请先授权该工作区');
    }
  }

  private broadcastNotification(method: string, params: unknown): void {
    for (const s of this.clients) {
      if (s.authenticated && !s.channel.isClosed) s.channel.notify(method, params);
    }
  }

  private broadcastPermResolved(info: PermResolvedNotification): void {
    const rec = this.state.getRun(info.runKey);
    const ownerId = rec?.ownerClientId;
    for (const s of this.clients) {
      if (!s.authenticated || s.channel.isClosed) continue;
      if (!ownerId || s.clientId === ownerId || s.deliveredPerms.has(info.requestId)) {
        s.deliveredPerms.delete(info.requestId);
        s.channel.notify('perm.resolved', info);
      }
    }
  }

  private findOwnerSession(runKey: string): ClientSession | undefined {
    const rec = this.state.getRun(runKey);
    const ownerId = rec?.ownerClientId;
    if (ownerId) {
      for (const s of this.clients) {
        if (s.authenticated && !s.channel.isClosed && s.clientId === ownerId) {
          return s;
        }
      }
    }
    return undefined;
  }

  private deliverPermToSession(session: ClientSession, params: PermAskParams): void {
    if (!session.authenticated || session.deliveredPerms.has(params.requestId) || session.channel.isClosed) return;
    session.deliveredPerms.add(params.requestId);
    void session.channel
      .request<PermAskResult>('perm.ask', params, 0)
      .then((res) => {
        this.state.resolvePermission(params.requestId, !!res?.allow, false);
      })
      .catch(() => {
        // 客户端断线或通道关闭：不提前拒绝，保留挂起状态等待所有者重连补发或 15 分钟自动过期
        session.deliveredPerms.delete(params.requestId);
      });
  }

  private requestPermissionFromOwner(
    runKey: string,
    tool: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { params, promise } = this.state.createPermission(runKey, tool, input, signal);
    const owner = this.findOwnerSession(runKey);
    if (owner) {
      this.deliverPermToSession(owner, params);
    }
    return promise;
  }

  private registerAuthenticatedHandlers(session: ClientSession): void {
    const { channel } = session;

    channel.onRequest('hello', (params: { clientId?: string } | undefined): HelloResult => {
      this.resetIdleTimer();
      if (params?.clientId && typeof params.clientId === 'string') {
        session.clientId = params.clientId;
      }
      const home = handleFsHome();
      return {
        version: this.opts.version,
        platform: currentRemotePlatform(),
        arch: process.arch,
        hostname: hostname(),
        home: home.path,
        nativeHome: home.nativePath,
        pid: process.pid,
        hostDir: this.opts.hostDir,
        endpoint: this.endpoint,
        mcpProxyPort: this._mcpProxyPort,
        ...(this.retired ? { retired: true } : {}),
        activeRuns: this.state.activeRunKeys(),
      };
    });

    channel.onRequest('mcp.setUpstream', async (params: { port: number; skipProbe?: boolean }): Promise<McpSetUpstreamResult> => {
      this.resetIdleTimer();
      const port = Number(params?.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new RpcError(-32602, `无效的 MCP 反向转发端口：${String(params?.port)}`);
      }
      if (!params?.skipProbe) {
        const reachable = await probeLoopbackPort(port, 2500);
        if (!reachable) {
          throw new RpcError(-32004, `远程回环端口 127.0.0.1:${port} 不可达，SSH 反向转发尚未就绪`);
        }
      }
      this.setUpstreamMcpPort(port);
      return { ok: true, proxyPort: this._mcpProxyPort, upstreamPort: port };
    });

    channel.onRequest('health', async () => {
      this.resetIdleTimer();
      return remoteHealth();
    });

    channel.onRequest('availability', async () => {
      this.resetIdleTimer();
      return remoteAvailability();
    });

    channel.onRequest('quota', async () => {
      this.resetIdleTimer();
      return remoteQuota();
    });

    channel.onRequest('fs.home', () => {
      this.resetIdleTimer();
      return handleFsHome();
    });

    channel.onRequest('ws.authorize', (params: { root: string }) => {
      this.resetIdleTimer();
      const canon = this.authorizeRoot(params.root);
      return { ok: true, root: canon };
    });

    channel.onRequest('ws.exists', (params: { root: string }) => {
      this.resetIdleTimer();
      return handleWsExists(params.root);
    });

    channel.onRequest('ws.realpath', (params: { root: string }) => {
      this.resetIdleTimer();
      return handleWsRealpath(params.root);
    });

    /** 仅用于 RemoteBrowser 浏览任意目录 */
    channel.onRequest('ws.list', (params: { dir?: string } | undefined) => {
      this.resetIdleTimer();
      return handleWsList(params?.dir);
    });

    /** 仅用于已授权工作区内部列目录（严格受 root 边界约束，review-w3 #10） */
    channel.onRequest('ws.listRel', (params: { root: string; rel?: string }) => {
      this.resetIdleTimer();
      this.assertAuthorizedRoot(params.root);
      return handleWsListRel(params.root, params.rel);
    });

    channel.onRequest('ws.snapshot', (params: { root: string }) => {
      this.resetIdleTimer();
      this.assertAuthorizedRoot(params.root);
      return handleWsSnapshot(params.root);
    });

    channel.onRequest('ws.read', (params: { root: string; rel: string }) => {
      this.resetIdleTimer();
      this.assertAuthorizedRoot(params.root);
      return handleWsRead(params.root, params.rel);
    });

    channel.onRequest('ws.write', (params: { root: string; rel: string; dataBase64: string }) => {
      this.resetIdleTimer();
      this.assertAuthorizedRoot(params.root);
      return handleWsWrite(params.root, params.rel, params.dataBase64);
    });

    channel.onRequest('ws.remove', (params: { root: string; rel: string }) => {
      this.resetIdleTimer();
      this.assertAuthorizedRoot(params.root);
      return handleWsRemove(params.root, params.rel);
    });

    channel.onRequest('ws.lock', (params: { root: string; ownerId: string }) => {
      this.resetIdleTimer();
      this.authorizeRoot(params.root);
      this.state.acquireLock(params.root, params.ownerId);
      return { ok: true };
    });

    channel.onRequest('ws.unlock', (params: { root: string; ownerId: string }) => {
      this.resetIdleTimer();
      this.assertAuthorizedRoot(params.root);
      this.state.releaseLockByRoot(params.root, params.ownerId);
      return { ok: true };
    });

    channel.onRequest('agent.run', (params: AgentRunParams) => {
      this.resetIdleTimer();
      if (this.retired) {
        throw new Error('旧版本主机正在等待现有任务结束，请重新连接新版本');
      }
      const wsRoot = params.workspaceRoot ?? params.task.cwd;
      this.authorizeRoot(wsRoot);
      const lock = !params.task.readOnly && params.lockOwner ? { workspaceRoot: wsRoot, ownerId: params.lockOwner } : undefined;
      const rec = this.state.startRun(params.runKey, lock, session.clientId);

      void (async () => {
        let lastOutput = '';
        let lastSessionId: string | undefined;
        try {
          for await (const ev of runRemoteAgent(params.runKey, params.agent, params.task, params.ctx, {
            signal: rec.abort.signal,
            requestPermission: (tool, input) =>
              this.requestPermissionFromOwner(params.runKey, tool, input, rec.abort.signal),
          })) {
            if (ev.kind === 'done') {
              lastOutput = ev.output;
              if (ev.sessionId) lastSessionId = ev.sessionId;
            } else if (ev.kind === 'session') {
              lastSessionId = ev.sessionId;
            }
            const note: AgentEventNotification = this.state.appendEvent(params.runKey, ev);
            this.broadcastNotification('agent.event', note);
            this.resetIdleTimer();
          }
          const endNote = this.state.finishRun(params.runKey, {
            ok: true,
            output: lastOutput,
            ...(lastSessionId ? { sessionId: lastSessionId } : {}),
          });
          if (endNote) this.broadcastNotification('agent.event', endNote);
        } catch (err) {
          const msg = rec.abort.signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err);
          const endNote = this.state.finishRun(params.runKey, { ok: false, error: msg });
          if (endNote) this.broadcastNotification('agent.event', endNote);
        } finally {
          this.resetIdleTimer();
          this.checkRetiredExit();
        }
      })();

      return { ok: true, runKey: params.runKey };
    });

    channel.onRequest('agent.cancel', (params: { runKey: string }) => {
      this.resetIdleTimer();
      const cancelled = this.state.cancelRun(params.runKey);
      return { ok: cancelled };
    });

    channel.onRequest('events.replay', (params: { runKey: string; afterSeq?: number }) => {
      this.resetIdleTimer();
      // 重连补拉时将该任务的所有权重新绑定到当前已认证客户端，并向其补投挂起权限（review-w3 #8）
      this.state.setRunOwner(params.runKey, session.clientId);
      const res = this.state.replay(params.runKey, params.afterSeq ?? 0);
      for (const p of res.pendingPerms) {
        this.deliverPermToSession(session, p);
      }
      return res;
    });

    channel.onRequest('events.listActive', () => {
      this.resetIdleTimer();
      return { activeRuns: this.state.activeRunKeys() };
    });

    channel.onRequest('perm.respond', (params: { requestId: string; allow: boolean }) => {
      this.resetIdleTimer();
      return { ok: this.state.resolvePermission(params.requestId, !!params.allow, false) };
    });

    channel.onRequest('daemon.retire', () => {
      this.retire();
      return { ok: true, activeRuns: this.state.activeRunCount, endpoint: this.endpoint };
    });

    channel.onRequest('daemon.shutdown', () => {
      setTimeout(() => {
        void this.shutdown();
      }, 20).unref?.();
      return { ok: true };
    });
  }

  /**
   * 版本升级退位（review-w3 #9）：
   * 保持旧版独立版本化端点继续监听，拒绝新 agent.run，但继续服务已有任务的 replay/cancel/perm/mcp，
   * 直到全部在途任务完成后再优雅退出并仅清理自己的 socket 与元信息。
   */
  retire(): void {
    if (this.retired) return;
    this.retired = true;
    this.writeRegistryMeta();
    this.checkRetiredExit();
  }

  private checkRetiredExit(): void {
    if (this.retired && this.state.activeRunCount === 0) {
      void this.shutdown();
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.state.disposeAll();
    for (const wake of [...this.upstreamWaiters]) {
      wake(0);
    }
    this.upstreamWaiters.clear();
    for (const s of this.clients) {
      s.channel.close();
      s.socket.destroy();
    }
    this.clients.clear();
    for (const pair of [...this.mcpProxySockets]) {
      this.mcpProxySockets.delete(pair);
      pair.client.destroy();
      pair.upstream.destroy();
    }
    if (this.mcpProxyServer) {
      await new Promise<void>((resolve) => {
        this.mcpProxyServer!.close(() => resolve());
      }).catch(() => undefined);
      this.mcpProxyServer = null;
    }
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      }).catch(() => undefined);
      this.server = null;
    }
    // 仅清理自己持有的版本化 socket、密钥文件与元信息，绝不误删继任版本的端点
    if (this.ownsSocket && process.platform !== 'win32' && existsSync(this.endpoint)) {
      rmSync(this.endpoint, { force: true });
    }
    rmSync(this.tokenFile, { force: true });
    rmSync(daemonMetaFileFor(this.opts.hostDir, this.opts.version), { force: true });
    this.opts.onExit?.();
  }
}
