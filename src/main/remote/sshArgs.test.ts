import { describe, expect, it } from 'vitest';
import { formatConfirmedKeyLine, RemoteHostRegistry } from './hosts';
import {
  baseSshArgs,
  buildInteractiveSshArgs,
  buildPowerShellScript,
  buildRemoteAttachCommand,
  buildScpUploadArgs,
  buildSshAttachArgs,
  buildSshExecArgs,
  buildSshLocalForwardArgs,
  buildTerminalLaunchSpec,
  computeBackoffMs,
  computeSshFingerprint,
  parseAllocatedPort,
  parseSshConfig,
  resolveOpenSshBin,
  rewriteMcpUrl,
  toScpRemotePath,
  UTF8_BOM,
  validateSshPort,
  validateSshTarget,
} from './sshArgs';

describe('SSH 参数生成、PowerShell BOM、mcpUrl 改写与重连退避（contract-w3 #4 #6 #7）', () => {
  it('改写 mcpUrl 的 host 与端口，完整保留 HMAC token 与路径', () => {
    const lead = 'http://127.0.0.1:47821/mcp/abcdef1234567890/run-1';
    const task = 'http://127.0.0.1:47831/mcp/tok999/run-1/task-2?x=1';
    const team = 'http://127.0.0.1:47821/mcp/teamtok/run-1/team';

    expect(rewriteMcpUrl(lead, 54321)).toBe('http://127.0.0.1:54321/mcp/abcdef1234567890/run-1');
    expect(rewriteMcpUrl(task, 39001)).toBe('http://127.0.0.1:39001/mcp/tok999/run-1/task-2?x=1');
    expect(rewriteMcpUrl(team, 41234)).toBe('http://127.0.0.1:41234/mcp/teamtok/run-1/team');
    expect(() => rewriteMcpUrl(lead, 0)).toThrow(/无效的远程转发端口/);
  });

  it('按平台解析 OpenSSH 可执行文件并生成安全 SSH 参数（绝无 StrictHostKeyChecking=no）', () => {
    expect(resolveOpenSshBin('ssh', 'darwin')).toBe('ssh');
    expect(resolveOpenSshBin('ssh', 'win32', { SystemRoot: 'C:\\Windows' })).toBe(
      'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    );
    expect(resolveOpenSshBin('scp', 'win32', { SystemRoot: 'C:\\Windows' })).toBe(
      'C:\\Windows\\System32\\OpenSSH\\scp.exe',
    );

    const base = baseSshArgs({ port: 2222 });
    expect(base).toContain('BatchMode=yes');
    expect(base).toContain('ServerAliveInterval=15');
    expect(base).toContain('StrictHostKeyChecking=yes');
    expect(base.join(' ')).not.toContain('StrictHostKeyChecking=no');
    expect(base).toContain('-p');
    expect(base).toContain('2222');

    const attachArgs = buildSshAttachArgs({
      target: 'win',
      reversePort: 0,
      localMcpPort: 47821,
      remoteCommand: 'echo ok',
    });
    expect(attachArgs[0]).toBe('-T');
    expect(attachArgs).toContain('-R');
    expect(attachArgs).toContain('127.0.0.1:0:127.0.0.1:47821');
    expect(attachArgs.at(-3)).toBe('--');
    expect(attachArgs.at(-2)).toBe('win');
    expect(attachArgs.at(-1)).toBe('echo ok');

    const fwdArgs = buildSshLocalForwardArgs({
      target: 'devbox',
      port: 2200,
      localPort: 50001,
      remotePort: 3000,
    });
    expect(fwdArgs).toContain('-N');
    expect(fwdArgs).toContain('ExitOnForwardFailure=yes');
    expect(fwdArgs).toContain('-L');
    expect(fwdArgs).toContain('127.0.0.1:50001:127.0.0.1:3000');
    expect(fwdArgs.at(-2)).toBe('--');
    expect(fwdArgs.at(-1)).toBe('devbox');

    const execArgs = buildSshExecArgs({ target: 'win', command: 'uname -s' });
    expect(execArgs.slice(-3)).toEqual(['--', 'win', 'uname -s']);

    const scpArgs = buildScpUploadArgs({
      target: 'win',
      port: 2222,
      localFile: '/tmp/host.cjs',
      remotePath: 'D:\\triumvir-host\\host.cjs',
      platform: 'win32',
    });
    expect(scpArgs).toContain('-P');
    expect(scpArgs).toContain('2222');
    expect(scpArgs.slice(-3)).toEqual(['--', '/tmp/host.cjs', 'win:/D:/triumvir-host/host.cjs']);

    const interactiveArgs = buildInteractiveSshArgs({ target: 'win', port: 2200, source: 'ssh-config' });
    expect(interactiveArgs).toContain('StrictHostKeyChecking=yes');
    expect(interactiveArgs.slice(-2)).toEqual(['--', 'win']);
  });

  it('生成带 UTF-8 BOM 的 PowerShell 5.1 脚本与正确的跨平台 attach 命令', () => {
    const psBuf = buildPowerShellScript("Write-Output '中文输出正常'");
    expect(psBuf.subarray(0, 3).equals(UTF8_BOM)).toBe(true);
    const text = psBuf.subarray(3).toString('utf8');
    expect(text).toContain('[Console]::OutputEncoding=[Text.Encoding]::UTF8');
    expect(text).toContain("Write-Output '中文输出正常'");

    const winCmd = buildRemoteAttachCommand({
      platform: 'win32',
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      hostScriptPath: 'D:\\triumvir-host\\0.1.0\\host.cjs',
      hostDir: 'D:\\triumvir-host',
      version: '0.1.0',
      extraEnv: { TRIUMVIR_ENABLE_ECHO_AGENT: '1' },
    });
    expect(winCmd).toContain("$env:TRIUMVIR_HOST_DIR='D:\\triumvir-host'");
    expect(winCmd).toContain("$env:TRIUMVIR_ENABLE_ECHO_AGENT='1'");
    expect(winCmd).toContain(
      "& 'C:\\Program Files\\nodejs\\node.exe' 'D:\\triumvir-host\\0.1.0\\host.cjs' attach --dir 'D:\\triumvir-host' --version '0.1.0'",
    );

    const linuxCmd = buildRemoteAttachCommand({
      platform: 'linux',
      nodeBin: '/usr/bin/node',
      hostScriptPath: '/home/me/.triumvir-host/0.1.0/host.cjs',
      hostDir: '/home/me/.triumvir-host',
      version: '0.1.0',
    });
    expect(linuxCmd).toContain("TRIUMVIR_HOST_DIR='/home/me/.triumvir-host'");
    expect(linuxCmd).toContain("'/usr/bin/node' '/home/me/.triumvir-host/0.1.0/host.cjs' attach");

    expect(toScpRemotePath('D:\\triumvir-host\\0.1.0\\host.cjs', 'win32')).toBe('/D:/triumvir-host/0.1.0/host.cjs');
    expect(toScpRemotePath('/home/me/.triumvir-host/host.cjs', 'linux')).toBe('/home/me/.triumvir-host/host.cjs');
  });

  it('解析 Allocated port、~/.ssh/config 与 SHA256 指纹', () => {
    expect(parseAllocatedPort('Allocated port 54321 for remote forward to 127.0.0.1:47821\r\n')).toBe(54321);
    expect(parseAllocatedPort('Warning: remote port forwarding failed')).toBeNull();

    const cfg = `
# comment
Host *
  ServerAliveInterval 60

Host win devbox *.internal !bad
  HostName 192.168.5.100
  Port 2222

Host mac-mini
  User leslie
`;
    const hosts = parseSshConfig(cfg);
    expect(hosts.map((h) => h.id)).toEqual(['win', 'devbox', 'mac-mini']);
    expect(hosts[0]).toMatchObject({ id: 'win', target: 'win', port: 2222, source: 'ssh-config' });
    expect(hosts[2]).toMatchObject({ id: 'mac-mini', target: 'mac-mini', source: 'ssh-config' });
    expect(hosts[2].port).toBeUndefined();

    const fakeKey = `192.168.5.100 ssh-ed25519 ${Buffer.from('test-public-key-bytes').toString('base64')}`;
    const fp = computeSshFingerprint(fakeKey);
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
  });

  it('指数退避按 1s -> 2s -> 4s -> 8s -> 16s -> 30s 递增并封顶 30s', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 10].map((n) => computeBackoffMs(n))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });

  it('review-w3 #1：严格校验 SSH target/port 阻断选项注入与命令注入，并生成无 shell 拼接的终端启动参数', () => {
    // 合法目标
    expect(validateSshTarget('me@192.168.5.100', 'manual').target).toBe('me@192.168.5.100');
    expect(validateSshTarget('dev.example.com', 'manual').target).toBe('dev.example.com');
    expect(validateSshTarget('me@[::1]', 'manual').target).toBe('me@[::1]');
    expect(validateSshTarget('win', 'ssh-config').target).toBe('win');
    expect(validateSshPort(2222)).toBe(2222);

    // 选项注入与 shell 命令注入全部拒绝
    for (const bad of [
      '-oProxyCommand=calc',
      '-Jevil@host',
      'me@host;id',
      '$(whoami)@host',
      'me@host`id`',
      'me@host|cat /etc/passwd',
      'me@host && touch /tmp/pwn',
      'user name@host',
      'me@host\nid',
      'me@-badhost',
      '',
    ]) {
      expect(() => validateSshTarget(bad, 'manual'), `should reject ${bad}`).toThrow();
    }
    expect(() => validateSshTarget('-bad-alias', 'ssh-config')).toThrow();
    expect(() => validateSshPort(0)).toThrow();
    expect(() => validateSshPort(70000)).toThrow();

    // parseSshConfig 自动跳过以 - 开头或含危险字符的别名
    const cfg = `
Host -oProxyCommand=evil safe-box bad;name
  HostName 10.0.0.2
`;
    expect(parseSshConfig(cfg).map((h) => h.id)).toEqual(['safe-box']);

    // Windows 终端启动：参数数组直传、windowsHide=false、StrictHostKeyChecking=yes
    const winWt = buildTerminalLaunchSpec(
      { target: 'me@192.168.5.100', port: 2222, source: 'manual' },
      { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, windowsTerminalBin: 'C:\\wt.exe' },
    );
    expect(winWt.command).toBe('C:\\wt.exe');
    expect(winWt.windowsHide).toBe(false);
    expect(winWt.args).toContain('StrictHostKeyChecking=yes');
    expect(winWt.args.slice(-2)).toEqual(['--', 'me@192.168.5.100']);

    const winDirect = buildTerminalLaunchSpec(
      { target: 'win', source: 'ssh-config' },
      { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, windowsTerminalBin: null },
    );
    expect(winDirect.command).toBe('C:\\Windows\\System32\\OpenSSH\\ssh.exe');
    expect(winDirect.windowsHide).toBe(false);
    expect(winDirect.args.slice(-2)).toEqual(['--', 'win']);

    // Linux 终端启动：参数数组直传无 shell
    const linuxTerm = buildTerminalLaunchSpec(
      { target: 'devbox', source: 'ssh-config' },
      { platform: 'linux' },
    );
    expect(linuxTerm.command).toBe('x-terminal-emulator');
    expect(linuxTerm.args).toContain('-e');
    expect(linuxTerm.args).toContain('StrictHostKeyChecking=yes');
    expect(linuxTerm.args.slice(-2)).toEqual(['--', 'devbox']);

    // macOS 终端启动：生成单引号转义 + `--` 选项边界的 .command 脚本，由 open -a Terminal 启动
    const macTerm = buildTerminalLaunchSpec(
      { target: 'me@192.168.5.100', port: 2222, source: 'manual' },
      { platform: 'darwin', macCommandFile: '/tmp/test-ssh.command' },
    );
    expect(macTerm.command).toBe('/usr/bin/open');
    expect(macTerm.args).toEqual(['-a', 'Terminal', '/tmp/test-ssh.command']);
    expect(macTerm.commandFileContent).toContain("exec ssh '-o' 'StrictHostKeyChecking=yes' '-p' '2222' '--' 'me@192.168.5.100'");
  });

  it('review-w3 #3：主机指纹确认仅写入单把公钥且一次性绑定 target+port+fingerprint', () => {
    const key = `192.168.5.100 ssh-ed25519 ${Buffer.from('ed25519-pub-bytes').toString('base64')}`;
    expect(formatConfirmedKeyLine(key, '[192.168.5.100]:2222')).toBe(
      `[192.168.5.100]:2222 ssh-ed25519 ${Buffer.from('ed25519-pub-bytes').toString('base64')}`,
    );

    const reg = new RemoteHostRegistry();
    const h = reg.addManual({ label: '测试机', target: 'me@192.168.5.100', port: 2222 });
    const fp = computeSshFingerprint(key)!;
    expect(fp).toMatch(/^SHA256:/);
    reg.setPendingTrust({
      hostId: h.id,
      target: h.target,
      port: h.port,
      fingerprint: fp,
      keyLine: formatConfirmedKeyLine(key, '[192.168.5.100]:2222'),
      resolved: {
        hostname: '192.168.5.100',
        port: 2222,
        knownHostsEntry: '[192.168.5.100]:2222',
        knownHostsFiles: ['/tmp/known_hosts'],
      },
      createdAt: Date.now(),
    });

    // 指纹不匹配应拒绝（且不会残留错误的待确认记录）
    expect(() => reg.consumePendingTrust(h, 'SHA256:wrong')).toThrow(/不匹配/);
    // 重新登记后，若 target/port 变化同样拒绝并失效
    reg.setPendingTrust({
      hostId: h.id,
      target: h.target,
      port: h.port,
      fingerprint: fp,
      keyLine: formatConfirmedKeyLine(key, '[192.168.5.100]:2222'),
      resolved: {
        hostname: '192.168.5.100',
        port: 2222,
        knownHostsEntry: '[192.168.5.100]:2222',
        knownHostsFiles: ['/tmp/known_hosts'],
      },
      createdAt: Date.now(),
    });
    expect(() => reg.consumePendingTrust({ ...h, port: 2200 }, fp)).toThrow(/已变化|已变更/);

    // 重新登记后一次性消费成功，第二次消费立即拒绝
    reg.setPendingTrust({
      hostId: h.id,
      target: h.target,
      port: h.port,
      fingerprint: fp,
      keyLine: formatConfirmedKeyLine(key, '[192.168.5.100]:2222'),
      resolved: {
        hostname: '192.168.5.100',
        port: 2222,
        knownHostsEntry: '[192.168.5.100]:2222',
        knownHostsFiles: ['/tmp/known_hosts'],
      },
      createdAt: Date.now(),
    });
    const consumed = reg.consumePendingTrust(h, fp);
    expect(consumed.keyLine).toContain('[192.168.5.100]:2222 ssh-ed25519');
    expect(() => reg.consumePendingTrust(h, fp)).toThrow(/待确认/);
  });
});
