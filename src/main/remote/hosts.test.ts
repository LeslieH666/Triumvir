import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteStatus, RunSummary } from '@shared/types';
import { ContextStore } from '../context/store';
import { SettingsStore } from '../settings';
import { WorkflowEngine } from '../workflow/engine';
import type { RemoteConnection } from './connection';
import {
  buildPosixUninstallScript,
  buildWindowsUninstallScript,
  uninstallHost,
  validateUninstallTargetDir,
  WINDOWS_PS_STDIN_COMMAND,
  type RemoteEnvInfo,
  type StdinExecFn,
} from './deploy';
import {
  assertStrictBoolean,
  assertValidHostId,
  RemoteHostRegistry,
  validateAddManualInput,
  validateRemoteHostPatch,
} from './hosts';
import { RemoteManager } from './manager';
import { parseSshConfig } from './sshArgs';

function runPosixScript(script: string, homeDir: string): { ok: boolean; code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('/bin/sh', ['-s'], {
      input: script + '\n',
      encoding: 'utf8',
      env: { ...process.env, HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      ok: false,
      code: e.status ?? 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    };
  }
}

function makeFakeConnection(hostId: string): {
  conn: RemoteConnection;
  emitter: EventEmitter;
  disconnected: () => boolean;
} {
  const emitter = new EventEmitter();
  let isDisc = false;
  const fake = Object.assign(emitter, {
    hostId,
    platform: 'linux' as const,
    hostVersion: '0.1.0-old',
    isConnected: true,
    status: {
      hostId,
      state: 'connected' as const,
      platform: 'linux' as const,
      hostVersion: '0.1.0-old',
      fingerprint: 'SHA256:oldfp',
    },
    disconnect() {
      isDisc = true;
      this.isConnected = false;
      // 模拟旧连接在断开时触发含旧元数据的状态回调
      emitter.emit('status', {
        hostId,
        state: 'disconnected',
        platform: 'linux',
        hostVersion: '0.1.0-old',
        fingerprint: 'SHA256:oldfp',
      });
    },
    detach() {
      isDisc = true;
      this.isConnected = false;
    },
  });
  return {
    conn: fake as unknown as RemoteConnection,
    emitter,
    disconnected: () => isDisc,
  };
}

describe('P1 元数据：SettingsStore + RemoteHostRegistry 绑定、manual 优先、保留字 local 与编辑/隐藏', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'triumvir-hosts-test-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('SettingsStore.upsertRemoteHost 保留 hidden / lastConnectedAt / hostVersion 并拒绝保留字 local', () => {
    const dir = makeTempDir();
    const settingsFile = join(dir, 'settings.json');
    const store = new SettingsStore(settingsFile);

    expect(() =>
      store.upsertRemoteHost({ id: 'local', label: 'local', target: 'local', source: 'manual' }),
    ).toThrow(/local/);
    expect(() =>
      store.upsertRemoteHost({ id: 'LOCAL', label: 'LOCAL', target: 'u@10.0.0.1', source: 'manual' }),
    ).toThrow(/local/);

    store.upsertRemoteHost({
      id: 'devbox',
      label: '研发机',
      target: 'devbox',
      source: 'ssh-config',
      platform: 'linux',
      fingerprint: 'SHA256:abc123',
      hidden: true,
      lastConnectedAt: 1700000000000,
      hostVersion: '0.1.0-deadbeef',
    });

    const reloaded = new SettingsStore(settingsFile);
    expect(reloaded.remoteHosts()).toEqual([
      {
        id: 'devbox',
        label: '研发机',
        target: 'devbox',
        source: 'ssh-config',
        platform: 'linux',
        fingerprint: 'SHA256:abc123',
        hidden: true,
        lastConnectedAt: 1700000000000,
        hostVersion: '0.1.0-deadbeef',
      },
    ]);

    reloaded.upsertRemoteHost({
      id: 'devbox',
      label: '研发机',
      target: 'devbox',
      source: 'ssh-config',
      platform: 'linux',
      fingerprint: 'SHA256:abc123',
      hidden: false,
      lastConnectedAt: 1700000000000,
    });
    const afterClear = new SettingsStore(settingsFile).remoteHosts()[0];
    expect(afterClear.hidden).toBeUndefined();
    expect(afterClear.hostVersion).toBeUndefined();
    expect(afterClear.lastConnectedAt).toBe(1700000000000);
  });

  it('ssh-config 目标（HostName/Port）变更时，list 丢弃 fingerprint / platform / hostVersion，保留 label 和 hidden', () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, 'Host devbox\n  HostName 10.0.0.5\n  User alice\n  Port 2200\n', 'utf8');
    const reg = new RemoteHostRegistry(settings, sshConfig);

    reg.update('devbox', { label: '公司开发机' });
    reg.setHidden('devbox', true);
    reg.updateMeta('devbox', {
      platform: 'linux',
      fingerprint: 'SHA256:fp-old',
      hostVersion: '0.1.0-aaaa1111',
      lastConnectedAt: 1700000000000,
    });

    // 目标未变：完整保留
    const before = reg.get('devbox')!;
    expect(before.label).toBe('公司开发机');
    expect(before.hidden).toBe(true);
    expect(before.fingerprint).toBe('SHA256:fp-old');
    expect(before.platform).toBe('linux');
    expect(before.hostVersion).toBe('0.1.0-aaaa1111');

    // 修改 ~/.ssh/config 中 HostName 指向另一台机器
    writeFileSync(sshConfig, 'Host devbox\n  HostName 10.0.0.99\n  User alice\n  Port 2200\n', 'utf8');
    const after = reg.get('devbox')!;
    expect(after.label).toBe('公司开发机');
    expect(after.hidden).toBe(true);
    expect(after.fingerprint).toBeUndefined();
    expect(after.platform).toBeUndefined();
    expect(after.hostVersion).toBeUndefined();
  });

  it('id 冲突时已存在的 manual 设备优先（跳过同名 ssh-config），且 local 保留字在任何来源都不可使用', () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, '', 'utf8');
    const reg = new RemoteHostRegistry(settings, sshConfig);

    // 1. 先添加名为 devbox 的 manual 设备，再在 ssh_config 出现同名 Host devbox
    const manual = reg.addManual({ label: 'devbox', target: 'alice@10.0.0.2', port: 2222 });
    expect(manual.id).toBe('devbox');

    writeFileSync(
      sshConfig,
      'Host local\n  HostName 127.0.0.1\n\nHost LOCAL\n  HostName 127.0.0.2\n\nHost devbox\n  HostName 10.0.0.9\n\nHost box2\n  HostName 10.0.0.10\n',
      'utf8',
    );
    const list = reg.list();
    expect(list.map((h) => h.id)).toEqual(['box2', 'devbox']);
    expect(list.find((h) => h.id === 'devbox')?.source).toBe('manual');
    expect(list.find((h) => h.id === 'devbox')?.target).toBe('alice@10.0.0.2');
    expect(list.some((h) => h.id.toLowerCase() === 'local')).toBe(false);

    // 2. parseSshConfig 直接过滤 Host local
    expect(parseSshConfig('Host local\n  HostName 1.2.3.4\nHost ok\n  HostName 5.6.7.8\n').map((h) => h.id)).toEqual([
      'ok',
    ]);

    // 3. 手动添加 label='local' 不会分配 id='local'
    const manualLocalLabel = reg.addManual({ label: 'local', target: 'bob@10.0.0.3' });
    expect(manualLocalLabel.id.toLowerCase()).not.toBe('local');
  });

  it('RemoteHostRegistry.update 支持手动设备编辑 target/port（含 port:null）并清除过期连接元数据，ssh-config 仅允许改名与隐藏', () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, 'Host devbox\n  HostName 10.0.0.5\n  Port 2200\n', 'utf8');
    const reg = new RemoteHostRegistry(settings, sshConfig);

    const added = reg.addManual({ label: '测试机', target: 'alice@192.168.1.10', port: 2222 });
    reg.updateMeta(added.id, {
      platform: 'linux',
      fingerprint: 'SHA256:oldfp',
      hostVersion: '0.1.0-11111111',
      lastConnectedAt: 1700000001000,
    });
    reg.setPendingTrust({
      hostId: added.id,
      target: added.target,
      port: added.port,
      fingerprint: 'SHA256:pending',
      keyLine: '192.168.1.10 ssh-ed25519 AAAA',
      resolved: { hostname: '192.168.1.10', port: 2222, knownHostsEntry: '[192.168.1.10]:2222', knownHostsFiles: [] },
      createdAt: Date.now(),
    });

    const renamed = reg.update(added.id, { label: '主测试机' });
    expect(renamed.id).toBe(added.id);
    expect(renamed.fingerprint).toBe('SHA256:oldfp');
    expect(reg.getPendingTrust(added.id)).toBeDefined();

    const changed = reg.update(added.id, { target: 'bob@192.168.1.20', port: null });
    expect(changed.id).toBe(added.id);
    expect(changed.target).toBe('bob@192.168.1.20');
    expect(changed.port).toBeUndefined();
    expect(changed.platform).toBeUndefined();
    expect(changed.fingerprint).toBeUndefined();
    expect(changed.hostVersion).toBeUndefined();
    expect(reg.getPendingTrust(added.id)).toBeUndefined();

    expect(() => reg.update('devbox', { target: 'other' })).toThrow(/SSH 配置/);
    expect(() => reg.update('devbox', { port: 2222 })).toThrow(/SSH 配置/);
    expect(() => reg.remove('devbox')).toThrow(/隐藏/);
    expect(() => reg.setHidden(added.id, true)).toThrow(/不支持隐藏/);
  });
});

describe('P2 IPC 校验：运行时参数严格校验', () => {
  it('校验 hostId、patch 对象与白名单、label/target 字符串、port 范围或 null、hidden 严格布尔值', () => {
    // hostId
    expect(assertValidHostId('devbox')).toBe('devbox');
    for (const bad of ['', '   ', null, undefined, 123, {}, []]) {
      expect(() => assertValidHostId(bad)).toThrow(/hostId/);
    }

    // hidden 严格布尔
    expect(assertStrictBoolean(true)).toBe(true);
    expect(assertStrictBoolean(false)).toBe(false);
    for (const bad of ['false', 'true', 0, 1, null, undefined, {}]) {
      expect(() => assertStrictBoolean(bad)).toThrow(/布尔/);
    }

    // patch 对象 + 白名单 + 字段类型
    expect(validateRemoteHostPatch({ label: 'A', target: 'u@1.2.3.4', port: 22 })).toEqual({
      label: 'A',
      target: 'u@1.2.3.4',
      port: 22,
    });
    expect(validateRemoteHostPatch({ port: null })).toEqual({ port: null });
    for (const bad of [
      null,
      undefined,
      'str',
      123,
      [],
      { id: 'hijack' },
      { source: 'manual' },
      { hidden: true },
      { label: 123 },
      { target: null },
      { port: 0 },
      { port: 65536 },
      { port: 22.5 },
      { port: '22' },
    ]) {
      expect(() => validateRemoteHostPatch(bad)).toThrow();
    }

    // addHost 入参校验
    expect(validateAddManualInput({ label: 'x', target: 'u@1.2.3.4', port: 22 })).toEqual({
      label: 'x',
      target: 'u@1.2.3.4',
      port: 22,
    });
    expect(() => validateAddManualInput(null)).toThrow();
    expect(() => validateAddManualInput({ label: 1, target: 'u@1.2.3.4' })).toThrow();
    expect(() => validateAddManualInput({ label: 'a', target: 'u@1.2.3.4', extra: 1 })).toThrow();
  });
});

describe('P1 并发 / P1 旧连接 / P2 隐藏语义：RemoteManager 与 WorkflowEngine 协同', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'triumvir-mgr-test-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  const makeRun = (overrides: Partial<RunSummary> & { id: string }): RunSummary => ({
    kind: 'chat',
    title: overrides.id,
    workflowName: '对话任务',
    status: 'done',
    startedAt: 1000,
    updatedAt: 1000,
    agents: ['claude'],
    ...overrides,
  });

  it('usage 合并 runs store 与 engine 内存中尚未落盘的新建轮次，去重并限 10 个工作区', () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, 'Host win\n  HostName 192.168.5.10\n', 'utf8');

    const runs: RunSummary[] = [
      makeRun({ id: 'local-1', host: 'local', workspace: '/Users/me/local', updatedAt: 9999, status: 'running' }),
      ...Array.from({ length: 12 }, (_, i) =>
        makeRun({
          id: `r-${i}`,
          host: 'win',
          workspace: `ssh://win/D:/proj-${i}`,
          updatedAt: 1000 + i * 10,
          status: i === 11 ? 'running' : 'done',
        }),
      ),
      makeRun({ id: 'r-dup', host: 'win', workspace: 'ssh://win/d:/proj-11', updatedAt: 5000 }),
    ];

    const mgr = new RemoteManager({
      settings,
      sshConfigPath: sshConfig,
      getLocalMcpPort: () => 0,
      listRuns: () => runs,
      activeRunIdsForHost: (h) => (h === 'win' ? ['in-memory-turn-1'] : []),
    });

    const usage = mgr.usage('win');
    expect(usage.runs).toBe(13);
    expect(usage.activeRuns).toBe(2); // r-11 + in-memory-turn-1
    expect(usage.workspaces).toHaveLength(10);
    expect(usage.workspaces[0]).toBe('D:/proj-11');
  });

  it('P1 并发：每设备互斥锁串行化操作；卸载期间设置 uninstalling 标记，engine 拒绝在该设备启动新轮次', async () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, 'Host devbox\n  HostName 10.0.0.8\n', 'utf8');

    const order: string[] = [];
    let releaseUninstall!: () => void;
    const uninstallStarted = new Promise<void>((resolve) => {
      releaseUninstall = resolve;
    });
    let allowFinish!: () => void;
    const uninstallGate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    const mgr = new RemoteManager({
      settings,
      sshConfigPath: sshConfig,
      getLocalMcpPort: () => 0,
      resolveSshTargetImpl: async () => ({
        hostname: '10.0.0.8',
        port: 22,
        knownHostsEntry: '10.0.0.8',
        knownHostsFiles: [],
      }),
      isHostKnownImpl: async () => true,
      uninstallHostImpl: async () => {
        order.push('uninstall:start');
        releaseUninstall();
        await uninstallGate;
        order.push('uninstall:end');
        return { hostDir: '/home/u/.triumvir-host', platform: 'linux' };
      },
    });

    const store = new ContextStore(join(dir, 'context.json'));
    const engine = new WorkflowEngine(store, () => 'http://127.0.0.1:0/mcp/tok', () => null, {
      model: async () => ({}),
      permissionMode: () => 'auto',
      roles: () => ({ mode: 'auto', manual: { frontend: 'claude', backend: 'codex', review: 'antigravity' } }),
      projectRoles: () => undefined,
      setProjectRoles: () => {},
      contextFor: () => store,
      projectContextFor: () => store,
      dropContext: () => {},
      leadMcpUrl: () => 'http://127.0.0.1:0/mcp/lead',
      teamMcpUrl: () => 'http://127.0.0.1:0/mcp/team',
      taskMcpUrl: () => 'http://127.0.0.1:0/mcp/task',
      readOnlyMcpUrl: () => 'http://127.0.0.1:0/mcp/ro',
      registerTeam: () => {},
      unregisterTeam: () => {},
      availability: async () => ({
        claude: { agent: 'claude', state: 'ready' },
        codex: { agent: 'codex', state: 'ready' },
        antigravity: { agent: 'antigravity', state: 'ready' },
      }),
      quota: async () => ({
        claude: { agent: 'claude', ok: true, fetchedAt: 0 },
        codex: { agent: 'codex', ok: true, fetchedAt: 0 },
        antigravity: { agent: 'antigravity', ok: true, fetchedAt: 0 },
      }),
      isHostUninstalling: (hostId) => mgr.isUninstalling(hostId),
    });

    const uninstallPromise = mgr.uninstall('devbox');
    await uninstallStarted;
    expect(mgr.isUninstalling('devbox')).toBe(true);

    // 卸载期间 engine 拒绝在 devbox 上开启新轮次
    await expect(engine.startChat('ssh://devbox/home/u/proj', '你好')).rejects.toThrow('该设备正在卸载远程组件');

    // 卸载期间并发的 updateHost 排队等待设备互斥锁，在 uninstall 完成后才执行
    const updatePromise = mgr.updateHost('devbox', { label: '改名后' }).then((h) => {
      order.push('updateHost:done');
      return h;
    });

    // 等微任务验证 updateHost 尚未抢跑
    await Promise.resolve();
    expect(order).toEqual(['uninstall:start']);

    allowFinish();
    await uninstallPromise;
    await updatePromise;
    expect(mgr.isUninstalling('devbox')).toBe(false);
    expect(order).toEqual(['uninstall:start', 'uninstall:end', 'updateHost:done']);
  });

  it('P1 旧连接：改地址/隐藏/删除/卸载断开主连接与 dedicated 连接、屏蔽旧代次状态、最终仅推一次干净 disconnected', async () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, 'Host devbox\n  HostName 10.0.0.8\n', 'utf8');

    const mgr = new RemoteManager({
      settings,
      sshConfigPath: sshConfig,
      getLocalMcpPort: () => 0,
    });

    const events: RemoteStatus[] = [];
    mgr.on('status', (st) => events.push(st));

    const manual = mgr.addHost({ label: '手动机', target: 'u@10.0.0.2', port: 2222 });
    mgr.registry.updateMeta(manual.id, { platform: 'linux', fingerprint: 'SHA256:oldfp', hostVersion: '0.1.0-old' });

    // 注入一条主连接 + 一条 dedicated 连接，并模拟旧连接监听
    const mainFake = makeFakeConnection(manual.id);
    const sideFake = makeFakeConnection(manual.id);
    (mgr as unknown as { connections: Map<string, RemoteConnection> }).connections.set(manual.id, mainFake.conn);
    mgr.trackDedicatedConnection(manual.id, sideFake.conn);

    // 仅改 label 不触发断开
    await mgr.updateHost(manual.id, { label: '新名字' });
    expect(events).toHaveLength(0);
    expect(mainFake.disconnected()).toBe(false);
    expect(sideFake.disconnected()).toBe(false);

    // 改 target：同时断开主连接与 dedicated 连接，并推送一次不含旧 fingerprint/hostVersion 的 disconnected
    await mgr.updateHost(manual.id, { target: 'u@10.0.0.3' });
    expect(mainFake.disconnected()).toBe(true);
    expect(sideFake.disconnected()).toBe(true);
    expect(events).toEqual([{ hostId: manual.id, state: 'disconnected' }]);
    expect(events[0].fingerprint).toBeUndefined();
    expect(events[0].hostVersion).toBeUndefined();

    // removeHost 先断开并删除；ssh-config 设备 removeHost 抛错且不触发断开
    await mgr.removeHost(manual.id);
    expect(mgr.getHost(manual.id)).toBeUndefined();
    expect(events).toHaveLength(2);
    await expect(mgr.removeHost('devbox')).rejects.toThrow(/隐藏/);
    expect(events).toHaveLength(2);

    // ssh-config 设备隐藏时断开 dedicated 连接并推干净 disconnected
    const devSide = makeFakeConnection('devbox');
    mgr.trackDedicatedConnection('devbox', devSide.conn);
    await mgr.setHidden('devbox', true);
    expect(devSide.disconnected()).toBe(true);
    expect(events[2]).toEqual({ hostId: 'devbox', state: 'disconnected' });

    // 旧代次连接在断开后即使再发 status 事件也不会穿透推送
    const beforeCount = events.length;
    mainFake.emitter.emit('status', {
      hostId: manual.id,
      state: 'connected',
      hostVersion: '0.1.0-old',
      fingerprint: 'SHA256:oldfp',
    });
    expect(events).toHaveLength(beforeCount);
  });

  it('P2 隐藏语义：主进程对 hidden 设备拒绝 connect / connectToEndpoint / trust / check / openTerminal', async () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(join(dir, 'settings.json'));
    const sshConfig = join(dir, 'ssh_config');
    writeFileSync(sshConfig, 'Host devbox\n  HostName 10.0.0.8\n', 'utf8');

    const mgr = new RemoteManager({
      settings,
      sshConfigPath: sshConfig,
      getLocalMcpPort: () => 0,
    });

    await mgr.setHidden('devbox', true);
    await expect(mgr.connect('devbox')).rejects.toThrow('该设备已隐藏，请先取消隐藏');
    await expect(mgr.connectToEndpoint('devbox', '/tmp/a.sock')).rejects.toThrow('该设备已隐藏，请先取消隐藏');
    await expect(mgr.trust('devbox', 'SHA256:abc')).rejects.toThrow('该设备已隐藏，请先取消隐藏');
    await expect(mgr.check('devbox')).rejects.toThrow('该设备已隐藏，请先取消隐藏');
    await expect(mgr.openTerminal('devbox')).rejects.toThrow('该设备已隐藏，请先取消隐藏');
  });
});

describe('P0-1 / P0-2 / P1 进程 / P1 Windows 引号与 stdin：远程卸载安全护栏与实机脚本执行', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'triumvir-uninstall-test-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('路径基础校验：拒绝根/盘符根/系统目录/home/上级目录/越界/通配符/未展开变量', () => {
    expect(
      validateUninstallTargetDir({
        targetDir: '/home/alice/.triumvir-host',
        platform: 'linux',
        homeDir: '/home/alice',
      }),
    ).toBe('/home/alice/.triumvir-host');
    expect(
      validateUninstallTargetDir({
        targetDir: 'D:\\triumvir-host\\',
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice',
        customHostDir: 'D:\\triumvir-host',
      }),
    ).toBe('D:\\triumvir-host');

    for (const bad of [
      { platform: 'linux' as const, targetDir: '/', homeDir: '/home/alice' },
      { platform: 'linux' as const, targetDir: '/home/alice', homeDir: '/home/alice', customHostDir: '/home/alice' },
      { platform: 'linux' as const, targetDir: '/.triumvir-host', homeDir: '/home/alice' },
      { platform: 'linux' as const, targetDir: '~/.triumvir-host', homeDir: '/home/alice' },
      { platform: 'linux' as const, targetDir: '/home/alice/.triumvir-host/..', homeDir: '/home/alice' },
      { platform: 'linux' as const, targetDir: '/home/alice/projects', homeDir: '/home/alice' },
      { platform: 'win32' as const, targetDir: 'C:\\', homeDir: 'C:\\Users\\Alice', customHostDir: 'C:\\' },
      { platform: 'win32' as const, targetDir: 'C:\\Windows', homeDir: 'C:\\Users\\Alice', customHostDir: 'C:\\Windows' },
      { platform: 'win32' as const, targetDir: 'C:\\Users\\Alice', homeDir: 'C:\\Users\\Alice', customHostDir: 'C:\\Users\\Alice' },
      { platform: 'win32' as const, targetDir: '%USERPROFILE%\\.triumvir-host', homeDir: 'C:\\Users\\Alice' },
      { platform: 'win32' as const, targetDir: '\\\\server\\share\\.triumvir-host', homeDir: 'C:\\Users\\Alice' },
    ]) {
      expect(() => validateUninstallTargetDir(bad)).toThrow(/拒绝卸载/);
    }
  });

  it('P0-1 POSIX 实测：无安装标识拒绝删除（含自定义目录）；仅有已知条目时清理并 rmdir；有未知条目时只删已知条目并保留目录', () => {
    const fakeHome = realpathSync(makeTempDir());

    // 1. 无安装标识（自定义 TRIUMVIR_HOST_DIR 误指项目目录）-> 拒绝删除，文件全保留
    const fakeWorkspace = join(fakeHome, 'my-project');
    mkdirSync(fakeWorkspace, { recursive: true });
    writeFileSync(join(fakeWorkspace, 'index.ts'), 'export const x = 1;', 'utf8');
    const noMarkerScript = buildPosixUninstallScript({
      hostDir: fakeWorkspace,
      homeDir: fakeHome,
      customHostDir: fakeWorkspace,
    });
    const r1 = runPosixScript(noMarkerScript, fakeHome);
    expect(r1.ok).toBe(false);
    expect(r1.stderr).toContain('该目录不像 Triumvir 远程组件安装目录，已停止卸载');
    expect(existsSync(join(fakeWorkspace, 'index.ts'))).toBe(true);

    // 2. 合法安装目录（无未知条目）-> 全部已知条目删除并 rmdir 根目录
    const cleanHost = join(fakeHome, '.triumvir-host');
    mkdirSync(join(cleanHost, 'daemons'), { recursive: true });
    mkdirSync(join(cleanHost, '0.1.0-deadbeef'), { recursive: true });
    mkdirSync(join(cleanHost, 'cache', 'npm'), { recursive: true });
    mkdirSync(join(cleanHost, 'tokens'), { recursive: true });
    mkdirSync(join(cleanHost, 'locks'), { recursive: true });
    writeFileSync(join(cleanHost, 'current.json'), '{"version":"0.1.0-deadbeef"}', 'utf8');
    writeFileSync(join(cleanHost, '0.1.0-deadbeef', 'host.cjs'), '// bundle', 'utf8');
    writeFileSync(join(cleanHost, 'd-123456.sock'), '', 'utf8');
    const cleanScript = buildPosixUninstallScript({ hostDir: cleanHost, homeDir: fakeHome });
    const r2 = runPosixScript(cleanScript, fakeHome);
    expect(r2.ok).toBe(true);
    expect(existsSync(cleanHost)).toBe(false);

    // 3. 合法安装目录混放了未知文件 -> 仅删已知条目，保留未知文件与根目录并报错提示
    const mixedHost = join(fakeHome, 'mixed.triumvir-host');
    mkdirSync(join(mixedHost, 'daemons'), { recursive: true });
    mkdirSync(join(mixedHost, '0.1.0-abc'), { recursive: true });
    writeFileSync(join(mixedHost, '0.1.0-abc', 'host.cjs'), '// bundle', 'utf8');
    writeFileSync(join(mixedHost, 'current.json'), '{"version":"0.1.0-abc"}', 'utf8');
    writeFileSync(join(mixedHost, 'user-notes.txt'), 'do not delete', 'utf8');
    const mixedScript = buildPosixUninstallScript({ hostDir: mixedHost, homeDir: fakeHome });
    const r3 = runPosixScript(mixedScript, fakeHome);
    expect(r3.ok).toBe(false);
    expect(r3.stderr).toContain('未知内容');
    expect(r3.stderr).toContain('user-notes.txt');
    expect(existsSync(join(mixedHost, 'current.json'))).toBe(false);
    expect(existsSync(join(mixedHost, '0.1.0-abc'))).toBe(false);
    expect(existsSync(join(mixedHost, 'user-notes.txt'))).toBe(true);
  });

  it('P0-2 POSIX 实测：目标本身是符号链接只删链接不进入；祖先链接转向非法目录时拒绝；子链接不跟随', () => {
    const fakeHome = realpathSync(makeTempDir());

    // 1. 目标本身是符号链接 -> 仅删除链接本身，外部目录与文件完好无损
    const realTarget = join(fakeHome, 'real-data');
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(join(realTarget, 'current.json'), '{}', 'utf8');
    writeFileSync(join(realTarget, 'precious.txt'), 'keep', 'utf8');
    const linkTarget = join(fakeHome, '.triumvir-host');
    symlinkSync(realTarget, linkTarget);
    const r1 = runPosixScript(buildPosixUninstallScript({ hostDir: linkTarget, homeDir: fakeHome }), fakeHome);
    expect(r1.ok).toBe(true);
    expect(existsSync(linkTarget)).toBe(false);
    expect(existsSync(join(realTarget, 'precious.txt'))).toBe(true);

    // 2. 已知子目录内存在指向外部目录的符号链接 -> 仅移除子链接，不跟随删除外部目录内容
    const externalDir = join(fakeHome, 'external-important');
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, 'secret.txt'), 'safe', 'utf8');

    const hostDir = join(fakeHome, 'safe.triumvir-host');
    mkdirSync(join(hostDir, 'cache'), { recursive: true });
    mkdirSync(join(hostDir, 'daemons'), { recursive: true });
    symlinkSync(externalDir, join(hostDir, 'cache', 'escape-link'));
    const r2 = runPosixScript(buildPosixUninstallScript({ hostDir, homeDir: fakeHome }), fakeHome);
    expect(r2.ok).toBe(true);
    expect(existsSync(hostDir)).toBe(false);
    expect(existsSync(join(externalDir, 'secret.txt'))).toBe(true);

    // 3. 祖先路径包含符号链接且解析后的物理路径指向主目录（或非法目录）-> 物理路径重校验拒绝删除
    const outerRoot = realpathSync(makeTempDir());
    const nestedHome = join(outerRoot, 'home-dir');
    mkdirSync(nestedHome, { recursive: true });
    writeFileSync(join(nestedHome, 'current.json'), '{}', 'utf8');
    const aliasDir = join(outerRoot, 'alias-parent');
    mkdirSync(aliasDir, { recursive: true });
    // 在 alias-parent 下建一个子目录再通过祖先链接映射：将 link-home -> outerRoot，目标指向 link-home/home-dir（解析物理路径等于 nestedHome）
    const linkParent = join(outerRoot, 'link-home');
    symlinkSync(outerRoot, linkParent);
    const viaAncestor = join(linkParent, 'home-dir');
    const r3 = runPosixScript(
      buildPosixUninstallScript({
        hostDir: viaAncestor,
        homeDir: nestedHome,
        customHostDir: viaAncestor,
      }),
      nestedHome,
    );
    expect(r3.ok).toBe(false);
    expect(r3.stderr).toContain('不能指向主目录');
    expect(existsSync(join(nestedHome, 'current.json'))).toBe(true);
  });

  it('P1 进程 POSIX 实测：仅当命令行包含完整 <physTarget>/<ver>/host.cjs 路径才允许强杀，绝不误杀其他进程', async () => {
    const fakeHome = realpathSync(makeTempDir());
    const hostDir = join(fakeHome, 'proc.triumvir-host');
    mkdirSync(join(hostDir, 'daemons'), { recursive: true });
    mkdirSync(join(hostDir, '0.1.0-test'), { recursive: true });
    const hostScript = join(hostDir, '0.1.0-test', 'host.cjs');
    // 真实脚本：stop 子命令直接退出，daemon 模式常驻等待信号
    writeFileSync(
      hostScript,
      'if (process.argv[2] === "stop") process.exit(0); setInterval(() => {}, 10000);',
      'utf8',
    );

    // 1. 启动不相关的 node 进程（命令行不含该安装目录的 host.cjs），伪造 PID 写入元数据 -> 绝不误杀
    const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    // 2. 启动匹配完整 <physTarget>/<ver>/host.cjs 路径的进程 -> 允许停止并清理
    const matching = spawn(process.execPath, [hostScript, 'daemon'], { stdio: 'ignore' });
    const matchingExited = new Promise<void>((resolve) => {
      matching.once('exit', () => resolve());
    });
    try {
      writeFileSync(
        join(hostDir, 'daemons', 'unrelated.json'),
        JSON.stringify({ pid: unrelated.pid, version: '0.1.0-test' }),
        'utf8',
      );
      writeFileSync(
        join(hostDir, 'daemons', '0.1.0-test.json'),
        JSON.stringify({ pid: matching.pid, version: '0.1.0-test' }),
        'utf8',
      );
      const script = buildPosixUninstallScript({ hostDir, homeDir: fakeHome, nodeBin: process.execPath });
      expect(script).toContain('仍有运行中的远程组件进程');
      const res = runPosixScript(script, fakeHome);
      expect(res.ok).toBe(true);
      expect(existsSync(hostDir)).toBe(false);
      // 等待父进程事件循环回收已退出的 matching 子进程
      await Promise.race([matchingExited, new Promise((r) => setTimeout(r, 1000))]);
      // 不相关进程必须仍然存活
      expect(() => process.kill(unrelated.pid!, 0)).not.toThrow();
      // 匹配完整 host.cjs 路径的进程已被停止
      expect(matching.exitCode !== null || matching.signalCode !== null).toBe(true);
    } finally {
      try {
        unrelated.kill('SIGKILL');
      } catch {
        // 忽略
      }
      try {
        matching.kill('SIGKILL');
      } catch {
        // 忽略
      }
    }
  });

  it('P1 Windows 引号与 stdin：路径含排版引号走 UTF-8 Base64 JSON、无 cmd、通过短命令 stdin 传输', async () => {
    const trickyPath = 'C:\\Users\\O\u2019Brien\\\u2018dev\u2019\\.triumvir-host';
    const ps = buildWindowsUninstallScript({
      hostDir: trickyPath,
      homeDir: 'C:\\Users\\O\u2019Brien\\\u2018dev\u2019',
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    });

    // 路径未以明文字面量拼入脚本，而是经过 UTF-8 Base64 JSON 解码
    expect(ps).not.toContain(trickyPath);
    expect(ps).not.toContain('cmd /c');
    expect(ps).toContain('GetFinalPathNameByHandleW');
    expect(ps).toContain('[System.IO.Directory]::Delete');
    expect(ps).toContain('该目录不像 Triumvir 远程组件安装目录，已停止卸载');
    expect(ps).toContain('IndexOf($expectedScript');

    // 提取脚本中的 Base64 校验精确还原含排版引号的路径
    const b64Match = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(ps);
    expect(b64Match).not.toBeNull();
    const decoded = JSON.parse(Buffer.from(b64Match![1], 'base64').toString('utf8')) as { targetDir: string };
    expect(decoded.targetDir).toBe(trickyPath);

    // WINDOWS_PS_STDIN_COMMAND 长度固定且远小于 8191 字符限制
    expect(WINDOWS_PS_STDIN_COMMAND.length).toBeLessThan(800);

    // uninstallHost 通过 execStdin 发送固定短命令与完整脚本文本
    const execStdinMock = vi.fn<StdinExecFn>(async () => ({ stdout: '', stderr: '' }));
    const winEnv: RemoteEnvInfo = {
      platform: 'win32',
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      nodeVersion: 'v22.0.0',
      nodeMajor: 22,
      npmAvailable: true,
      homeDir: 'C:\\Users\\O\u2019Brien\\\u2018dev\u2019',
      hostDir: trickyPath,
    };
    await uninstallHost(
      { target: 'win', source: 'ssh-config' },
      {
        probeEnv: async () => winEnv,
        execStdin: execStdinMock,
      },
    );
    expect(execStdinMock).toHaveBeenCalledTimes(1);
    expect(execStdinMock.mock.calls[0][1]).toBe(WINDOWS_PS_STDIN_COMMAND);
    expect(execStdinMock.mock.calls[0][2]).toContain('GetFinalPathNameByHandleW');
  });
});
