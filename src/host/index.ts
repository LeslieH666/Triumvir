import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RpcChannel, type HelloResult } from './rpc';
import {
  buildWindowsWmiLaunchScript,
  daemonEndpointFor,
  daemonTokenFileFor,
  ensurePrivateDir,
  HostDaemon,
  writePrivateFileAtomic,
  type DaemonRegistryMeta,
} from './daemon';

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return undefined;
}

function resolveHostDir(): string {
  return parseArg('--dir') || process.env.TRIUMVIR_HOST_DIR || join(homedir(), '.triumvir-host');
}

function resolveVersion(): string {
  return parseArg('--version') || process.env.TRIUMVIR_HOST_VERSION || '0.1.0';
}

function resolveExplicitEndpoint(): string | undefined {
  return parseArg('--endpoint') || process.env.TRIUMVIR_HOST_ENDPOINT || process.env.TRIUMVIR_HOST_PIPE || undefined;
}

function tryConnect(endpoint: string, timeoutMs = 1500): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect(endpoint);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    });
  });
}

function readTokenSafe(tokenFile: string): string | null {
  if (!existsSync(tokenFile)) return null;
  try {
    const token = readFileSync(tokenFile, 'utf8').trim();
    return token.length >= 16 ? token : null;
  } catch {
    return null;
  }
}

/** 连接并完成本地密钥认证与 hello 版本校验；成功后 detach 临时 RpcChannel，返回可直接透传的已认证 socket */
async function connectAndAuthenticate(
  endpoint: string,
  tokenFile: string,
  expectedVersion?: string,
  timeoutMs = 3000,
): Promise<{ sock: Socket; hello: HelloResult }> {
  const token = readTokenSafe(tokenFile);
  if (!token) {
    throw new Error('缺少 daemon 认证密钥文件');
  }
  const sock = await tryConnect(endpoint, timeoutMs);
  const ch = new RpcChannel(sock, sock);
  try {
    await ch.request('auth', { token }, timeoutMs);
    const hello = await ch.request<HelloResult>('hello', {}, timeoutMs);
    if (expectedVersion && hello.version !== expectedVersion) {
      throw new Error(`daemon 版本不匹配：期望 ${expectedVersion}，实际 ${hello.version}`);
    }
    ch.detach();
    return { sock, hello };
  } catch (err) {
    ch.close();
    sock.destroy();
    throw err;
  }
}

/** 若 current.json 记录了旧版本 daemon，通知其优雅 retire（旧版本仍继续在自身版本化端点服务在途任务） */
async function retirePreviousVersionIfNeeded(hostDir: string, newVersion: string): Promise<void> {
  const currentFile = join(hostDir, 'current.json');
  if (!existsSync(currentFile)) return;
  try {
    const meta = JSON.parse(readFileSync(currentFile, 'utf8')) as DaemonRegistryMeta;
    if (!meta?.version || meta.version === newVersion || !meta.endpoint || !meta.tokenFile) return;
    const { sock } = await connectAndAuthenticate(meta.endpoint, meta.tokenFile, meta.version, 1500);
    const ch = new RpcChannel(sock, sock);
    await ch.request('daemon.retire', {}, 2000).catch(() => undefined);
    ch.close();
    sock.destroy();
  } catch {
    // 旧 daemon 已不存在或无法连接，忽略
  }
}

function collectDaemonEnv(hostDir: string, version: string, explicitEndpoint?: string): Record<string, string> {
  const env: Record<string, string> = {
    TRIUMVIR_HOST_DIR: hostDir,
    TRIUMVIR_HOST_VERSION: version,
    ...(explicitEndpoint ? { TRIUMVIR_HOST_ENDPOINT: explicitEndpoint } : {}),
  };
  const passPrefix = /^(?:TRIUMVIR_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|HTTP_PROXY$|HTTPS_PROXY$|NO_PROXY$|ALL_PROXY$)/i;
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string') continue;
    if (k === 'PATH' || k === 'Path' || passPrefix.test(k)) {
      env[k] = v;
    }
  }
  return env;
}

function loadAndConsumeBootEnv(): void {
  const bootFile = parseArg('--boot');
  if (!bootFile || !existsSync(bootFile)) return;
  try {
    const parsed = JSON.parse(readFileSync(bootFile, 'utf8')) as { env?: Record<string, string> };
    if (parsed?.env && typeof parsed.env === 'object') {
      for (const [k, v] of Object.entries(parsed.env)) {
        if (typeof v === 'string') {
          process.env[k] = v;
        }
      }
    }
  } catch {
    // 忽略损坏的启动文件
  } finally {
    try {
      rmSync(bootFile, { force: true });
    } catch {
      // 忽略
    }
  }
}

function spawnDaemonDetached(hostDir: string, version: string, explicitEndpoint?: string): void {
  const scriptPath = process.argv[1];
  const baseArgs = [scriptPath, 'daemon', '--dir', hostDir, '--version', version];
  if (explicitEndpoint) {
    baseArgs.push('--endpoint', explicitEndpoint);
  }
  const daemonEnv = collectDaemonEnv(hostDir, version, explicitEndpoint);

  if (process.platform === 'win32') {
    const bootFile = join(hostDir, 'tokens', `boot-${randomBytes(8).toString('hex')}.json`);
    try {
      writePrivateFileAtomic(bootFile, JSON.stringify({ env: daemonEnv }));
      const wmiArgs = [...baseArgs, '--boot', bootFile];
      const psScript = buildWindowsWmiLaunchScript(process.execPath, wmiArgs, hostDir);
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        windowsHide: true,
        timeout: 8000,
        stdio: 'ignore',
      });
      return;
    } catch {
      try {
        rmSync(bootFile, { force: true });
      } catch {
        // 忽略
      }
      // WMI 不可用时回退 detached spawn
    }
  }

  const child = spawn(process.execPath, baseArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ...daemonEnv,
    },
  });
  child.unref();
}

async function ensureDaemon(hostDir: string, version: string, explicitEndpoint?: string): Promise<Socket> {
  ensurePrivateDir(hostDir);
  const endpoint = explicitEndpoint ?? daemonEndpointFor(hostDir, version);
  const tokenFile = daemonTokenFileFor(hostDir, endpoint);

  // 1. 尝试直连同版本（或显式指定端点）的已运行 daemon，并严格验证 auth + hello.version
  try {
    const { sock } = await connectAndAuthenticate(endpoint, tokenFile, version, 2000);
    return sock;
  } catch {
    // 端点无活跃 daemon；仅清理该版本自己的失效 POSIX socket
    if (process.platform !== 'win32' && existsSync(endpoint)) {
      rmSync(endpoint, { force: true });
    }
  }

  // 2. 若非隔离自定义端点，通知旧版本 daemon 退位（不中断旧版本在途任务，review-w3 #9）
  if (!explicitEndpoint) {
    await retirePreviousVersionIfNeeded(hostDir, version);
  }

  // 3. 启动脱离当前 SSH 会话（及 Windows OpenSSH Job Object）的常驻 daemon
  spawnDaemonDetached(hostDir, version, explicitEndpoint);

  // 4. 等待新 daemon 启动并完成 auth + hello 版本验证（最多 10 秒）
  const deadline = Date.now() + 10_000;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const { sock } = await connectAndAuthenticate(endpoint, tokenFile, version, 1500);
      return sock;
    } catch (err) {
      lastErr = err;
      await sleep(150);
    }
  }
  throw new Error(`启动 triumvir-host daemon 失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function runDaemon(): Promise<void> {
  loadAndConsumeBootEnv();
  const hostDir = resolveHostDir();
  const version = resolveVersion();
  const explicitEndpoint = resolveExplicitEndpoint();
  const daemon = new HostDaemon({
    hostDir,
    version,
    ...(explicitEndpoint ? { endpoint: explicitEndpoint } : {}),
    onExit: () => {
      process.exit(0);
    },
  });
  const onSignal = (): void => {
    void daemon.shutdown();
  };
  // 常驻 daemon 不因 SSH 断链引发的 SIGHUP/SIGINT 误退出，仅响应 SIGTERM、daemon.shutdown RPC 或空闲超时
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => {});
  }
  process.on('SIGTERM', onSignal);
  await daemon.start();
}

async function runAttach(): Promise<void> {
  const hostDir = resolveHostDir();
  const version = resolveVersion();
  const explicitEndpoint = resolveExplicitEndpoint();
  const sock = await ensureDaemon(hostDir, version, explicitEndpoint);

  // attach 已完成本地密钥认证与版本校验，此后将 SSH stdio 原样透传给 daemon
  process.stdin.pipe(sock);
  sock.pipe(process.stdout);

  const finish = (): void => {
    sock.destroy();
    process.exit(0);
  };
  process.stdin.once('end', finish);
  process.stdin.once('close', finish);
  process.stdin.once('error', finish);
  process.stdout.once('error', finish);
  sock.once('end', finish);
  sock.once('close', finish);
  sock.once('error', () => {
    process.exit(1);
  });
}

async function runStop(): Promise<void> {
  const hostDir = resolveHostDir();
  const version = resolveVersion();
  const explicitEndpoint = resolveExplicitEndpoint();
  const endpoint = explicitEndpoint ?? daemonEndpointFor(hostDir, version);
  const tokenFile = daemonTokenFileFor(hostDir, endpoint);
  try {
    const { sock } = await connectAndAuthenticate(endpoint, tokenFile, undefined, 1500);
    const ch = new RpcChannel(sock, sock);
    await ch.request('daemon.shutdown', {}, 3000).catch(() => undefined);
    ch.close();
    sock.destroy();
  } catch {
    // 未运行或已退出
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || 'attach';
  if (cmd === 'daemon') {
    await runDaemon();
  } else if (cmd === 'attach') {
    await runAttach();
  } else if (cmd === 'stop') {
    await runStop();
  } else if (cmd === 'probe') {
    const hostDir = resolveHostDir();
    const version = resolveVersion();
    const explicitEndpoint = resolveExplicitEndpoint();
    const endpoint = explicitEndpoint ?? daemonEndpointFor(hostDir, version);
    const tokenFile = daemonTokenFileFor(hostDir, endpoint);
    const { sock, hello } = await connectAndAuthenticate(endpoint, tokenFile, undefined, 1500);
    sock.destroy();
    process.stdout.write(JSON.stringify(hello) + '\n');
  } else {
    process.stderr.write(`Unknown triumvir-host command: ${cmd}\n`);
    process.exit(2);
  }
}

main().catch((err) => {
  process.stderr.write(`triumvir-host error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
