import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { RemoteHost, RemotePlatform } from '@shared/types';

export const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
export const RECONNECT_DEADLINE_MS = 10 * 60 * 1000; // 10 分钟

const SHELL_OR_CONTROL_RE = /[\x00-\x1f\x7f\s;|&`$()<>"'\\!*?{}~]/;
const MANUAL_USER_RE = /^[a-zA-Z0-9._-]+$/;
const HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;
const IPV6_BRACKET_RE = /^\[[0-9a-fA-F:%._-]+\]$/;
const IPV6_BARE_RE = /^[0-9a-fA-F:]+$/;
const SSH_ALIAS_RE = /^[a-zA-Z0-9._@:+-]+$/;

export interface ValidatedSshTarget {
  target: string;
  user?: string;
  host: string;
}

/**
 * 校验 SSH 目标（防止本机命令注入与 OpenSSH `-` 选项注入，review-w3 #1）：
 * - 手动设备（source='manual'）：强制结构化 `[user@]host`（主机名/IPv4/IPv6，拒绝前导 `-`、空白与任何 shell 元字符）
 * - SSH 配置别名（source='ssh-config'）：仅允许安全别名字符且拒绝前导 `-`（配置文件内 `User` 可含空格，由 OpenSSH 原生读取）
 */
export function validateSshTarget(
  rawTarget: string,
  source: 'manual' | 'ssh-config' = 'manual',
): ValidatedSshTarget {
  const target = rawTarget.trim();
  if (!target || target.startsWith('-') || SHELL_OR_CONTROL_RE.test(target)) {
    throw new Error('请输入有效的 SSH 目标（例如 user@192.168.1.10 或主机别名）');
  }

  if (source === 'ssh-config') {
    if (!SSH_ALIAS_RE.test(target) || target.startsWith('-')) {
      throw new Error('SSH 配置中的 Host 别名包含不支持的字符');
    }
    return { target, host: target };
  }

  const atIdx = target.lastIndexOf('@');
  let user: string | undefined;
  let host: string;
  if (atIdx >= 0) {
    user = target.slice(0, atIdx);
    host = target.slice(atIdx + 1);
    if (!user || !MANUAL_USER_RE.test(user) || user.startsWith('-')) {
      throw new Error('请输入有效的 SSH 目标（用户名仅支持字母、数字及 . _ -；含空格的用户名请配置 ~/.ssh/config 别名）');
    }
  } else {
    host = target;
  }

  if (!host || host.startsWith('-')) {
    throw new Error('请输入有效的 SSH 目标（例如 user@192.168.1.10 或主机别名）');
  }
  const hostValid = HOSTNAME_RE.test(host) || IPV6_BRACKET_RE.test(host) || (host.includes(':') && IPV6_BARE_RE.test(host));
  if (!hostValid) {
    throw new Error('请输入有效的 SSH 目标（主机地址只能包含字母、数字、点、短横线或 IPv6 地址）');
  }
  return { target, ...(user ? { user } : {}), host };
}

/** 校验 SSH 端口（1..65535 的整数） */
export function validateSshPort(port?: number): number | undefined {
  if (port === undefined) return undefined;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`无效的 SSH 端口：${String(port)}`);
  }
  return port;
}

/** 解析系统 OpenSSH 可执行文件路径（Windows 优先 %SystemRoot%\System32\OpenSSH\*.exe） */
export function resolveOpenSshBin(
  tool: 'ssh' | 'scp' | 'ssh-keyscan' | 'ssh-keygen',
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
    return path.win32.join(sysRoot, 'System32', 'OpenSSH', `${tool}.exe`);
  }
  return tool;
}

/** 所有 SSH 连接共用的安全基础参数（绝不使用 StrictHostKeyChecking=no） */
export function baseSshArgs(opts: { port?: number; extra?: string[] } = {}): string[] {
  const port = validateSshPort(opts.port);
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'StrictHostKeyChecking=yes',
  ];
  if (port) {
    args.push('-p', String(port));
  }
  if (opts.extra?.length) {
    args.push(...opts.extra);
  }
  return args;
}

/** SCP 基础参数（与 SSH 同样的 BatchMode 与严格主机指纹策略） */
export function baseScpArgs(opts: { port?: number } = {}): string[] {
  const port = validateSshPort(opts.port);
  const args = [
    '-q',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'StrictHostKeyChecking=yes',
  ];
  if (port) {
    args.push('-P', String(port));
  }
  return args;
}

/** 构造 attach 连接的 SSH 参数（含 -T 禁用伪终端、-R 仅绑定远程 127.0.0.1、`--` 结束选项边界） */
export function buildSshAttachArgs(opts: {
  target: string;
  source?: 'manual' | 'ssh-config';
  port?: number;
  reversePort: number;
  localMcpPort: number;
  remoteCommand: string;
}): string[] {
  const { target } = validateSshTarget(opts.target, opts.source ?? 'ssh-config');
  const args = ['-T', ...baseSshArgs({ port: opts.port })];
  if (opts.localMcpPort > 0) {
    args.push('-R', `127.0.0.1:${opts.reversePort}:127.0.0.1:${opts.localMcpPort}`);
  }
  args.push('--', target, opts.remoteCommand);
  return args;
}

/** 构造 -L 本地端口转发的 SSH 参数（用于访问远程产物 http://localhost:PORT） */
export function buildSshLocalForwardArgs(opts: {
  target: string;
  source?: 'manual' | 'ssh-config';
  port?: number;
  localPort: number;
  remotePort: number;
}): string[] {
  const { target } = validateSshTarget(opts.target, opts.source ?? 'ssh-config');
  return [
    '-N',
    '-o',
    'ExitOnForwardFailure=yes',
    ...baseSshArgs({ port: opts.port }),
    '-L',
    `127.0.0.1:${opts.localPort}:127.0.0.1:${opts.remotePort}`,
    '--',
    target,
  ];
}

/** 构造单条非交互 SSH 执行参数（带 `--` 选项边界） */
export function buildSshExecArgs(opts: {
  target: string;
  source?: 'manual' | 'ssh-config';
  port?: number;
  command: string;
  disablePseudoTty?: boolean;
}): string[] {
  const { target } = validateSshTarget(opts.target, opts.source ?? 'ssh-config');
  return [...(opts.disablePseudoTty ? ['-T'] : []), ...baseSshArgs({ port: opts.port }), '--', target, opts.command];
}

/** 构造 SCP 上传参数（带 `--` 选项边界） */
export function buildScpUploadArgs(opts: {
  target: string;
  source?: 'manual' | 'ssh-config';
  port?: number;
  localFile: string;
  remotePath: string;
  platform: RemotePlatform;
}): string[] {
  const { target } = validateSshTarget(opts.target, opts.source ?? 'ssh-config');
  const remoteSpec = `${target}:${toScpRemotePath(opts.remotePath, opts.platform)}`;
  return [...baseScpArgs({ port: opts.port }), '--', opts.localFile, remoteSpec];
}

/** 交互式 SSH 终端的通用 ssh 参数（统一强制 StrictHostKeyChecking=yes 与 `--` 选项边界） */
export function buildInteractiveSshArgs(host: Pick<RemoteHost, 'target' | 'port' | 'source'>): string[] {
  const { target } = validateSshTarget(host.target, host.source);
  const port = validateSshPort(host.port);
  return [
    '-o',
    'StrictHostKeyChecking=yes',
    ...(port ? ['-p', String(port)] : []),
    '--',
    target,
  ];
}

export interface TerminalLaunchSpec {
  command: string;
  args: string[];
  windowsHide: boolean;
  /** macOS .command 启动脚本内容（调用方写入 0700 临时文件后传给 open -a Terminal） */
  commandFileContent?: string;
}

/**
 * 构造安全的交互式 SSH 终端启动规格（review-w3 #1 / #3）：
 * - 零 shell 拼接注入面，全部经过 validateSshTarget + validateSshPort + StrictHostKeyChecking=yes
 * - macOS：生成 0700 `.command` 文件（POSIX 单引号转义 + `--` 选项边界），由 `open -a Terminal <file>` 启动
 * - Windows：直接启动 `wt.exe`（若存在）或 `ssh.exe` 并传参数数组，windowsHide=false 以显示终端窗口
 * - Linux：`x-terminal-emulator -e ssh ...` 参数数组直接传递
 */
export function buildTerminalLaunchSpec(
  host: Pick<RemoteHost, 'target' | 'port' | 'source'>,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    macCommandFile?: string;
    windowsTerminalBin?: string | null;
  } = {},
): TerminalLaunchSpec {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const sshArgs = buildInteractiveSshArgs(host);

  if (platform === 'darwin') {
    const filePath = opts.macCommandFile ?? '/tmp/triumvir-ssh.command';
    const quotedArgs = sshArgs.map(quotePosixArg).join(' ');
    const script = [
      '#!/bin/sh',
      'rm -f -- "$0"',
      `exec ssh ${quotedArgs}`,
      '',
    ].join('\n');
    return {
      command: '/usr/bin/open',
      args: ['-a', 'Terminal', filePath],
      windowsHide: false,
      commandFileContent: script,
    };
  }

  if (platform === 'win32') {
    const sshBin = resolveOpenSshBin('ssh', 'win32', env);
    if (opts.windowsTerminalBin) {
      return {
        command: opts.windowsTerminalBin,
        args: ['--', sshBin, ...sshArgs],
        windowsHide: false,
      };
    }
    return {
      command: sshBin,
      args: sshArgs,
      windowsHide: false,
    };
  }

  return {
    command: 'x-terminal-emulator',
    args: ['-e', 'ssh', ...sshArgs],
    windowsHide: false,
  };
}

/** POSIX 单引号安全转义 */
export function quotePosixArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell 单引号安全转义 */
export function quotePowerShellArg(arg: string): string {
  return `'${arg.replace(/'/g, "''")}'`;
}

/** 生成带 UTF-8 BOM 的 Windows PowerShell 5.1 脚本（避免中文乱码破坏语法） */
export function buildPowerShellScript(body: string): Buffer {
  const header =
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8\r\n";
  const normalizedBody = body.replace(/\r?\n/g, '\r\n');
  return Buffer.concat([UTF8_BOM, Buffer.from(header + normalizedBody + '\r\n', 'utf8')]);
}

/** 将 PowerShell 命令编码为 UTF-16LE Base64，供 -EncodedCommand 安全传参 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** 构造远程启动 triumvir-host attach 的命令（按远程平台生成 POSIX 或 PowerShell 5.1 语法） */
export function buildRemoteAttachCommand(opts: {
  platform: RemotePlatform;
  nodeBin: string;
  hostScriptPath: string;
  hostDir: string;
  version: string;
  endpoint?: string;
  extraEnv?: Record<string, string>;
}): string {
  const envEntries: Record<string, string> = {
    TRIUMVIR_HOST_DIR: opts.hostDir,
    TRIUMVIR_HOST_VERSION: opts.version,
    ...(opts.endpoint ? { TRIUMVIR_HOST_ENDPOINT: opts.endpoint } : {}),
    ...(opts.extraEnv ?? {}),
  };

  if (opts.platform === 'win32') {
    // 直接在 OpenSSH 默认的 PowerShell 5.1 中设置环境变量并调用 node.exe（避免嵌套 powershell 吞掉或转码二进制 stdio）
    const setEnv = Object.entries(envEntries)
      .map(([k, v]) => `$env:${k}=${quotePowerShellArg(v)}`)
      .join('; ');
    const epArg = opts.endpoint ? ` --endpoint ${quotePowerShellArg(opts.endpoint)}` : '';
    return `${setEnv}; & ${quotePowerShellArg(opts.nodeBin)} ${quotePowerShellArg(opts.hostScriptPath)} attach --dir ${quotePowerShellArg(opts.hostDir)} --version ${quotePowerShellArg(opts.version)}${epArg}`;
  }

  const envPrefix = Object.entries(envEntries)
    .map(([k, v]) => `${k}=${quotePosixArg(v)}`)
    .join(' ');
  const epArg = opts.endpoint ? ` --endpoint ${quotePosixArg(opts.endpoint)}` : '';
  return `${envPrefix} ${quotePosixArg(opts.nodeBin)} ${quotePosixArg(opts.hostScriptPath)} attach --dir ${quotePosixArg(opts.hostDir)} --version ${quotePosixArg(opts.version)}${epArg}`;
}

/** 构造远程执行停止 daemon 的命令 */
export function buildRemoteStopCommand(opts: {
  platform: RemotePlatform;
  nodeBin: string;
  hostScriptPath: string;
  hostDir: string;
  version?: string;
  endpoint?: string;
}): string {
  const verArgWin = opts.version ? ` '--version' ${quotePowerShellArg(opts.version)}` : '';
  const epArgWin = opts.endpoint ? ` '--endpoint' ${quotePowerShellArg(opts.endpoint)}` : '';
  const verArgPosix = opts.version ? ` --version ${quotePosixArg(opts.version)}` : '';
  const epArgPosix = opts.endpoint ? ` --endpoint ${quotePosixArg(opts.endpoint)}` : '';

  if (opts.platform === 'win32') {
    const ps = `$env:TRIUMVIR_HOST_DIR=${quotePowerShellArg(opts.hostDir)}; & ${quotePowerShellArg(opts.nodeBin)} ${quotePowerShellArg(opts.hostScriptPath)} 'stop' '--dir' ${quotePowerShellArg(opts.hostDir)}${verArgWin}${epArgWin}`;
    return `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(ps)}`;
  }
  return `TRIUMVIR_HOST_DIR=${quotePosixArg(opts.hostDir)} ${quotePosixArg(opts.nodeBin)} ${quotePosixArg(opts.hostScriptPath)} stop --dir ${quotePosixArg(opts.hostDir)}${verArgPosix}${epArgPosix}`;
}

/** 将 Windows 路径转换为 scp 目标路径形式（D:\triumvir-host -> /D:/triumvir-host） */
export function toScpRemotePath(remotePath: string, platform: RemotePlatform): string {
  if (platform === 'win32') {
    const fwd = remotePath.replace(/\\/g, '/');
    return /^[A-Za-z]:/.test(fwd) ? `/${fwd}` : fwd;
  }
  return remotePath;
}

/** 解析 ssh -R 127.0.0.1:0:... 输出的 “Allocated port N” */
export function parseAllocatedPort(stderrText: string): number | null {
  const m = /Allocated port\s+(\d+)\s+for remote forward/i.exec(stderrText);
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** 改写本机 MCP URL 的 host:port 为远程反向转发端口（完整保留 HMAC token、路径和查询串） */
export function rewriteMcpUrl(localUrl: string, remotePort: number): string {
  if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) {
    throw new Error(`无效的远程转发端口：${remotePort}`);
  }
  const u = new URL(localUrl);
  u.hostname = '127.0.0.1';
  u.port = String(remotePort);
  return u.toString();
}

/** 指数退避计算：1s -> 2s -> 4s -> 8s -> 16s -> 30s（上限 30s） */
export function computeBackoffMs(
  attempt: number,
  baseMs = RECONNECT_BASE_MS,
  maxMs = RECONNECT_MAX_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

export interface ParsedSshConfigEntry {
  host: RemoteHost;
  /** ~/.ssh/config 中解析出的 HostName（未指定时为 undefined） */
  hostname?: string;
  /** ~/.ssh/config 中解析出的 User（未指定时为 undefined） */
  user?: string;
}

function stripSshQuotes(v: string): string {
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/** 解析 ~/.ssh/config，提取非通配 Host 别名及 HostName / User / Port（排除保留字 local） */
export function parseSshConfigEntries(content: string): ParsedSshConfigEntry[] {
  const entries: ParsedSshConfigEntry[] = [];
  const seen = new Set<string>();
  let currentEntries: ParsedSshConfigEntry[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = /^(\S+)[\s=]+(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = stripSshQuotes(match[2].trim());

    if (key === 'host') {
      currentEntries = [];
      const patterns = match[2].trim().split(/\s+/).filter(Boolean);
      for (const pat of patterns) {
        if (pat.includes('*') || pat.includes('?') || pat.startsWith('!')) continue;
        if (pat.startsWith('-') || !SSH_ALIAS_RE.test(pat)) continue;
        if (pat.toLowerCase() === 'local') continue;
        if (seen.has(pat)) continue;
        seen.add(pat);
        const item: ParsedSshConfigEntry = {
          host: {
            id: pat,
            label: pat,
            target: pat,
            source: 'ssh-config',
          },
        };
        entries.push(item);
        currentEntries.push(item);
      }
    } else if (key === 'port' && currentEntries.length) {
      const p = Number(value);
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        for (const item of currentEntries) {
          if (item.host.port === undefined) item.host.port = p;
        }
      }
    } else if (key === 'hostname' && currentEntries.length && value) {
      for (const item of currentEntries) {
        if (item.hostname === undefined) item.hostname = value;
      }
    } else if (key === 'user' && currentEntries.length && value) {
      for (const item of currentEntries) {
        if (item.user === undefined) item.user = value;
      }
    }
  }
  return entries;
}

/** 解析 ~/.ssh/config，提取非通配 Host 别名列表 */
export function parseSshConfig(content: string): RemoteHost[] {
  return parseSshConfigEntries(content).map((e) => e.host);
}

/** 从 ssh-keyscan / known_hosts 公钥行计算 OpenSSH 风格的 SHA256:<base64> 指纹 */
export function computeSshFingerprint(keyLine: string): string | null {
  const trimmed = keyLine.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length < 3) return null;
  const keyType = parts[1];
  const base64Key = parts[2];
  if (!/^(ssh-|ecdsa-|sk-)/.test(keyType) || !base64Key) return null;
  try {
    const raw = Buffer.from(base64Key, 'base64');
    if (!raw.length) return null;
    const digest = createHash('sha256').update(raw).digest('base64').replace(/=+$/, '');
    return `SHA256:${digest}`;
  } catch {
    return null;
  }
}

/** 为无法使用端口 0 的远程 sshd 生成一个高段随机端口 */
export function pickRandomRemotePort(): number {
  return 30_000 + Math.floor(Math.random() * 25_000);
}
