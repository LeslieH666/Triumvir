import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { RemoteCheck, RemoteHost, RemotePlatform } from '@shared/types';
import {
  buildPowerShellScript,
  buildScpUploadArgs,
  buildSshExecArgs,
  encodePowerShellCommand,
  quotePosixArg,
  quotePowerShellArg,
  resolveOpenSshBin,
} from './sshArgs';

const execFileP = promisify(execFile);
const PROBE_RETRY_DELAYS_MS = [300, 800];
const MAX_DIAG_LEN = 260;

/** 同 (target, port, version) 进程内部署互斥，防止并行连接重复上传安装（review-w3 #12） */
const inflightDeploys = new Map<string, Promise<DeployResult>>();

export interface RemoteEnvInfo {
  platform: RemotePlatform;
  nodeBin: string;
  nodeVersion: string;
  nodeMajor: number;
  npmAvailable: boolean;
  npmVersion?: string;
  homeDir: string;
  hostDir: string;
  freeBytes?: number;
}

export interface DeployResult {
  platform: RemotePlatform;
  nodeBin: string;
  hostDir: string;
  version: string;
  hostScriptPath: string;
  installedNow: boolean;
}

export interface DeployOptions {
  /** 覆盖远程安装目录（默认取 TRIUMVIR_HOST_DIR，否则 ~/.triumvir-host） */
  remoteHostDir?: string;
  /** 覆盖本机 host.cjs 路径 */
  hostBundlePath?: string;
  /** 覆盖本机 package.json 路径 */
  packageJsonPath?: string;
  /** 仅测试场景可选跳过远程 npm install（仍上传 host.cjs + package.json） */
  skipNpmInstall?: boolean;
  /** 进度回调（用于 RemoteStatus.detail） */
  onProgress?: (step: string) => void;
  /** 可选取消信号（用户关闭连接向导或断开时中止探测与部署，review-w3 #14） */
  signal?: AbortSignal;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
}

export interface ParsedSshError {
  code?: number | string;
  stderr: string;
  stdout: string;
  message: string;
  category: 'auth' | 'host-key' | 'network' | 'timeout' | 'aborted' | 'remote';
  transient: boolean;
}

function cleanDiagText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/-EncodedCommand\s+[A-Za-z0-9+/=]+/gi, '-EncodedCommand <script>')
    .replace(/\r/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, MAX_DIAG_LEN);
}

/** 提取 SSH/execFile 异常的退出码与 stderr，转译为可读中文诊断且绝不回显 base64 命令（review-w3 #11） */
export function parseSshError(err: unknown): ParsedSshError {
  const e = err as {
    code?: number | string;
    killed?: boolean;
    signal?: string;
    stderr?: string;
    stdout?: string;
    message?: string;
    name?: string;
  };
  const stderr = cleanDiagText(e?.stderr);
  const stdout = cleanDiagText(e?.stdout);
  const rawMsg = cleanDiagText(e?.message || String(err));
  const combined = `${stderr}\n${rawMsg}`;

  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR') {
    return { code: e.code, stderr, stdout, message: '操作已取消', category: 'aborted', transient: false };
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No .* host key is known/i.test(combined)) {
    return {
      code: e?.code,
      stderr,
      stdout,
      message: 'SSH 主机指纹校验未通过，请重新核对并信任该设备指纹',
      category: 'host-key',
      transient: false,
    };
  }
  if (/Permission denied|Authentication failed|Too many authentication failures/i.test(combined)) {
    return {
      code: e?.code,
      stderr,
      stdout,
      message: `SSH 认证失败（请确认密钥或 ssh-agent 已配置免密登录）${stderr ? `：${stderr}` : ''}`,
      category: 'auth',
      transient: false,
    };
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(combined)) {
    return {
      code: e?.code,
      stderr,
      stdout,
      message: `无法解析远程主机地址${stderr ? `：${stderr}` : ''}`,
      category: 'network',
      transient: false,
    };
  }
  if (/No route to host|Connection refused|Network is unreachable/i.test(combined)) {
    return {
      code: e?.code,
      stderr,
      stdout,
      message: `无法连接到远程设备${stderr ? `：${stderr}` : ''}`,
      category: 'network',
      transient: true,
    };
  }
  if (e?.killed || /timed out|ETIMEDOUT|Connection timed out/i.test(combined)) {
    return {
      code: e?.code,
      stderr,
      stdout,
      message: `SSH 请求超时${stderr ? `：${stderr}` : ''}`,
      category: 'timeout',
      transient: true,
    };
  }
  if (/Connection reset|Broken pipe|kex_exchange_identification|Connection closed by remote host/i.test(combined)) {
    return {
      code: e?.code,
      stderr,
      stdout,
      message: `SSH 连接被远端中断${stderr ? `：${stderr}` : ''}`,
      category: 'network',
      transient: true,
    };
  }

  const exitSuffix = e?.code !== undefined ? `（退出码 ${e.code}）` : '';
  const detail = stderr || stdout || '远程命令执行失败';
  return {
    code: e?.code,
    stderr,
    stdout,
    message: `${detail}${exitSuffix}`,
    category: 'remote',
    transient: !stderr && !stdout,
  };
}

/** 同步执行一条远程 SSH 命令（带 windowsHide: true、BatchMode=yes 与 `--` 选项边界） */
export async function sshExec(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  command: string,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<SshExecResult> {
  signal?.throwIfAborted();
  const sshBin = resolveOpenSshBin('ssh');
  const args = buildSshExecArgs({
    target: host.target,
    source: host.source,
    port: host.port,
    command,
  });
  const res = await execFileP(sshBin, args, {
    timeout: timeoutMs,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  });
  return { stdout: res.stdout, stderr: res.stderr };
}

/** 同步上传本机文件到远程路径（带 `--` 选项边界） */
export async function scpUpload(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  localFile: string,
  remotePath: string,
  platform: RemotePlatform,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const scpBin = resolveOpenSshBin('scp');
  const args = buildScpUploadArgs({
    target: host.target,
    source: host.source,
    port: host.port,
    localFile,
    remotePath,
    platform,
  });
  await execFileP(scpBin, args, {
    timeout: timeoutMs,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  });
}

/** 在 Windows 远程通过带 UTF-8 BOM 的临时 .ps1 脚本执行多行 PowerShell（遵循 CLAUDE.md） */
export async function runRemotePowerShellFile(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  remoteDir: string,
  scriptBody: string,
  timeoutMs = 300_000,
  signal?: AbortSignal,
): Promise<SshExecResult> {
  const mkCmd = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
    `New-Item -ItemType Directory -Force -Path ${quotePowerShellArg(remoteDir)} | Out-Null`,
  )}`;
  await sshExec(host, mkCmd, 20_000, signal);

  const tmpDir = mkdtempSync(join(tmpdir(), 'triumvir-ps-'));
  const fileName = `.triumvir-${randomBytes(4).toString('hex')}.ps1`;
  const localPs = join(tmpDir, fileName);
  const remotePs = win32.join(remoteDir, fileName);
  try {
    writeFileSync(localPs, buildPowerShellScript(scriptBody));
    await scpUpload(host, localPs, remotePs, 'win32', 30_000, signal);
    return await sshExec(
      host,
      `powershell -NoProfile -ExecutionPolicy Bypass -File "${remotePs}"`,
      timeoutMs,
      signal,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    const rmCmd = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
      `Remove-Item -Force -ErrorAction SilentlyContinue ${quotePowerShellArg(remotePs)}`,
    )}`;
    await sshExec(host, rmCmd, 10_000).catch(() => undefined);
  }
}

/** 定位本机构建产物 out/host/host.cjs */
export function resolveHostBundlePath(override?: string): string {
  if (override && existsSync(override)) return override;
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, 'host', 'host.cjs') : '',
    resolve(process.cwd(), 'out', 'host', 'host.cjs'),
    resolve(import.meta.dirname, '../../host/host.cjs'),
    resolve(import.meta.dirname, '../../../out/host/host.cjs'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('找不到 triumvir-host 构建产物（out/host/host.cjs），请先运行 npm run build');
}

/** 读取本机 package-lock.json（精确锁定版本，review-w3 #12）或 package.json 中的应用版本与两个 Agent SDK 版本 */
export function readLocalHostPackageSpec(overridePkgPath?: string): {
  appVersion: string;
  claudeSdkVersion: string;
  codexSdkVersion: string;
} {
  const candidates = [
    overridePkgPath ?? '',
    resolve(process.cwd(), 'package.json'),
    resolve(import.meta.dirname, '../../../package.json'),
    resolve(import.meta.dirname, '../../package.json'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (!existsSync(c)) continue;
    try {
      const pkg = JSON.parse(readFileSync(c, 'utf8')) as {
        version?: string;
        dependencies?: Record<string, string>;
      };
      if (pkg?.dependencies) {
        let claudeVer = pkg.dependencies['@anthropic-ai/claude-agent-sdk'] ?? '^0.3.337';
        let codexVer = pkg.dependencies['@openai/codex-sdk'] ?? '^0.174.0';
        // 优先从同目录 package-lock.json 读取精确解析版本，避免远程漂移安装不兼容版本
        const lockPath = join(c, '..', 'package-lock.json');
        if (existsSync(lockPath)) {
          try {
            const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
              packages?: Record<string, { version?: string }>;
            };
            const lockedClaude = lock?.packages?.['node_modules/@anthropic-ai/claude-agent-sdk']?.version;
            const lockedCodex = lock?.packages?.['node_modules/@openai/codex-sdk']?.version;
            if (lockedClaude) claudeVer = lockedClaude;
            if (lockedCodex) codexVer = lockedCodex;
          } catch {
            // 回退到 package.json 声明版本
          }
        }
        return {
          appVersion: pkg.version ?? '0.1.0',
          claudeSdkVersion: claudeVer,
          codexSdkVersion: codexVer,
        };
      }
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return {
    appVersion: '0.1.0',
    claudeSdkVersion: '^0.3.337',
    codexSdkVersion: '^0.174.0',
  };
}

/** 计算与当前 host.cjs + SDK 版本对应的唯一 host 版本号 */
export function computeHostVersion(bundlePath: string, spec: ReturnType<typeof readLocalHostPackageSpec>): string {
  const hash = createHash('sha256')
    .update(readFileSync(bundlePath))
    .update('\0')
    .update(spec.claudeSdkVersion)
    .update('\0')
    .update(spec.codexSdkVersion)
    .digest('hex')
    .slice(0, 8);
  return `${spec.appVersion}-${hash}`;
}

export interface PlatformProbeExecFn {
  (
    host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
    command: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<SshExecResult>;
}

/**
 * 远程平台检测（contract-w3 #4 / review-w3 #11）：
 * - 先尝试 uname -sm，失败再回退 Windows PowerShell
 * - 对瞬时探测故障（空输出、超时、连接重置）做最多 3 次有上限退避重试
 * - 对认证/主机指纹/域名解析错误立即失败，不浪费重试
 * - 错误信息保留退出码与清理后的 stderr，绝不回显 base64 命令
 */
export async function detectRemotePlatform(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  opts: { signal?: AbortSignal; exec?: PlatformProbeExecFn; retryDelaysMs?: number[] } = {},
): Promise<RemotePlatform> {
  const execFn = opts.exec ?? sshExec;
  const delays = opts.retryDelaysMs ?? PROBE_RETRY_DELAYS_MS;
  const maxAttempts = delays.length + 1;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    opts.signal?.throwIfAborted();
    let unameDiag = '';
    try {
      const { stdout } = await execFn(host, 'uname -sm', 15_000, opts.signal);
      const out = stdout.trim();
      if (/^Linux\b/i.test(out)) return 'linux';
      if (/^Darwin\b/i.test(out)) return 'darwin';
      if (/^(MINGW|MSYS|CYGWIN|Windows)/i.test(out)) return 'win32';
      unameDiag = out ? `uname 返回「${cleanDiagText(out)}」` : 'uname 返回空输出';
    } catch (err) {
      const parsed = parseSshError(err);
      if (parsed.category === 'aborted' || parsed.category === 'auth' || parsed.category === 'host-key') {
        throw new Error(parsed.message);
      }
      if (!parsed.transient && parsed.category === 'network') {
        throw new Error(parsed.message);
      }
      unameDiag = parsed.message;
    }

    const psCmd = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
      '[Environment]::OSVersion.Platform.ToString()',
    )}`;
    try {
      const { stdout } = await execFn(host, psCmd, 15_000, opts.signal);
      const out = stdout.trim();
      if (/Win32NT|Win32/i.test(out)) return 'win32';
      const reason = out ? `PowerShell 返回「${cleanDiagText(out)}」` : '远程设备未返回操作系统信息（空输出）';
      lastError = new Error(`无法识别远程设备的操作系统：${reason}${unameDiag ? `（uname：${unameDiag}）` : ''}`);
      // 空输出属于可重试瞬时现象
    } catch (err) {
      const parsed = parseSshError(err);
      if (parsed.category === 'aborted' || parsed.category === 'auth' || parsed.category === 'host-key') {
        throw new Error(parsed.message);
      }
      lastError = new Error(
        `无法识别远程设备的操作系统：${parsed.message}${unameDiag && unameDiag !== parsed.message ? `（uname：${unameDiag}）` : ''}`,
      );
      if (!parsed.transient) {
        throw lastError;
      }
    }

    if (attempt < delays.length) {
      await sleep(delays[attempt], undefined, { signal: opts.signal });
    }
  }

  throw lastError ?? new Error('无法识别远程设备的操作系统：远程设备未返回可识别的结果');
}

/** 探测远程环境（平台、Node >= 20、npm、主目录、安装目录与剩余磁盘空间） */
export async function probeRemoteEnv(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  opts: { remoteHostDir?: string; platform?: RemotePlatform; signal?: AbortSignal } = {},
): Promise<RemoteEnvInfo> {
  const platform = opts.platform ?? (await detectRemotePlatform(host, { signal: opts.signal }));
  const customHostDir = opts.remoteHostDir ?? process.env.TRIUMVIR_HOST_DIR;

  if (platform === 'win32') {
    const ps = [
      '$nodeCmd = (Get-Command node -ErrorAction SilentlyContinue).Source',
      '$nodeVer = if ($nodeCmd) { ([string]((& $nodeCmd -v 2>$null) -join "")).Trim() } else { "" }',
      '$npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source',
      'if (-not $npmCmd) { $npmCmd = (Get-Command npm -ErrorAction SilentlyContinue).Source }',
      '$npmVer = if ($npmCmd) { ([string]((& $npmCmd -v 2>$null) -join "")).Trim() } else { "" }',
      '$homeDir = $HOME',
      `$hostDir = ${customHostDir ? quotePowerShellArg(customHostDir) : 'Join-Path $HOME ".triumvir-host"'}`,
      '$driveLetter = if ($hostDir -match "^([A-Za-z]):") { $Matches[1] } else { "C" }',
      '$drive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue',
      '$freeBytes = if ($drive) { [int64]$drive.Free } else { -1 }',
      '@{ nodeBin=$nodeCmd; nodeVersion=$nodeVer; npmVersion=$npmVer; homeDir=$homeDir; hostDir=$hostDir; freeBytes=$freeBytes } | ConvertTo-Json -Compress',
    ].join('\n');
    let stdout: string;
    try {
      ({ stdout } = await sshExec(
        host,
        `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(ps)}`,
        20_000,
        opts.signal,
      ));
    } catch (err) {
      throw new Error(`探测远程 Windows 环境失败：${parseSshError(err).message}`);
    }
    const trimmed = stdout.trim();
    if (!trimmed) {
      throw new Error('探测远程 Windows 环境失败：远程设备返回空输出');
    }
    const parsed = JSON.parse(trimmed) as {
      nodeBin?: string;
      nodeVersion?: string;
      npmVersion?: string;
      homeDir?: string;
      hostDir?: string;
      freeBytes?: number;
    };
    const nodeVersion = parsed.nodeVersion || '';
    const nodeMajor = Number(/^v?(\d+)/.exec(nodeVersion)?.[1] ?? 0);
    return {
      platform,
      nodeBin: parsed.nodeBin || 'node',
      nodeVersion,
      nodeMajor,
      npmAvailable: !!parsed.npmVersion,
      npmVersion: parsed.npmVersion || undefined,
      homeDir: parsed.homeDir || 'C:\\Users',
      hostDir: parsed.hostDir || win32.join(parsed.homeDir || 'C:\\Users', '.triumvir-host'),
      freeBytes: typeof parsed.freeBytes === 'number' && parsed.freeBytes >= 0 ? parsed.freeBytes : undefined,
    };
  }

  // POSIX（Linux / macOS）
  const hostDirExpr = customHostDir ? quotePosixArg(customHostDir) : '"$HOME/.triumvir-host"';
  const sh = [
    'export PATH="$HOME/.nvm/versions/node/$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'NODE_BIN="$(command -v node || true)"',
    'NODE_VER=""',
    'if [ -n "$NODE_BIN" ]; then NODE_VER="$("$NODE_BIN" -v 2>/dev/null || true)"; fi',
    'NPM_VER="$(npm -v 2>/dev/null || true)"',
    `HOST_DIR=${hostDirExpr}`,
    'FREE_KB="$(df -k "${HOST_DIR%/*}" 2>/dev/null | tail -n 1 | awk \'{print $4}\' || true)"',
    'printf "NODE_BIN=%s\\nNODE_VER=%s\\nNPM_VER=%s\\nHOME_DIR=%s\\nHOST_DIR=%s\\nFREE_KB=%s\\n" "$NODE_BIN" "$NODE_VER" "$NPM_VER" "$HOME" "$HOST_DIR" "$FREE_KB"',
  ].join('\n');
  let stdout: string;
  try {
    ({ stdout } = await sshExec(host, `sh -lc ${quotePosixArg(sh)}`, 20_000, opts.signal));
  } catch (err) {
    throw new Error(`探测远程环境失败：${parseSshError(err).message}`);
  }
  const kv = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) kv.set(line.slice(0, idx), line.slice(idx + 1).trim());
  }
  const nodeVersion = kv.get('NODE_VER') || '';
  const nodeMajor = Number(/^v?(\d+)/.exec(nodeVersion)?.[1] ?? 0);
  const freeKb = Number(kv.get('FREE_KB') || '');
  const homeDir = kv.get('HOME_DIR') || '/';
  return {
    platform,
    nodeBin: kv.get('NODE_BIN') || 'node',
    nodeVersion,
    nodeMajor,
    npmAvailable: !!kv.get('NPM_VER'),
    npmVersion: kv.get('NPM_VER') || undefined,
    homeDir,
    hostDir: kv.get('HOST_DIR') || posix.join(homeDir, '.triumvir-host'),
    freeBytes: Number.isFinite(freeKb) && freeKb > 0 ? freeKb * 1024 : undefined,
  };
}

/**
 * 原子部署 triumvir-host 到远程 <hostDir>/<version>/（review-w3 #12）：
 * - 每版本进程内串行互斥
 * - 先上传与 npm install 到临时暂存目录 <hostDir>/.staging-<version>-<rand>
 * - 验证 host.cjs 与锁定版本依赖就绪后写入 .ready 并原子改名至 <hostDir>/<version>
 * - 任何阶段失败自动回滚清理暂存目录，不遗留半成品目录
 * - 清理旧版本时保留最近 2 个且保护当前活跃 daemon 正在使用的版本
 */
export async function deployHost(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  envInfo: RemoteEnvInfo,
  opts: DeployOptions = {},
): Promise<DeployResult> {
  if (!envInfo.nodeMajor || envInfo.nodeMajor < 20) {
    throw new Error(
      `远程设备需要 Node.js ≥ 20（当前：${envInfo.nodeVersion || '未安装'}）。请在远程设备上安装 Node.js 20 或更高版本后重试。`,
    );
  }

  const bundlePath = resolveHostBundlePath(opts.hostBundlePath);
  const pkgSpec = readLocalHostPackageSpec(opts.packageJsonPath);
  const version = computeHostVersion(bundlePath, pkgSpec);
  const deployKey = `${host.target}:${host.port ?? 22}:${envInfo.hostDir}:${version}`;

  const existingTask = inflightDeploys.get(deployKey);
  if (existingTask) return existingTask;

  const task = doDeployHost(host, envInfo, bundlePath, pkgSpec, version, opts).finally(() => {
    if (inflightDeploys.get(deployKey) === task) {
      inflightDeploys.delete(deployKey);
    }
  });
  inflightDeploys.set(deployKey, task);
  return task;
}

async function doDeployHost(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  envInfo: RemoteEnvInfo,
  bundlePath: string,
  pkgSpec: ReturnType<typeof readLocalHostPackageSpec>,
  version: string,
  opts: DeployOptions,
): Promise<DeployResult> {
  opts.signal?.throwIfAborted();
  const pApi = envInfo.platform === 'win32' ? win32 : posix;
  const verDir = pApi.join(envInfo.hostDir, version);
  const hostScriptPath = pApi.join(verDir, 'host.cjs');
  const readyStamp = pApi.join(verDir, '.ready');

  opts.onProgress?.(`正在检查远程组件版本 ${version}`);

  // 检查已部署版本完整性（.ready + host.cjs + 若未跳过安装则核验两个 SDK 目录）
  let alreadyReady = false;
  if (envInfo.platform === 'win32') {
    const depCheck = opts.skipNpmInstall
      ? '$true'
      : `(Test-Path ${quotePowerShellArg(win32.join(verDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'))}) -and (Test-Path ${quotePowerShellArg(win32.join(verDir, 'node_modules', '@openai', 'codex-sdk'))})`;
    const checkPs = `if ((Test-Path ${quotePowerShellArg(readyStamp)}) -and (Test-Path ${quotePowerShellArg(hostScriptPath)}) -and (${depCheck})) { 'READY' }`;
    const { stdout } = await sshExec(
      host,
      `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(checkPs)}`,
      15_000,
      opts.signal,
    ).catch(() => ({ stdout: '' }));
    alreadyReady = stdout.trim() === 'READY';
  } else {
    const depCheck = opts.skipNpmInstall
      ? 'true'
      : `[ -d ${quotePosixArg(posix.join(verDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'))} ] && [ -d ${quotePosixArg(posix.join(verDir, 'node_modules', '@openai', 'codex-sdk'))} ]`;
    const { stdout } = await sshExec(
      host,
      `[ -f ${quotePosixArg(readyStamp)} ] && [ -f ${quotePosixArg(hostScriptPath)} ] && ${depCheck} && echo READY || true`,
      15_000,
      opts.signal,
    ).catch(() => ({ stdout: '' }));
    alreadyReady = stdout.trim() === 'READY';
  }

  if (alreadyReady) {
    return {
      platform: envInfo.platform,
      nodeBin: envInfo.nodeBin,
      hostDir: envInfo.hostDir,
      version,
      hostScriptPath,
      installedNow: false,
    };
  }

  if (!opts.skipNpmInstall && !envInfo.npmAvailable) {
    throw new Error('远程设备缺少 npm。请确认 npm 可用后重试。');
  }

  // 原子部署：先写入唯一暂存目录 .staging-<version>-<rand>，安装成功并校验后再原子改名到 <verDir>
  const stagingDir = pApi.join(envInfo.hostDir, `.staging-${version}-${randomBytes(4).toString('hex')}`);
  const stagingScript = pApi.join(stagingDir, 'host.cjs');
  const stagingPkg = pApi.join(stagingDir, 'package.json');
  const stagingReady = pApi.join(stagingDir, '.ready');

  const cleanupStaging = async (): Promise<void> => {
    if (envInfo.platform === 'win32') {
      const rmPs = `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${quotePowerShellArg(stagingDir)}`;
      await sshExec(
        host,
        `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(rmPs)}`,
        15_000,
      ).catch(() => undefined);
    } else {
      await sshExec(host, `rm -rf ${quotePosixArg(stagingDir)}`, 15_000).catch(() => undefined);
    }
  };

  try {
    opts.onProgress?.('正在上传远程组件');
    if (envInfo.platform === 'win32') {
      const mkPs = `New-Item -ItemType Directory -Force -Path ${quotePowerShellArg(stagingDir)} | Out-Null`;
      await sshExec(
        host,
        `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(mkPs)}`,
        15_000,
        opts.signal,
      );
    } else {
      await sshExec(
        host,
        `mkdir -p ${quotePosixArg(envInfo.hostDir)} && chmod 700 ${quotePosixArg(envInfo.hostDir)} && mkdir -p ${quotePosixArg(stagingDir)}`,
        15_000,
        opts.signal,
      );
    }

    const tmpDir = mkdtempSync(join(tmpdir(), 'triumvir-deploy-'));
    const localPkg = join(tmpDir, 'package.json');
    try {
      const remotePkg = {
        name: 'triumvir-host-runtime',
        version: pkgSpec.appVersion,
        private: true,
        dependencies: {
          '@anthropic-ai/claude-agent-sdk': pkgSpec.claudeSdkVersion,
          '@openai/codex-sdk': pkgSpec.codexSdkVersion,
        },
      };
      writeFileSync(localPkg, JSON.stringify(remotePkg, null, 2) + '\n', 'utf8');
      await scpUpload(host, bundlePath, stagingScript, envInfo.platform, 60_000, opts.signal);
      await scpUpload(host, localPkg, stagingPkg, envInfo.platform, 30_000, opts.signal);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    opts.onProgress?.(opts.skipNpmInstall ? '正在完成远程组件配置' : '正在远程安装 Agent 依赖，首次安装可能较慢');
    if (envInfo.platform === 'win32') {
      const cacheDir = win32.join(envInfo.hostDir, 'cache');
      const npmCache = win32.join(cacheDir, 'npm');
      const tmpCache = win32.join(cacheDir, 'tmp');
      const daemonsDir = win32.join(envInfo.hostDir, 'daemons');
      const bodyLines = [
        `New-Item -ItemType Directory -Force -Path ${quotePowerShellArg(npmCache)}, ${quotePowerShellArg(tmpCache)} | Out-Null`,
        `$env:npm_config_cache = ${quotePowerShellArg(npmCache)}`,
        `$env:TEMP = ${quotePowerShellArg(tmpCache)}`,
        `$env:TMP = ${quotePowerShellArg(tmpCache)}`,
      ];
      if (!opts.skipNpmInstall) {
        bodyLines.push(
          "$ErrorActionPreference = 'Continue'",
          `npm install --omit=dev --no-audit --no-fund --prefix ${quotePowerShellArg(stagingDir)} 2>&1 | Out-Host`,
          'if ($LASTEXITCODE -ne 0) { throw "远程 npm install 失败（退出码 $LASTEXITCODE）" }',
          "$ErrorActionPreference = 'Stop'",
        );
      }
      bodyLines.push(
        `Set-Content -Path ${quotePowerShellArg(stagingReady)} -Value ${quotePowerShellArg(version)} -Encoding UTF8`,
        // 若目标版本目录尚不存在，原子重命名暂存目录提升为正式目录；若并发已被部署则丢弃暂存
        `if (Test-Path ${quotePowerShellArg(readyStamp)}) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${quotePowerShellArg(stagingDir)} } else { if (Test-Path ${quotePowerShellArg(verDir)}) { Remove-Item -Recurse -Force ${quotePowerShellArg(verDir)} }; Move-Item -Path ${quotePowerShellArg(stagingDir)} -Destination ${quotePowerShellArg(verDir)} }`,
        // 收集活跃 daemon 正在使用的版本，清理旧版本时予以保护（保留最近 2 个 + 所有活跃版本）
        `$activeVers = @()`,
        `if (Test-Path ${quotePowerShellArg(daemonsDir)}) { Get-ChildItem -Path ${quotePowerShellArg(daemonsDir)} -Filter '*.json' | ForEach-Object { try { $m = Get-Content $_.FullName -Raw | ConvertFrom-Json; if ($m.pid -and (Get-Process -Id $m.pid -ErrorAction SilentlyContinue)) { $activeVers += $m.version } } catch {} } }`,
        `$dirs = Get-ChildItem -Path ${quotePowerShellArg(envInfo.hostDir)} -Directory | Where-Object { $_.Name -notin @('cache','tokens','daemons','locks') -and (-not $_.Name.StartsWith('.staging-')) -and (Test-Path (Join-Path $_.FullName 'host.cjs')) } | Sort-Object LastWriteTime -Descending`,
        `if ($dirs.Count -gt 2) { $dirs | Select-Object -Skip 2 | Where-Object { $activeVers -notcontains $_.Name } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }`,
      );
      await runRemotePowerShellFile(host, envInfo.hostDir, bodyLines.join('\n'), 600_000, opts.signal);
    } else {
      const cacheDir = posix.join(envInfo.hostDir, 'cache', 'npm');
      const daemonsDir = posix.join(envInfo.hostDir, 'daemons');
      const shParts = [
        'set -e',
        'export PATH="$HOME/.nvm/versions/node/$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
        `mkdir -p ${quotePosixArg(cacheDir)}`,
        `export npm_config_cache=${quotePosixArg(cacheDir)}`,
      ];
      if (!opts.skipNpmInstall) {
        shParts.push(`npm install --omit=dev --no-audit --no-fund --prefix ${quotePosixArg(stagingDir)}`);
      }
      shParts.push(
        `printf '%s\\n' ${quotePosixArg(version)} > ${quotePosixArg(stagingReady)}`,
        `if [ -f ${quotePosixArg(readyStamp)} ]; then rm -rf ${quotePosixArg(stagingDir)}; else rm -rf ${quotePosixArg(verDir)} && mv ${quotePosixArg(stagingDir)} ${quotePosixArg(verDir)}; fi`,
        // 清理旧版本（保留最近 2 个，且不删除 daemons/*.json 中仍在运行的活跃版本）
        `ACTIVE=""`,
        `if [ -d ${quotePosixArg(daemonsDir)} ]; then for jf in ${quotePosixArg(daemonsDir)}/*.json; do [ -f "$jf" ] || continue; PID="$(sed -n 's/.*"pid":[[:space:]]*\\([0-9]*\\).*/\\1/p' "$jf" | head -n 1)"; VER="$(sed -n 's/.*"version":[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$jf" | head -n 1)"; if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then ACTIVE="$ACTIVE $VER "; fi; done; fi`,
        `ls -1dt ${quotePosixArg(envInfo.hostDir)}/*/host.cjs 2>/dev/null | grep -v '/\\.staging-' | tail -n +3 | while IFS= read -r f; do D="$(dirname "$f")"; B="$(basename "$D")"; case "$ACTIVE" in *" $B "*) ;; *) rm -rf "$D" ;; esac; done || true`,
      );
      await sshExec(host, `sh -lc ${quotePosixArg(shParts.join('\n'))}`, 600_000, opts.signal);
    }

    return {
      platform: envInfo.platform,
      nodeBin: envInfo.nodeBin,
      hostDir: envInfo.hostDir,
      version,
      hostScriptPath,
      installedNow: true,
    };
  } catch (err) {
    // 失败时回滚清理暂存目录，不遗留半成品版本目录（review-w3 #12）
    await cleanupStaging();
    throw new Error(`部署远程组件失败：${parseSshError(err).message}`);
  }
}

/** 格式化磁盘剩余空间 */
function formatGb(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/**
 * 连接向导逐项检测（contract-w3 #4 / review-w3 #11 #14）：
 * - 独立检测 SSH 连通性（ssh）与操作系统识别（platform）
 * - 前置步骤失败时仅返回已执行项，不返回未执行的 claude/codex 失败项（避免误触发登录引导）
 */
export async function runRemoteChecks(
  host: RemoteHost,
  opts: DeployOptions & {
    getHealth?: () => Promise<Array<{ id: string; installed: boolean; loggedIn: boolean; detail?: string }> | null>;
  } = {},
): Promise<RemoteCheck[]> {
  const checks: RemoteCheck[] = [];

  // 1. 独立检测 SSH 连通性
  try {
    await sshExec(host, 'echo TRIUMVIR_SSH_OK', 15_000, opts.signal);
    checks.push({ id: 'ssh', ok: true, detail: `已通过 SSH 连接（${host.target}）` });
  } catch (err) {
    const parsed = parseSshError(err);
    checks.push({ id: 'ssh', ok: false, detail: `SSH 连接失败：${parsed.message}` });
    return checks;
  }

  // 2. 独立检测远程操作系统（带有限重试）
  let platform: RemotePlatform;
  try {
    platform = await detectRemotePlatform(host, { signal: opts.signal });
    checks.push({ id: 'platform', ok: true, detail: `检测到操作系统：${platform}` });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({ id: 'platform', ok: false, detail: msg });
    return checks;
  }

  // 3. node + 4. npm + 5. disk
  let envInfo: RemoteEnvInfo;
  try {
    envInfo = await probeRemoteEnv(host, { remoteHostDir: opts.remoteHostDir, platform, signal: opts.signal });
    const nodeOk = envInfo.nodeMajor >= 20;
    checks.push({
      id: 'node',
      ok: nodeOk,
      detail: nodeOk
        ? `Node ${envInfo.nodeVersion}（${envInfo.nodeBin}）`
        : `需要 Node.js 20 或更高版本（当前：${envInfo.nodeVersion || '未安装'}）`,
    });
    checks.push({
      id: 'npm',
      ok: envInfo.npmAvailable,
      detail: envInfo.npmAvailable ? `npm ${envInfo.npmVersion}` : '远程设备缺少 npm',
    });
    const minBytes = 500 * 1024 * 1024; // 500 MB
    const diskOk = envInfo.freeBytes === undefined || envInfo.freeBytes >= minBytes;
    checks.push({
      id: 'disk',
      ok: diskOk,
      detail:
        envInfo.freeBytes !== undefined
          ? `${envInfo.hostDir} 所在磁盘可用 ${formatGb(envInfo.freeBytes)}${diskOk ? '' : '（空间不足，建议预留至少 500 MB）'}`
          : `安装目录：${envInfo.hostDir}`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({ id: 'node', ok: false, detail: `无法检查远程运行环境：${msg}` });
    return checks;
  }

  // 6. deploy
  let deployed = false;
  try {
    const bundlePath = resolveHostBundlePath(opts.hostBundlePath);
    const pkgSpec = readLocalHostPackageSpec(opts.packageJsonPath);
    const expectedVersion = computeHostVersion(bundlePath, pkgSpec);
    const pApi = platform === 'win32' ? win32 : posix;
    const readyStamp = pApi.join(envInfo.hostDir, expectedVersion, '.ready');
    if (platform === 'win32') {
      const { stdout } = await sshExec(
        host,
        `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
          `if (Test-Path ${quotePowerShellArg(readyStamp)}) { 'READY' }`,
        )}`,
        15_000,
        opts.signal,
      ).catch(() => ({ stdout: '' }));
      deployed = stdout.trim() === 'READY';
    } else {
      const { stdout } = await sshExec(
        host,
        `[ -f ${quotePosixArg(readyStamp)} ] && echo READY || true`,
        15_000,
        opts.signal,
      ).catch(() => ({ stdout: '' }));
      deployed = stdout.trim() === 'READY';
    }
    checks.push({
      id: 'deploy',
      ok: deployed,
      detail: deployed ? `triumvir-host ${expectedVersion} 已就绪` : `连接时将安装远程组件 ${expectedVersion}`,
    });
  } catch (err) {
    checks.push({ id: 'deploy', ok: false, detail: err instanceof Error ? err.message : String(err) });
  }

  // 7. claude + 8. codex（仅在真正完成探测时产出，避免未安装/未执行被误报为未登录，review-w3 #14）
  const health = await opts.getHealth?.().catch(() => null);
  if (health) {
    const claude = health.find((h) => h.id === 'claude');
    const codex = health.find((h) => h.id === 'codex');
    if (claude) {
      checks.push({
        id: 'claude',
        ok: claude.installed && claude.loggedIn,
        detail: claude.detail ?? (claude.installed ? (claude.loggedIn ? '已登录' : '未登录') : '未安装'),
      });
    }
    if (codex) {
      checks.push({
        id: 'codex',
        ok: codex.installed && codex.loggedIn,
        detail: codex.detail ?? (codex.installed ? (codex.loggedIn ? '已登录' : '未登录') : '未安装'),
      });
    }
  } else {
    try {
      if (platform === 'win32') {
        const ps =
          '$c = (Test-Path (Join-Path $HOME ".claude")) -or [bool]$env:ANTHROPIC_API_KEY; $x = (Test-Path (Join-Path $HOME ".codex\\auth.json")) -or [bool]$env:OPENAI_API_KEY; "$c,$x"';
        const { stdout } = await sshExec(
          host,
          `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(ps)}`,
          15_000,
          opts.signal,
        );
        const [cOk, xOk] = stdout
          .trim()
          .split(',')
          .map((s) => /^true$/i.test(s.trim()));
        checks.push({
          id: 'claude',
          ok: !!cOk,
          detail: cOk ? '检测到远程 Claude 配置' : '未检测到 Claude 登录。请在 SSH 终端运行 claude auth login。',
        });
        checks.push({
          id: 'codex',
          ok: !!xOk,
          detail: xOk ? '检测到远程 Codex 登录' : '未检测到 Codex 登录。请在 SSH 终端运行 codex login。',
        });
      } else {
        const sh =
          'C=0; [ -d "$HOME/.claude" ] || [ -n "$ANTHROPIC_API_KEY" ] && C=1; X=0; [ -f "$HOME/.codex/auth.json" ] || [ -n "$OPENAI_API_KEY" ] && X=1; printf "%s,%s\\n" "$C" "$X"';
        const { stdout } = await sshExec(host, `sh -lc ${quotePosixArg(sh)}`, 15_000, opts.signal);
        const [cOk, xOk] = stdout
          .trim()
          .split(',')
          .map((s) => s.trim() === '1');
        checks.push({
          id: 'claude',
          ok: !!cOk,
          detail: cOk ? '检测到远程 Claude 配置' : '未检测到 Claude 登录。请在 SSH 终端运行 claude auth login。',
        });
        checks.push({
          id: 'codex',
          ok: !!xOk,
          detail: xOk ? '检测到远程 Codex 登录' : '未检测到 Codex 登录。请在 SSH 终端运行 codex login。',
        });
      }
    } catch {
      // 探测异常时不误报为未登录（review-w3 #14）
    }
  }

  return checks;
}

const UNSAFE_POSIX_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
  '/users',
  '/system',
  '/applications',
  '/library',
  '/volumes',
]);

const UNSAFE_WIN_TOP_SEGMENTS = new Set([
  'windows',
  'users',
  'program files',
  'program files (x86)',
  'programdata',
  'perflogs',
  'system volume information',
  '$recycle.bin',
]);

const UNSAFE_PATH_CHARS_RE = /[\x00-\x1f\x7f*?`$|;&<>]/;
const TRAVERSAL_SEG_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const WIN_ENV_REF_RE = /%[^%]+%/;

export interface UninstallDirValidationInput {
  targetDir: string;
  platform: RemotePlatform;
  homeDir?: string;
  customHostDir?: string;
}

function normalizeCandidateDir(raw: string, platform: RemotePlatform, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`拒绝卸载：${label}无效`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || UNSAFE_PATH_CHARS_RE.test(raw) || TRAVERSAL_SEG_RE.test(raw)) {
    throw new Error(`拒绝卸载：${label}包含非法字符或相对跳转`);
  }
  if (raw.startsWith('~') || WIN_ENV_REF_RE.test(raw)) {
    throw new Error(`拒绝卸载：${label}必须是已展开的绝对路径`);
  }

  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(raw)) {
      throw new Error(`拒绝卸载：Windows ${label}必须是带盘符的绝对路径`);
    }
    const replaced = raw.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
    const norm = replaced.length > 3 ? replaced.replace(/\\+$/, '') : replaced;
    if (/^[A-Za-z]:\\?$/i.test(norm)) {
      throw new Error(`拒绝卸载：不能指向磁盘根目录（${norm}）`);
    }
    return norm;
  }

  if (!raw.startsWith('/')) {
    throw new Error(`拒绝卸载：${label}必须是绝对路径`);
  }
  const collapsed = raw.replace(/\/{2,}/g, '/');
  const norm = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
  if (norm === '/') {
    throw new Error('拒绝卸载：不能指向根目录 /');
  }
  return norm;
}

function normalizeHomeDirForCheck(raw: string | undefined, platform: RemotePlatform): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (platform === 'win32') {
    const replaced = trimmed.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
    return replaced.length > 3 ? replaced.replace(/\\+$/, '') : replaced;
  }
  const collapsed = trimmed.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/**
 * 严格校验远程卸载目标目录（安全护栏）：
 * - 必须是已展开的绝对路径，禁止空值、控制字符、通配符、`~`、`%VAR%`、`..` 跳转
 * - 禁止指向根目录、磁盘根目录、系统顶层目录、用户主目录（homeDir）或其上级目录
 * - 目录名必须以 `.triumvir-host` 结尾，或精确等于已校验通过的自定义安装目录（TRIUMVIR_HOST_DIR）
 */
export function validateUninstallTargetDir(input: UninstallDirValidationInput): string {
  const { platform } = input;
  const normTarget = normalizeCandidateDir(input.targetDir, platform, '卸载目标路径');
  const normHome = normalizeHomeDirForCheck(input.homeDir, platform);

  const assertNotRootSystemOrHome = (normPath: string): void => {
    if (platform === 'win32') {
      const segs = normPath.slice(3).split('\\').filter(Boolean);
      if (segs.length === 0) {
        throw new Error(`拒绝卸载：不能指向磁盘根目录（${normPath}）`);
      }
      if (segs.length === 1 && UNSAFE_WIN_TOP_SEGMENTS.has(segs[0].toLowerCase())) {
        throw new Error(`拒绝卸载：不能指向系统目录（${normPath}）`);
      }
      if (normHome) {
        const tLow = normPath.toLowerCase();
        const hLow = normHome.toLowerCase();
        if (tLow === hLow || hLow.startsWith(`${tLow}\\`)) {
          throw new Error(`拒绝卸载：不能指向主目录或其上级目录（${normPath}）`);
        }
      }
      return;
    }

    const segs = normPath.split('/').filter(Boolean);
    if (segs.length < 2 || UNSAFE_POSIX_DIRS.has(normPath.toLowerCase())) {
      throw new Error(`拒绝卸载：不能指向根目录或系统顶层目录（${normPath}）`);
    }
    if (normHome) {
      const caseInsensitive = platform === 'darwin';
      const tCmp = caseInsensitive ? normPath.toLowerCase() : normPath;
      const hCmp = caseInsensitive ? normHome.toLowerCase() : normHome;
      if (tCmp === hCmp || hCmp.startsWith(`${tCmp}/`)) {
        throw new Error(`拒绝卸载：不能指向主目录或其上级目录（${normPath}）`);
      }
    }
  };

  assertNotRootSystemOrHome(normTarget);

  const base = platform === 'win32' ? win32.basename(normTarget) : posix.basename(normTarget);
  const endsWithDefault =
    platform === 'win32' ? base.toLowerCase().endsWith('.triumvir-host') : base.endsWith('.triumvir-host');

  const customRaw = input.customHostDir?.trim();
  if (customRaw) {
    const normCustom = normalizeCandidateDir(customRaw, platform, '自定义安装目录');
    assertNotRootSystemOrHome(normCustom);
    const matchesCustom =
      platform === 'win32' ? normTarget.toLowerCase() === normCustom.toLowerCase() : normTarget === normCustom;
    if (!matchesCustom && !endsWithDefault) {
      throw new Error(`拒绝卸载：目标路径「${normTarget}」与远程组件安装目录不匹配`);
    }
    return normTarget;
  }

  if (!endsWithDefault) {
    throw new Error(`拒绝卸载：目标路径「${normTarget}」不是有效的远程组件安装目录（须以 .triumvir-host 结尾）`);
  }
  return normTarget;
}

/** 通过 stdin 向远程 SSH 命令传入脚本文本（避免 Windows 8191 字符命令行限制与外层 shell 引号转义问题） */
export async function sshExecWithStdin(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  command: string,
  stdinText: string,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<SshExecResult> {
  signal?.throwIfAborted();
  const sshBin = resolveOpenSshBin('ssh');
  const args = buildSshExecArgs({
    target: host.target,
    source: host.source,
    port: host.port,
    command,
    disablePseudoTty: true,
  });

  return new Promise<SshExecResult>((resolvePromise, rejectPromise) => {
    const child = spawn(sshBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let killedByTimeout = false;

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise({ stdout, stderr });
    };

    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // 忽略
      }
      const abortErr = Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'ABORT_ERR', stdout, stderr });
      finish(abortErr);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killedByTimeout = true;
      try {
        child.kill();
      } catch {
        // 忽略
      }
      const timeoutErr = Object.assign(new Error('SSH 请求超时'), { killed: true, stdout, stderr });
      finish(timeoutErr);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (settled) return;
      if (code === 0) {
        finish();
      } else {
        const err = Object.assign(new Error(stderr.trim() || `SSH exited with code ${code}`), {
          code: code ?? undefined,
          killed: killedByTimeout,
          stdout,
          stderr,
        });
        finish(err);
      }
    });

    child.stdin.on('error', () => {
      // 忽略 EPIPE（对端提前关闭时由 close 事件带出退出码与 stderr）
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

/** 固定短命令：在 Windows 远程通过 stdin 读取 UTF-8 PowerShell 脚本执行（兼容 PowerShell 5.1 与 cmd.exe 默认 shell，无 8191 字符上限） */
export const WINDOWS_PS_STDIN_COMMAND = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
  '[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; & ([ScriptBlock]::Create([Console]::In.ReadToEnd()))',
)}`;

export interface StdinExecFn {
  (
    host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
    command: string,
    stdinText: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<SshExecResult>;
}

/** 构造 POSIX（Linux / macOS）远程卸载脚本：
 * - P0-2：目标本身是符号链接时仅删除链接不进入；否则解析物理路径并重做全部安全校验，遍历不跟随子链接
 * - P0-1：必须存在安装标识（current.json / daemons/ / <ver>/host.cjs），仅按白名单删除已知条目，空目录才 rmdir，存在未知条目则保留并报错提示
 * - P1：仅当进程命令行包含完整的 <physTarget>/<ver>/host.cjs 路径时才允许强杀；停止后仍有存活进程则拒绝删除并报错
 */
export function buildPosixUninstallScript(opts: {
  hostDir: string;
  homeDir?: string;
  customHostDir?: string;
  nodeBin?: string;
  platform?: 'linux' | 'darwin';
}): string {
  const platform = opts.platform ?? 'linux';
  const safeTarget = validateUninstallTargetDir({
    targetDir: opts.hostDir,
    platform,
    homeDir: opts.homeDir,
    customHostDir: opts.customHostDir,
  });
  const safeCustom = opts.customHostDir?.trim()
    ? validateUninstallTargetDir({
        targetDir: opts.customHostDir.trim(),
        platform,
        homeDir: opts.homeDir,
        customHostDir: opts.customHostDir.trim(),
      })
    : '';

  return [
    'set -e',
    'export PATH="$HOME/.nvm/versions/node/$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    `RAW_TARGET=${quotePosixArg(safeTarget)}`,
    `CUSTOM_DIR=${quotePosixArg(safeCustom)}`,
    'if [ ! -e "$RAW_TARGET" ] && [ ! -L "$RAW_TARGET" ]; then exit 0; fi',
    // P0-2: 目标本身是符号链接时，只删除链接本身，绝不进入目标目录
    'if [ -L "$RAW_TARGET" ]; then rm -f -- "$RAW_TARGET"; exit 0; fi',
    'if [ ! -d "$RAW_TARGET" ]; then echo "该目录不像 Triumvir 远程组件安装目录，已停止卸载" >&2; exit 3; fi',
    // P0-2: 解析物理路径（消解任意祖先符号链接）并对物理路径重新执行全部校验
    'PHYS_TARGET="$(cd -P -- "$RAW_TARGET" 2>/dev/null && pwd -P)"',
    'PHYS_HOME=""',
    'if [ -n "$HOME" ] && [ -d "$HOME" ]; then PHYS_HOME="$(cd -P -- "$HOME" 2>/dev/null && pwd -P)"; fi',
    'PHYS_CUSTOM=""',
    'if [ -n "$CUSTOM_DIR" ] && [ -d "$CUSTOM_DIR" ] && [ ! -L "$CUSTOM_DIR" ]; then PHYS_CUSTOM="$(cd -P -- "$CUSTOM_DIR" 2>/dev/null && pwd -P)"; fi',
    'HOME_CLEAN="${HOME%/}"',
    'PHYS_HOME_CLEAN="${PHYS_HOME%/}"',
    'if [ -z "$PHYS_TARGET" ] || [ "$PHYS_TARGET" = "/" ]; then echo "拒绝卸载：物理路径不安全" >&2; exit 2; fi',
    'case "$PHYS_TARGET" in /*) ;; *) echo "拒绝卸载：物理路径必须是绝对路径" >&2; exit 2 ;; esac',
    'case "$PHYS_TARGET" in */../*|*/..|../*|..) echo "拒绝卸载：物理路径包含相对跳转" >&2; exit 2 ;; esac',
    'case "$PHYS_TARGET" in',
    '  /|/bin|/boot|/dev|/etc|/home|/lib|/lib64|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/var|/Users|/System|/Applications|/Library|/Volumes)',
    '    echo "拒绝卸载：物理路径指向系统顶层目录（${PHYS_TARGET}）" >&2; exit 2 ;;',
    'esac',
    'TRIM_SLASH="${PHYS_TARGET#/}"',
    'case "$TRIM_SLASH" in */*) ;; *) echo "拒绝卸载：物理路径层级过浅（${PHYS_TARGET}）" >&2; exit 2 ;; esac',
    'for H in "$HOME_CLEAN" "$PHYS_HOME_CLEAN"; do',
    '  [ -n "$H" ] || continue',
    '  if [ "$PHYS_TARGET" = "$H" ]; then echo "拒绝卸载：不能指向主目录（${PHYS_TARGET}）" >&2; exit 2; fi',
    '  case "$H/" in "$PHYS_TARGET/"*) echo "拒绝卸载：不能指向主目录的上级目录（${PHYS_TARGET}）" >&2; exit 2 ;; esac',
    'done',
    'BASE="$(basename "$PHYS_TARGET")"',
    'if [ -n "$CUSTOM_DIR" ]; then',
    '  if [ "$PHYS_TARGET" != "$CUSTOM_DIR" ] && [ "$PHYS_TARGET" != "$PHYS_CUSTOM" ]; then',
    '    case "$BASE" in *.triumvir-host) ;; *) echo "拒绝卸载：物理路径与远程组件安装目录不匹配（${PHYS_TARGET}）" >&2; exit 2 ;; esac',
    '  fi',
    'else',
    '  case "$BASE" in *.triumvir-host) ;; *) echo "拒绝卸载：物理路径不是有效的安装目录（${PHYS_TARGET}）" >&2; exit 2 ;; esac',
    'fi',
    // P0-1: 必须证明物理目录属于 Triumvir（current.json、daemons/ 或 <ver>/host.cjs，且均不得为符号链接）
    'HAS_MARKER=0',
    'if [ -f "$PHYS_TARGET/current.json" ] && [ ! -L "$PHYS_TARGET/current.json" ]; then HAS_MARKER=1; fi',
    'if [ -d "$PHYS_TARGET/daemons" ] && [ ! -L "$PHYS_TARGET/daemons" ]; then HAS_MARKER=1; fi',
    'if [ "$HAS_MARKER" -eq 0 ]; then',
    '  for entry in "$PHYS_TARGET"/*; do',
    '    [ -d "$entry" ] && [ ! -L "$entry" ] || continue',
    '    if [ -f "$entry/host.cjs" ] && [ ! -L "$entry/host.cjs" ]; then HAS_MARKER=1; break; fi',
    '  done',
    'fi',
    'if [ "$HAS_MARKER" -eq 0 ]; then echo "该目录不像 Triumvir 远程组件安装目录，已停止卸载" >&2; exit 3; fi',
    // P1: 严格停止进程，仅允许命令行包含完整 <PHYS_TARGET>/<ver>/host.cjs 路径时强杀；仍有存活进程则拒绝删除
    `NODE_BIN=${opts.nodeBin ? quotePosixArg(opts.nodeBin) : '""'}`,
    'if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then NODE_BIN="$(command -v node || true)"; fi',
    'is_valid_ver() {',
    '  case "$1" in ""|.|..|*/*|*\\*) return 1 ;; esac',
    '  printf "%s" "$1" | grep -Eq "^[A-Za-z0-9._-]+$"',
    '}',
    'pid_matches_script() {',
    '  _pid="$1"; _script="$2"',
    '  kill -0 "$_pid" 2>/dev/null || return 1',
    '  _stat="$(ps -p "$_pid" -o stat= 2>/dev/null | tr -d "[:space:]" || true)"',
    '  case "$_stat" in ""|Z*) return 1 ;; esac',
    '  _args="$(ps -p "$_pid" -o args= 2>/dev/null || true)"',
    '  [ -n "$_args" ] || return 1',
    '  printf "%s\\n" "$_args" | grep -Fq -- "$_script"',
    '}',
    'stop_meta() {',
    '  jf="$1"',
    '  [ -f "$jf" ] && [ ! -L "$jf" ] || return 0',
    '  PID="$(sed -n \'s/.*"pid":[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$jf" | head -n 1)"',
    '  VER="$(sed -n \'s/.*"version":[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$jf" | head -n 1)"',
    '  EP="$(sed -n \'s/.*"endpoint":[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$jf" | head -n 1)"',
    '  is_valid_ver "$VER" || return 0',
    '  VER_DIR="$PHYS_TARGET/$VER"',
    '  EXPECTED_SCRIPT="$VER_DIR/host.cjs"',
    '  [ -d "$VER_DIR" ] && [ ! -L "$VER_DIR" ] && [ -f "$EXPECTED_SCRIPT" ] && [ ! -L "$EXPECTED_SCRIPT" ] || return 0',
    '  SAFE_EP=""',
    '  case "$EP" in',
    '    "$PHYS_TARGET"/*) case "$EP" in */../*|*/..) ;; *) SAFE_EP="$EP" ;; esac ;;',
    '  esac',
    '  if [ -n "$NODE_BIN" ]; then',
    '    if [ -n "$SAFE_EP" ]; then "$NODE_BIN" "$EXPECTED_SCRIPT" stop --dir "$PHYS_TARGET" --version "$VER" --endpoint "$SAFE_EP" >/dev/null 2>&1 || true',
    '    else "$NODE_BIN" "$EXPECTED_SCRIPT" stop --dir "$PHYS_TARGET" --version "$VER" >/dev/null 2>&1 || true; fi',
    '  fi',
    '  if [ -n "$PID" ] && pid_matches_script "$PID" "$EXPECTED_SCRIPT"; then',
    '    sleep 0.25',
    '    if pid_matches_script "$PID" "$EXPECTED_SCRIPT"; then',
    '      kill -TERM "$PID" 2>/dev/null || true',
    '      sleep 0.5',
    '    fi',
    '    if pid_matches_script "$PID" "$EXPECTED_SCRIPT"; then',
    '      kill -KILL "$PID" 2>/dev/null || true',
    '      sleep 0.3',
    '    fi',
    '    if pid_matches_script "$PID" "$EXPECTED_SCRIPT"; then',
    '      echo "仍有运行中的远程组件进程（PID ${PID}）无法停止，已取消卸载" >&2',
    '      exit 4',
    '    fi',
    '  fi',
    '}',
    'if [ -d "$PHYS_TARGET/daemons" ] && [ ! -L "$PHYS_TARGET/daemons" ]; then',
    '  for jf in "$PHYS_TARGET/daemons"/*.json; do stop_meta "$jf"; done',
    'fi',
    'if [ -f "$PHYS_TARGET/current.json" ] && [ ! -L "$PHYS_TARGET/current.json" ]; then',
    '  stop_meta "$PHYS_TARGET/current.json"',
    'fi',
    // P0-1 + P0-2: 白名单逐项删除已知条目，绝不跟随任何子符号链接；出现未知顶层条目则保留并报错提示
    'safe_remove_entry() {',
    '  _p="$1"',
    '  if [ -L "$_p" ]; then rm -f -- "$_p"; return 0; fi',
    '  if [ -d "$_p" ]; then',
    '    find -P "$_p" -type l -exec rm -f -- {} + 2>/dev/null || true',
    '    rm -rf -- "$_p"',
    '  else',
    '    rm -f -- "$_p"',
    '  fi',
    '}',
    'UNKNOWN=""',
    'for entry in "$PHYS_TARGET"/* "$PHYS_TARGET"/.[!.]* "$PHYS_TARGET"/..?*; do',
    '  [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '  name="$(basename "$entry")"',
    '  known=0',
    '  case "$name" in',
    '    current.json|daemons|tokens|cache|locks|logs|*.sock|*.log|*.lock|*.pid|.triumvir-*.ps1|.staging-*) known=1 ;;',
    '  esac',
    '  if [ "$known" -eq 0 ] && [ -d "$entry" ] && [ ! -L "$entry" ] && is_valid_ver "$name" && [ -f "$entry/host.cjs" ] && [ ! -L "$entry/host.cjs" ]; then',
    '    known=1',
    '  fi',
    '  if [ "$known" -eq 1 ]; then',
    '    safe_remove_entry "$entry"',
    '  else',
    '    if [ -n "$UNKNOWN" ]; then UNKNOWN="$UNKNOWN, $name"; else UNKNOWN="$name"; fi',
    '  fi',
    'done',
    'if [ -n "$UNKNOWN" ]; then',
    '  echo "已清理 Triumvir 远程组件，但目录中存在未知内容（${UNKNOWN}），已保留目录未删除" >&2',
    '  exit 5',
    'fi',
    'rmdir -- "$PHYS_TARGET"',
  ].join('\n');
}

/** 构造 Windows PowerShell 5.1 远程卸载脚本（通过 stdin 传入执行，路径走 UTF-8 Base64 JSON，零字面量拼接、零 cmd 调用）：
 * - P0-2：目标本身为 ReparsePoint 时用 .NET API 仅删链接；否则通过 GetFinalPathNameByHandleW 解析物理路径并重做全部校验；遍历不跟随任何子链接
 * - P0-1：必须存在非链接安装标识（current.json / daemons / <ver>\host.cjs），按白名单逐项删除已知条目，空目录才删根，有未知内容保留并报错提示
 * - P1：仅当 Win32_Process.CommandLine 包含完整 <physTarget>\<ver>\host.cjs 路径时才允许强杀；仍有存活进程则拒绝删除并报错
 */
export function buildWindowsUninstallScript(opts: {
  hostDir: string;
  homeDir?: string;
  customHostDir?: string;
  nodeBin?: string;
}): string {
  const safeTarget = validateUninstallTargetDir({
    targetDir: opts.hostDir,
    platform: 'win32',
    homeDir: opts.homeDir,
    customHostDir: opts.customHostDir,
  });
  const safeCustom = opts.customHostDir?.trim()
    ? validateUninstallTargetDir({
        targetDir: opts.customHostDir.trim(),
        platform: 'win32',
        homeDir: opts.homeDir,
        customHostDir: opts.customHostDir.trim(),
      })
    : '';

  const payloadBase64 = Buffer.from(
    JSON.stringify({
      targetDir: safeTarget,
      customHostDir: safeCustom,
      nodeBin: opts.nodeBin ?? '',
    }),
    'utf8',
  ).toString('base64');

  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$cfgJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payloadBase64}'))`,
    '$cfg = $cfgJson | ConvertFrom-Json',
    '$rawTarget = [string]$cfg.targetDir',
    '$customDir = [string]$cfg.customHostDir',
    '$nodeBin = [string]$cfg.nodeBin',
    'if (-not ([System.IO.Directory]::Exists($rawTarget) -or [System.IO.File]::Exists($rawTarget))) { exit 0 }',
    '$rawItem = Get-Item -LiteralPath $rawTarget -Force',
    // P0-2: 目标本身是符号链接 / junction 时，仅使用 .NET API 删除链接本身，绝不进入目录、不调用 cmd
    'if ($rawItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {',
    '  if ($rawItem.PSIsContainer) { [System.IO.Directory]::Delete($rawTarget, $false) } else { [System.IO.File]::Delete($rawTarget) }',
    '  exit 0',
    '}',
    'if (-not $rawItem.PSIsContainer) { throw "该目录不像 Triumvir 远程组件安装目录，已停止卸载" }',
    // P0-2: 使用 Win32 GetFinalPathNameByHandleW 解析物理路径（兼容 PowerShell 5.1 / 7+，消解祖先符号链接与 junction）
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.IO;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'using Microsoft.Win32.SafeHandles;',
    'public static class TriumvirPathUtil {',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder buf, uint len, uint flags);',
    '  public static string GetPhysicalPath(string path) {',
    '    using (var h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {',
    '      if (h.IsInvalid) throw new IOException("Cannot open path: " + Marshal.GetLastWin32Error());',
    '      var sb = new StringBuilder(1024);',
    '      uint r = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);',
    '      if (r == 0) throw new IOException("GetFinalPathNameByHandleW failed: " + Marshal.GetLastWin32Error());',
    '      if (r >= sb.Capacity) {',
    '        sb = new StringBuilder((int)r + 1);',
    '        r = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);',
    '        if (r == 0) throw new IOException("GetFinalPathNameByHandleW failed: " + Marshal.GetLastWin32Error());',
    '      }',
    '      string res = sb.ToString();',
    '      if (res.StartsWith(@"\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) return @"\\\\" + res.Substring(8);',
    '      if (res.StartsWith(@"\\\\?\\")) return res.Substring(4);',
    '      return res;',
    '    }',
    '  }',
    '}',
    '"@ -ErrorAction Stop',
    '$physTarget = ([TriumvirPathUtil]::GetPhysicalPath($rawTarget)).TrimEnd("\\")',
    '$physHome = ""',
    'if ($HOME -and [System.IO.Directory]::Exists($HOME)) { try { $physHome = ([TriumvirPathUtil]::GetPhysicalPath($HOME)).TrimEnd("\\") } catch { $physHome = [System.IO.Path]::GetFullPath($HOME).TrimEnd("\\") } }',
    '$homeFull = if ($HOME) { [System.IO.Path]::GetFullPath($HOME).TrimEnd("\\") } else { "" }',
    '$physCustom = ""',
    'if (-not [string]::IsNullOrWhiteSpace($customDir)) {',
    '  $customNorm = [System.IO.Path]::GetFullPath($customDir).TrimEnd("\\")',
    '  if ([System.IO.Directory]::Exists($customDir)) { try { $physCustom = ([TriumvirPathUtil]::GetPhysicalPath($customDir)).TrimEnd("\\") } catch { $physCustom = $customNorm } } else { $physCustom = $customNorm }',
    '} else { $customNorm = "" }',
    'if ([string]::IsNullOrWhiteSpace($physTarget) -or ($physTarget -notmatch "^[A-Za-z]:\\\\") -or ($physTarget -match "^[A-Za-z]:$") -or ($physTarget -match "(^|\\\\)\\.\\.(\\\\|$)")) { throw "拒绝卸载：物理路径不安全" }',
    '$unsafeWinTop = @("windows","users","program files","program files (x86)","programdata","perflogs","system volume information","$recycle.bin")',
    '$segs = $physTarget.Substring(3).Split("\\", [System.StringSplitOptions]::RemoveEmptyEntries)',
    'if ($segs.Length -eq 0 -or ($segs.Length -eq 1 -and ($unsafeWinTop -contains $segs[0].ToLowerInvariant()))) { throw "拒绝卸载：不能指向系统目录" }',
    'foreach ($h in @($homeFull, $physHome)) {',
    '  if ([string]::IsNullOrWhiteSpace($h)) { continue }',
    '  if ($physTarget.Equals($h, [System.StringComparison]::OrdinalIgnoreCase) -or $h.StartsWith($physTarget + "\\", [System.StringComparison]::OrdinalIgnoreCase)) { throw "拒绝卸载：不能指向主目录或其上级目录" }',
    '}',
    '$leaf = [System.IO.Path]::GetFileName($physTarget)',
    '$endsDefault = $leaf.EndsWith(".triumvir-host", [System.StringComparison]::OrdinalIgnoreCase)',
    'if (-not [string]::IsNullOrWhiteSpace($customNorm)) {',
    '  $matchesCustom = $physTarget.Equals($customNorm, [System.StringComparison]::OrdinalIgnoreCase) -or ($physCustom -and $physTarget.Equals($physCustom, [System.StringComparison]::OrdinalIgnoreCase))',
    '  if ((-not $endsDefault) -and (-not $matchesCustom)) { throw "拒绝卸载：物理路径与远程组件安装目录不匹配" }',
    '} elseif (-not $endsDefault) {',
    '  throw "拒绝卸载：物理路径不是有效的安装目录"',
    '}',
    'function Test-IsReparse([string]$p) {',
    '  try { $it = Get-Item -LiteralPath $p -Force -ErrorAction Stop; return [bool]($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) } catch { return $true }',
    '}',
    'function Test-ValidVersion([string]$v) {',
    '  if ([string]::IsNullOrWhiteSpace($v) -or $v -eq "." -or $v -eq "..") { return $false }',
    '  return $v -match "^[A-Za-z0-9._-]+$"',
    '}',
    // P0-1: 必须证明物理目录属于 Triumvir（非链接的 current.json、daemons 目录或 <ver>\host.cjs）
    '$hasMarker = $false',
    '$curFile = [System.IO.Path]::Combine($physTarget, "current.json")',
    'if ([System.IO.File]::Exists($curFile) -and (-not (Test-IsReparse $curFile))) { $hasMarker = $true }',
    '$daemonsDir = [System.IO.Path]::Combine($physTarget, "daemons")',
    'if ((-not $hasMarker) -and [System.IO.Directory]::Exists($daemonsDir) -and (-not (Test-IsReparse $daemonsDir))) { $hasMarker = $true }',
    'if (-not $hasMarker) {',
    '  foreach ($d in [System.IO.Directory]::GetDirectories($physTarget)) {',
    '    if (Test-IsReparse $d) { continue }',
    '    $hc = [System.IO.Path]::Combine($d, "host.cjs")',
    '    if ([System.IO.File]::Exists($hc) -and (-not (Test-IsReparse $hc))) { $hasMarker = $true; break }',
    '  }',
    '}',
    'if (-not $hasMarker) { throw "该目录不像 Triumvir 远程组件安装目录，已停止卸载" }',
    // P1: 仅对命令行包含完整 <physTarget>\<ver>\host.cjs 的进程允许强杀；停止后仍有存活则拒绝删除
    'if ([string]::IsNullOrWhiteSpace($nodeBin) -or (-not [System.IO.File]::Exists($nodeBin))) { $nodeBin = (Get-Command node -ErrorAction SilentlyContinue).Source }',
    'function Test-PidMatchesScript([int]$procId, [string]$expectedScript) {',
    '  $p = Get-WmiObject Win32_Process -Filter ("ProcessId = " + $procId) -ErrorAction SilentlyContinue',
    '  if (-not $p -or [string]::IsNullOrWhiteSpace($p.CommandLine)) { return $false }',
    '  return $p.CommandLine.IndexOf($expectedScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
    '}',
    '$metaFiles = @()',
    'if ([System.IO.Directory]::Exists($daemonsDir) -and (-not (Test-IsReparse $daemonsDir))) {',
    '  foreach ($f in [System.IO.Directory]::GetFiles($daemonsDir, "*.json")) {',
    '    if (-not (Test-IsReparse $f)) { $metaFiles += $f }',
    '  }',
    '}',
    'if ([System.IO.File]::Exists($curFile) -and (-not (Test-IsReparse $curFile))) { $metaFiles += $curFile }',
    '$seenPids = @{}',
    'foreach ($mf in $metaFiles) {',
    '  try { $m = Get-Content -LiteralPath $mf -Raw | ConvertFrom-Json } catch { continue }',
    '  $ver = [string]$m.version',
    '  if (-not (Test-ValidVersion $ver)) { continue }',
    '  $verDir = [System.IO.Path]::Combine($physTarget, $ver)',
    '  $expectedScript = [System.IO.Path]::Combine($verDir, "host.cjs")',
    '  if ((-not [System.IO.Directory]::Exists($verDir)) -or (Test-IsReparse $verDir) -or (-not [System.IO.File]::Exists($expectedScript)) -or (Test-IsReparse $expectedScript)) { continue }',
    '  if ($nodeBin) {',
    '    $stopArgs = @($expectedScript, "stop", "--dir", $physTarget, "--version", $ver)',
    '    $ep = [string]$m.endpoint',
    '    if ($ep -and ($ep -match "^\\\\\\\\\\.\\\\pipe\\\\triumvir-host-")) { $stopArgs += @("--endpoint", $ep) }',
    '    try { & $nodeBin @stopArgs 2>$null | Out-Null } catch {}',
    '  }',
    '  if ($m.pid -and (-not $seenPids.ContainsKey([string]$m.pid))) {',
    '    $procId = [int]$m.pid',
    '    $seenPids[[string]$procId] = $true',
    '    Start-Sleep -Milliseconds 250',
    '    if (Test-PidMatchesScript $procId $expectedScript) {',
    '      try { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } catch {}',
    '      Start-Sleep -Milliseconds 400',
    '    }',
    '    if (Test-PidMatchesScript $procId $expectedScript) {',
    '      throw ("仍有运行中的远程组件进程（PID " + $procId + "）无法停止，已取消卸载")',
    '    }',
    '  }',
    '}',
    'Start-Sleep -Milliseconds 300',
    // P0-2: 不跟随任何子链接的纯 .NET 递归删除辅助函数
    'function Remove-TreeNoFollow([string]$p) {',
    '  if (-not ([System.IO.Directory]::Exists($p) -or [System.IO.File]::Exists($p))) { return }',
    '  $it = Get-Item -LiteralPath $p -Force',
    '  if ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {',
    '    if ($it.PSIsContainer) { [System.IO.Directory]::Delete($p, $false) } else { [System.IO.File]::Delete($p) }',
    '    return',
    '  }',
    '  if ($it.PSIsContainer) {',
    '    foreach ($child in [System.IO.Directory]::GetFileSystemEntries($p)) { Remove-TreeNoFollow $child }',
    '    for ($i = 0; $i -lt 3; $i++) {',
    '      try { [System.IO.Directory]::Delete($p, $false); break } catch { if ($i -eq 2) { throw }; Start-Sleep -Milliseconds 300 }',
    '    }',
    '  } else {',
    '    if ($it.Attributes -band [System.IO.FileAttributes]::ReadOnly) { [System.IO.File]::SetAttributes($p, [System.IO.FileAttributes]::Normal) }',
    '    for ($i = 0; $i -lt 3; $i++) {',
    '      try { [System.IO.File]::Delete($p); break } catch { if ($i -eq 2) { throw }; Start-Sleep -Milliseconds 300 }',
    '    }',
    '  }',
    '}',
    // P0-1: 白名单逐项核对顶层条目，仅删除已知条目；存在未知条目时保留目录并提示
    '$knownFixed = @("current.json","daemons","tokens","cache","locks","logs")',
    '$unknown = @()',
    'foreach ($entry in [System.IO.Directory]::GetFileSystemEntries($physTarget)) {',
    '  $name = [System.IO.Path]::GetFileName($entry)',
    '  $low = $name.ToLowerInvariant()',
    '  $isKnown = ($knownFixed -contains $low) -or ($low -match "\\.(sock|log|lock|pid)$") -or ($low -match "^\\.triumvir-.*\\.ps1$") -or $low.StartsWith(".staging-")',
    '  if ((-not $isKnown) -and [System.IO.Directory]::Exists($entry) -and (-not (Test-IsReparse $entry)) -and (Test-ValidVersion $name)) {',
    '    $hc = [System.IO.Path]::Combine($entry, "host.cjs")',
    '    if ([System.IO.File]::Exists($hc) -and (-not (Test-IsReparse $hc))) { $isKnown = $true }',
    '  }',
    '  if ($isKnown) { Remove-TreeNoFollow $entry } else { $unknown += $name }',
    '}',
    'if ($unknown.Count -gt 0) {',
    '  throw ("已清理 Triumvir 远程组件，但目录中存在未知内容（" + ($unknown -join ", ") + "），已保留目录未删除")',
    '}',
    'for ($i = 0; $i -lt 3; $i++) {',
    '  try { [System.IO.Directory]::Delete($physTarget, $false); break } catch { if ($i -eq 2) { throw }; Start-Sleep -Milliseconds 300 }',
    '}',
  ].join('\r\n');
}

/**
 * 卸载远程设备上的 triumvir-host 组件：
 * - 探测远程平台、主目录与安装目录（遵循 TRIUMVIR_HOST_DIR）
 * - 本地与远端双重严格校验物理路径与 Triumvir 安装标识
 * - 仅停止并验证属于该安装目录的 daemon 进程，白名单逐项清理且不跟随符号链接/junction，空目录才 rmdir
 * - 通过 stdin 传输脚本（避开 Windows 8191 字符命令行限制与 PowerShell 路径字面量转义问题）
 */
export async function uninstallHost(
  host: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
  opts: {
    remoteHostDir?: string;
    platform?: RemotePlatform;
    signal?: AbortSignal;
    execStdin?: StdinExecFn;
    probeEnv?: (
      h: Pick<RemoteHost, 'target' | 'port'> & { source?: 'manual' | 'ssh-config' },
      o: { remoteHostDir?: string; platform?: RemotePlatform; signal?: AbortSignal },
    ) => Promise<RemoteEnvInfo>;
  } = {},
): Promise<{ hostDir: string; platform: RemotePlatform }> {
  const execStdinFn = opts.execStdin ?? sshExecWithStdin;
  const probeFn = opts.probeEnv ?? probeRemoteEnv;
  const customHostDir = opts.remoteHostDir ?? process.env.TRIUMVIR_HOST_DIR;

  const envInfo = await probeFn(host, {
    remoteHostDir: customHostDir,
    platform: opts.platform,
    signal: opts.signal,
  });

  const safeHostDir = validateUninstallTargetDir({
    targetDir: envInfo.hostDir,
    platform: envInfo.platform,
    homeDir: envInfo.homeDir,
    customHostDir,
  });

  try {
    if (envInfo.platform === 'win32') {
      const ps = buildWindowsUninstallScript({
        hostDir: safeHostDir,
        homeDir: envInfo.homeDir,
        customHostDir,
        nodeBin: envInfo.nodeBin,
      });
      await execStdinFn(host, WINDOWS_PS_STDIN_COMMAND, ps + '\r\n', 60_000, opts.signal);
    } else {
      const sh = buildPosixUninstallScript({
        hostDir: safeHostDir,
        homeDir: envInfo.homeDir,
        customHostDir,
        nodeBin: envInfo.nodeBin,
        platform: envInfo.platform,
      });
      await execStdinFn(host, 'sh -s', sh + '\n', 60_000, opts.signal);
    }
  } catch (err) {
    const parsed = parseSshError(err);
    // 透传脚本明确返回的中文安全/业务提示，避免冗余前缀覆盖语义
    if (
      parsed.stderr &&
      /(?:该目录不像 Triumvir 远程组件安装目录|已清理 Triumvir 远程组件|仍有运行中的远程组件进程|拒绝卸载)/.test(
        parsed.stderr,
      )
    ) {
      throw new Error(parsed.stderr.split('\n')[0]);
    }
    throw new Error(`卸载远程组件失败：${parsed.message}`);
  }

  return { hostDir: safeHostDir, platform: envInfo.platform };
}
