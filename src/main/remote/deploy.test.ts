import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findCodexBinary, loadExternalSdk, remoteHealth } from '../../host/agents';
import { buildWindowsWmiLaunchScript } from '../../host/daemon';
import { mergeOrderedEvents } from './connection';
import {
  detectRemotePlatform,
  parseSshError,
  readLocalHostPackageSpec,
  runRemoteChecks,
  type PlatformProbeExecFn,
} from './deploy';

describe('review-w3 #4 #6 #11 #12 #14：ESM SDK 加载、有序事件合并、平台探测重试、版本锁定与向导检查语义', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('review-w3 #4：通过异步原生 ESM import() 加载 @openai/codex-sdk（绝不因 CJS require 触发 ERR_PACKAGE_PATH_NOT_EXPORTED）', async () => {
    const res = await loadExternalSdk<{ Codex?: unknown }>('@openai/codex-sdk');
    expect(res).toEqual(expect.objectContaining({ ok: true }));
    if (res.ok) {
      expect(typeof res.mod.Codex).toBe('function');
    }

    const health = await remoteHealth();
    expect(health.map((h) => h.id)).toEqual(['claude', 'codex', 'antigravity']);
    expect(health.find((h) => h.id === 'antigravity')?.installed).toBe(false);
    const codex = health.find((h) => h.id === 'codex')!;
    expect(codex.detail ?? '').not.toContain('ERR_PACKAGE_PATH_NOT_EXPORTED');
  });

  it('review-w3 #6：mergeOrderedEvents 严格按 seq 升序去重合并 replay 与缓冲直播事件并检测缺口', () => {
    const res = mergeOrderedEvents(
      2,
      [
        { seq: 2, event: { kind: 'text', text: 'dup-old' } },
        { seq: 3, event: { kind: 'text', text: 'from-replay-3' } },
        { seq: 4, event: { kind: 'text', text: 'from-replay-4' } },
      ],
      [
        { runKey: 'rk', seq: 6, event: { kind: 'text', text: 'live-6' } },
        { runKey: 'rk', seq: 4, event: { kind: 'text', text: 'dup-live-4' } },
      ],
      'rk',
    );
    expect(res.merged.map((m) => m.seq)).toEqual([3, 4, 6]);
    expect(res.merged[1].event.kind === 'text' && res.merged[1].event.text).toBe('from-replay-4');
    expect(res.nextSeq).toBe(6);
    expect(res.gaps).toEqual([{ expected: 5, got: 6 }]);
  });

  it('review-w3 #11：parseSshError 剥离 base64 命令噪声并分类，detectRemotePlatform 仅对瞬时故障重试最多 3 次', async () => {
    const noisyErr = Object.assign(
      new Error(
        'Command failed: ssh win powershell -EncodedCommand WwBFAHAAdQByAG8AbgBtAGUAbgB0AF0AOgA6AE8AUwBWAGUAcgBzAGkAbwBuAA==\nssh: connect to host 192.168.5.100 port 22: Operation timed out',
      ),
      { code: 255, stderr: 'ssh: connect to host 192.168.5.100 port 22: Operation timed out' },
    );
    const parsed = parseSshError(noisyErr);
    expect(parsed.category).toBe('timeout');
    expect(parsed.transient).toBe(true);
    expect(parsed.message).not.toContain('WwBFAHAAdQByAG8AbgBtAGUAbgB0AF0');
    expect(parsed.message).not.toContain('-EncodedCommand');

    // 1. 瞬时连接重置前两次失败，第 3 次成功返回 win32
    let attempts = 0;
    const transientExec: PlatformProbeExecFn = async (_host, cmd) => {
      if (cmd === 'uname -sm') {
        attempts++;
        throw Object.assign(new Error('Connection reset by peer'), {
          code: 255,
          stderr: 'kex_exchange_identification: read: Connection reset by peer',
        });
      }
      if (attempts < 3) {
        return { stdout: '', stderr: '' };
      }
      return { stdout: 'Win32NT\r\n', stderr: '' };
    };
    const detected = await detectRemotePlatform(
      { target: 'win', source: 'ssh-config' },
      { exec: transientExec, retryDelaysMs: [1, 1] },
    );
    expect(detected).toBe('win32');
    expect(attempts).toBe(3);

    // 2. 认证失败立即中止，不浪费重试
    const authExec = vi.fn<PlatformProbeExecFn>(async () => {
      throw Object.assign(new Error('Permission denied (publickey)'), {
        code: 255,
        stderr: 'Permission denied (publickey).',
      });
    });
    await expect(
      detectRemotePlatform({ target: 'win', source: 'ssh-config' }, { exec: authExec, retryDelaysMs: [1, 1] }),
    ).rejects.toThrow(/认证失败/);
    expect(authExec).toHaveBeenCalledTimes(1);
  });

  it('review-w3 #12：readLocalHostPackageSpec 从 package-lock.json 锁定精确 SDK 版本，不漂移到 latest', () => {
    const spec = readLocalHostPackageSpec();
    expect(spec.claudeSdkVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(spec.codexSdkVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(spec.claudeSdkVersion).not.toBe('latest');
    expect(spec.codexSdkVersion).not.toBe('latest');
  });

  it('review-w3 #14：前置 SSH/平台检测失败时不伪造 claude/codex 失败项（避免前端误弹登录提示）', async () => {
    const checks = await runRemoteChecks({
      id: 'bad-host',
      label: 'bad',
      target: 'bad-host.invalid',
      port: 1,
      source: 'manual',
    });
    expect(checks.some((c) => c.id === 'ssh' && !c.ok)).toBe(true);
    expect(checks.some((c) => c.id === 'claude')).toBe(false);
    expect(checks.some((c) => c.id === 'codex')).toBe(false);
  });

  it('findCodexBinary 兼容 vendor/<triple>/bin/codex(.exe)、旧版 codex/ 子目录与 vendor/* 回退扫描', () => {
    // 1. 当前工作区真实安装的 @openai/codex-<platform>-<arch>
    const realBin = findCodexBinary();
    expect(realBin).toBeTruthy();
    expect(existsSync(realBin!)).toBe(true);

    // 2. Windows x64: @openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe
    const winRoot = mkdtempSync(join(tmpdir(), 'triumvir-codex-win-'));
    tempDirs.push(winRoot);
    const winPkg = join(winRoot, 'node_modules', '@openai', 'codex-win32-x64');
    const winBin = join(winPkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
    mkdirSync(join(winPkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin'), { recursive: true });
    writeFileSync(join(winPkg, 'package.json'), '{"name":"@openai/codex-win32-x64"}', 'utf8');
    writeFileSync(winBin, '', 'utf8');
    expect(findCodexBinary({ platform: 'win32', arch: 'x64', searchDirs: [winRoot] })).toBe(winBin);

    // 3. Linux x64 精确 musl 与非常规 triple 回退扫描 vendor/*/bin/codex
    const linuxRoot = mkdtempSync(join(tmpdir(), 'triumvir-codex-linux-'));
    tempDirs.push(linuxRoot);
    const linuxPkg = join(linuxRoot, 'node_modules', '@openai', 'codex-linux-x64');
    const linuxFallbackBin = join(linuxPkg, 'vendor', 'x86_64-unknown-linux-gnu', 'bin', 'codex');
    mkdirSync(join(linuxPkg, 'vendor', 'x86_64-unknown-linux-gnu', 'bin'), { recursive: true });
    writeFileSync(join(linuxPkg, 'package.json'), '{"name":"@openai/codex-linux-x64"}', 'utf8');
    writeFileSync(linuxFallbackBin, '', 'utf8');
    expect(findCodexBinary({ platform: 'linux', arch: 'x64', searchDirs: [linuxRoot] })).toBe(linuxFallbackBin);

    // 4. 旧版布局 vendor/<triple>/codex/codex.exe 仍兼容
    const legacyRoot = mkdtempSync(join(tmpdir(), 'triumvir-codex-legacy-'));
    tempDirs.push(legacyRoot);
    const legacyPkg = join(legacyRoot, 'node_modules', '@openai', 'codex-sdk');
    const legacyBin = join(legacyPkg, 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe');
    mkdirSync(join(legacyPkg, 'vendor', 'x86_64-pc-windows-msvc', 'codex'), { recursive: true });
    writeFileSync(join(legacyPkg, 'package.json'), '{"name":"@openai/codex-sdk"}', 'utf8');
    writeFileSync(legacyBin, '', 'utf8');
    expect(findCodexBinary({ platform: 'win32', arch: 'x64', searchDirs: [legacyRoot] })).toBe(legacyBin);
  });

  it('buildWindowsWmiLaunchScript 使用 WMI Win32_Process.Create 且 ShowWindow=0 脱离 OpenSSH Job Object', () => {
    const script = buildWindowsWmiLaunchScript(
      'C:\\Program Files\\nodejs\\node.exe',
      ['D:\\triumvir-host\\0.1.0\\host.cjs', 'daemon', '--dir', 'D:\\triumvir-host', '--endpoint', '\\\\.\\pipe\\triumvir-smoke-1'],
      'D:\\triumvir-host',
    );
    expect(script).toContain("Win32_ProcessStartup");
    expect(script).toContain('$si.ShowWindow = 0');
    expect(script).toContain("([wmiclass]'Win32_Process').Create(");
    expect(script).toContain('"C:\\Program Files\\nodejs\\node.exe"');
    expect(script).toContain('\\\\.\\pipe\\triumvir-smoke-1');
    expect(script).toContain('if ($r.ReturnValue -ne 0)');
  });
});
