import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RpcChannel,
  type AgentEventNotification,
  type HelloResult,
  type PermAskParams,
  type PermResolvedNotification,
  type ReplayResult,
  type WsListResult,
} from '../../host/rpc';
import { daemonTokenFileFor, HostDaemon } from '../../host/daemon';
import { DaemonState } from '../../host/eventBuffer';
import { normalizeRelSegments } from '../../host/workspaceOps';

function pathJoinTmp(prefix: string): string {
  return join(tmpdir(), prefix);
}

describe('triumvir-host daemon 安全隔离、固定 MCP 代理、owner 路由、多版本退位与工作区防护（contract-w3 / review-w3）', () => {
  const tempDirs: string[] = [];
  const daemons: HostDaemon[] = [];

  afterEach(async () => {
    delete process.env.TRIUMVIR_ENABLE_ECHO_AGENT;
    for (const d of daemons.splice(0)) {
      await d.shutdown();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function openClient(
    endpoint: string,
    auth?: { token: string; clientId?: string },
  ): Promise<{ ch: RpcChannel; close: () => void }> {
    const sock = connect(endpoint);
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    const ch = new RpcChannel(sock, sock);
    if (auth) {
      await ch.request('auth', auth);
    }
    return {
      ch,
      close: () => {
        ch.close();
        sock.destroy();
      },
    };
  }

  it('DaemonState 按递增 seq 缓存事件并支持 afterSeq 增量 replay', () => {
    const state = new DaemonState({ maxEventsPerRun: 100 });
    state.startRun('r1');
    const e1 = state.appendEvent('r1', { kind: 'session', sessionId: 's1' });
    const e2 = state.appendEvent('r1', { kind: 'text', text: 'part 1' });
    const e3 = state.appendEvent('r1', { kind: 'text', text: 'part 2' });
    expect([e1.seq, e2.seq, e3.seq]).toEqual([1, 2, 3]);

    const partial = state.replay('r1', 1);
    expect(partial.found).toBe(true);
    expect(partial.running).toBe(true);
    expect(partial.events.map((x) => x.seq)).toEqual([2, 3]);

    const endEv = state.finishRun('r1', { ok: true, output: 'done' });
    expect(endEv?.seq).toBe(4);

    const afterEnd = state.replay('r1', 2);
    expect(afterEnd.running).toBe(false);
    expect(afterEnd.finished).toEqual({ ok: true, output: 'done' });
    expect(afterEnd.events.map((x) => x.seq)).toEqual([3, 4]);
  });

  it('挂起权限请求超时自动拒绝并触发 onPermResolved，工作区写锁同 ownerId 可重入且跨进程互斥（review-w3 #8 #9 #10）', async () => {
    const hostDir = mkdtempSync(pathJoinTmp('triumvir-lock-host-'));
    const dir = mkdtempSync(pathJoinTmp('triumvir-lock-'));
    tempDirs.push(hostDir, dir);

    const resolvedCalls: PermResolvedNotification[] = [];
    const lockDir = join(hostDir, 'locks');
    const state1 = new DaemonState({
      permTimeoutMs: 60,
      lockDir,
      onPermResolved: (info) => {
        resolvedCalls.push(info);
      },
    });
    const state2 = new DaemonState({ permTimeoutMs: 60, lockDir });

    state1.startRun('run-a-lead', { workspaceRoot: dir, ownerId: 'run-a' });
    // 同 ownerId（子任务）可重入
    state1.startRun('run-a-task1', { workspaceRoot: dir, ownerId: 'run-a' });
    // 同实例不同 owner 互斥
    expect(() => state1.startRun('run-b-lead', { workspaceRoot: dir, ownerId: 'run-b' })).toThrow(/正在被其他任务占用/);
    // 跨 daemon 实例（模拟新旧版本共存）通过 locks/ 文件锁互斥
    expect(() => state2.acquireLock(dir, 'run-b')).toThrow(/正在被其他任务占用/);

    // 权限挂起在 replay 中可见，超时后自动返回 false 并触发 expired 回调
    const { params, promise } = state1.createPermission('run-a-lead', 'Bash', { command: 'rm -rf tmp' });
    expect(state1.replay('run-a-lead', 0).pendingPerms.map((p) => p.requestId)).toEqual([params.requestId]);
    expect(await promise).toBe(false);
    expect(resolvedCalls).toEqual([
      { runKey: 'run-a-lead', requestId: params.requestId, allow: false, expired: true },
    ]);

    // 两个同属 run-a 的任务都结束后释放锁，run-b（即使在另一 daemon 实例）可获取
    state1.finishRun('run-a-task1', { ok: true });
    expect(() => state2.acquireLock(dir, 'run-b')).toThrow(/正在被其他任务占用/);
    state1.finishRun('run-a-lead', { ok: true });
    expect(() => state2.acquireLock(dir, 'run-b')).not.toThrow();
    state2.releaseLockByRoot(dir, 'run-b');
  });

  it('review-w3 #2 #10 #15：IPC 强制认证、POSIX 0700/0600 权限、授权工作区边界、符号链接与 Windows 保留名阻断、__echo__ 守卫', async () => {
    const hostDir = mkdtempSync(pathJoinTmp('triumvir-sec-host-'));
    const wsDir = mkdtempSync(pathJoinTmp('triumvir-sec-ws-'));
    const outsideDir = mkdtempSync(pathJoinTmp('triumvir-sec-out-'));
    tempDirs.push(hostDir, wsDir, outsideDir);

    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\triumvir-sec-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : join(hostDir, 'd-sec.sock');

    const daemon = new HostDaemon({ hostDir, version: '0.2.0-sec', endpoint, idleExitMs: 60_000 });
    daemons.push(daemon);
    await daemon.start();

    // POSIX 目录 0700、token 文件与 socket 0600
    if (process.platform !== 'win32') {
      expect(statSync(hostDir).mode & 0o777).toBe(0o700);
      const tokenFile = daemonTokenFileFor(hostDir, endpoint);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      expect(statSync(endpoint).mode & 0o777).toBe(0o600);
    }

    // 未认证连接不能调用任何敏感 RPC
    const unauth = await openClient(endpoint);
    await expect(unauth.ch.request('hello', {})).rejects.toThrow(/未通过身份验证|Method not found/);
    await expect(unauth.ch.request('auth', { token: 'wrong-token' })).rejects.toThrow(/认证失败/);
    unauth.close();

    // 正确 token 认证后进入正常会话
    const c = await openClient(endpoint, { token: daemon.authToken, clientId: 'client-sec' });
    const hello = await c.ch.request<HelloResult>('hello', {});
    expect(hello.version).toBe('0.2.0-sec');
    expect(hello.mcpProxyPort).toBeGreaterThan(0);

    // 未授权工作区拒绝 ws.read / ws.write / ws.listRel
    await expect(c.ch.request('ws.read', { root: wsDir, rel: 'a.txt' })).rejects.toThrow(/未授权/);
    await expect(
      c.ch.request('ws.write', { root: wsDir, rel: 'a.txt', dataBase64: Buffer.from('x').toString('base64') }),
    ).rejects.toThrow(/未授权/);

    // 授权后正常读写，ws.listRel 严格受限于 root
    await c.ch.request('ws.authorize', { root: wsDir });
    await c.ch.request('ws.write', {
      root: wsDir,
      rel: 'sub/a.txt',
      dataBase64: Buffer.from('ok-data', 'utf8').toString('base64'),
    });
    const relList = await c.ch.request<WsListResult>('ws.listRel', { root: wsDir, rel: 'sub' });
    expect(relList.entries.some((e) => e.name === 'a.txt')).toBe(true);
    await expect(c.ch.request('ws.listRel', { root: wsDir, rel: '../' })).rejects.toThrow(/超出工作区范围|越界/);

    // Windows 保留设备名、非法字符与尾部点/空格均被拒绝（显式按 win32 规则验证）
    for (const badRel of ['CON', 'sub/NUL.txt', 'COM1', 'LPT9.log', 'a:b', 'bad ', 'bad.']) {
      expect(() => normalizeRelSegments(badRel, false, 'win32'), `should reject ${badRel}`).toThrow();
    }

    // 符号链接逃逸读写删全部阻断
    const secretFile = join(outsideDir, 'secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');
    if (process.platform !== 'win32') {
      symlinkSync(secretFile, join(wsDir, 'escape.txt'));
      symlinkSync(outsideDir, join(wsDir, 'escape-dir'));
      await expect(c.ch.request('ws.read', { root: wsDir, rel: 'escape.txt' })).rejects.toThrow(/符号链接|越界|ELOOP/);
      await expect(
        c.ch.request('ws.write', {
          root: wsDir,
          rel: 'escape-dir/pwn.txt',
          dataBase64: Buffer.from('pwn').toString('base64'),
        }),
      ).rejects.toThrow(/符号链接|越界/);
      await expect(c.ch.request('ws.remove', { root: wsDir, rel: 'escape.txt' })).rejects.toThrow(/符号链接|越界/);
    }

    // 未开启 TRIUMVIR_ENABLE_ECHO_AGENT=1 时 __echo__ 必须拒绝（直接发 end error）
    const echoErrPromise = new Promise<AgentEventNotification>((resolve) => {
      c.ch.onNotification<AgentEventNotification>('agent.event', (n) => {
        if (n.runKey === 'rk-no-echo' && n.event.kind === 'end') resolve(n);
      });
    });
    await c.ch.request('agent.run', {
      runKey: 'rk-no-echo',
      agent: 'claude',
      task: { prompt: 'hi', cwd: wsDir, model: '__echo__' },
      ctx: { mcpUrl: 'http://127.0.0.1:1/mcp/test', hasPermissionHandler: false },
    });
    const echoEnd = await echoErrPromise;
    expect(echoEnd.event.kind === 'end' && echoEnd.event.ok).toBe(false);
    expect(echoEnd.event.kind === 'end' && echoEnd.event.error).toContain('未启用');

    c.close();
  });

  it('review-w3 #5：daemon 固定回环 MCP 代理在 mcp.setUpstream 切换端口后保持 Agent 侧 URL 不变', async () => {
    const hostDir = mkdtempSync(pathJoinTmp('triumvir-mcpproxy-'));
    tempDirs.push(hostDir);
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\triumvir-proxy-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : join(hostDir, 'd-proxy.sock');

    const upstream1 = createHttpServer((_req, res) => res.end('from-upstream-1'));
    const upstream2 = createHttpServer((_req, res) => res.end('from-upstream-2'));
    await new Promise<void>((r) => upstream1.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => upstream2.listen(0, '127.0.0.1', r));
    const port1 = (upstream1.address() as { port: number }).port;
    const port2 = (upstream2.address() as { port: number }).port;

    const daemon = new HostDaemon({ hostDir, version: '0.2.0-proxy', endpoint, idleExitMs: 60_000 });
    daemons.push(daemon);
    await daemon.start();

    try {
      const c = await openClient(endpoint, { token: daemon.authToken, clientId: 'proxy-client' });
      const hello = await c.ch.request<HelloResult>('hello', {});
      const proxyPort = hello.mcpProxyPort!;
      expect(proxyPort).toBeGreaterThan(0);

      // 正向探测：无效端口直接失败
      await expect(c.ch.request('mcp.setUpstream', { port: 1 })).rejects.toThrow(/不可达/);

      // 绑定 upstream1 -> 通过固定 proxyPort 访问
      const set1 = await c.ch.request<{ ok: boolean; proxyPort: number; upstreamPort: number }>('mcp.setUpstream', {
        port: port1,
      });
      expect(set1).toEqual({ ok: true, proxyPort, upstreamPort: port1 });
      expect(await (await fetch(`http://127.0.0.1:${proxyPort}/mcp/tok`)).text()).toBe('from-upstream-1');

      // 模拟重连后 -R 换了新端口 upstream2 -> 同一 proxyPort 无缝切到 upstream2
      const set2 = await c.ch.request<{ ok: boolean; proxyPort: number; upstreamPort: number }>('mcp.setUpstream', {
        port: port2,
      });
      expect(set2).toEqual({ ok: true, proxyPort, upstreamPort: port2 });
      expect(await (await fetch(`http://127.0.0.1:${proxyPort}/mcp/tok`)).text()).toBe('from-upstream-2');

      c.close();
    } finally {
      await new Promise<void>((r) => upstream1.close(() => r()));
      await new Promise<void>((r) => upstream2.close(() => r()));
    }
  });

  it('review-w3 #8 #9：perm.ask 仅路由给 owner 客户端、重连 replay 接管权限，retire 退位后拒绝新任务但保留旧任务', async () => {
    process.env.TRIUMVIR_ENABLE_ECHO_AGENT = '1';
    const hostDir = mkdtempSync(pathJoinTmp('triumvir-daemon-'));
    const wsDir = mkdtempSync(pathJoinTmp('triumvir-ws-'));
    tempDirs.push(hostDir, wsDir);

    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\triumvir-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : join(hostDir, 'd-v1.sock');

    const daemon = new HostDaemon({ hostDir, version: '0.1.0-v1', endpoint, idleExitMs: 60_000 });
    daemons.push(daemon);
    await daemon.start();

    const owner = await openClient(endpoint, { token: daemon.authToken, clientId: 'client-owner' });
    const bystander = await openClient(endpoint, { token: daemon.authToken, clientId: 'client-other' });

    const bystanderPerms: PermAskParams[] = [];
    bystander.ch.onRequest<PermAskParams, { allow: boolean }>('perm.ask', (p) => {
      bystanderPerms.push(p);
      return { allow: false };
    });

    await owner.ch.request('ws.authorize', { root: wsDir });

    // 启动带 [SLEEP:200] 与 [ASK_PERM] 的 echo 任务，并在运行中途断开 owner
    const ownerEvents: AgentEventNotification[] = [];
    owner.ch.onNotification<AgentEventNotification>('agent.event', (ev) => ownerEvents.push(ev));
    await owner.ch.request('agent.run', {
      runKey: 'rk-replay',
      agent: 'claude',
      task: { prompt: '[SLEEP:200] [ASK_PERM] hello', cwd: wsDir, model: '__echo__' },
      ctx: { mcpUrl: 'http://127.0.0.1:1/mcp/test', hasPermissionHandler: true },
    });

    await new Promise((r) => setTimeout(r, 60));
    const lastSeqBeforeDrop = ownerEvents.at(-1)?.seq ?? 0;
    owner.close();

    // 模拟升级期间旧 daemon 退位：拒绝新 agent.run，但不杀死仍在运行的 rk-replay，且不误删未结束的 socket
    await daemon.retire();
    await expect(
      bystander.ch.request('agent.run', {
        runKey: 'rk-blocked',
        agent: 'claude',
        task: { prompt: 'new', cwd: wsDir, model: '__echo__' },
        ctx: { mcpUrl: 'http://127.0.0.1:1/mcp/test', hasPermissionHandler: false },
      }),
    ).rejects.toThrow(/退位|新版本/);

    // 等任务推进到挂起 perm.ask：bystander 绝不应收到 owner 的 perm.ask！
    await new Promise((r) => setTimeout(r, 220));
    expect(bystanderPerms).toHaveLength(0);

    // owner 以相同 clientId 重连并 replay -> 接管挂起权限并收到 perm.resolved
    const ownerReconnected = await openClient(endpoint, { token: daemon.authToken, clientId: 'client-owner' });
    const ownerPerms: PermAskParams[] = [];
    const resolvedNotes: PermResolvedNotification[] = [];
    ownerReconnected.ch.onRequest<PermAskParams, { allow: boolean }>('perm.ask', (p) => {
      ownerPerms.push(p);
      return { allow: true };
    });
    ownerReconnected.ch.onNotification<PermResolvedNotification>('perm.resolved', (n) => resolvedNotes.push(n));

    const liveAfterReconnect: AgentEventNotification[] = [];
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });
    ownerReconnected.ch.onNotification<AgentEventNotification>('agent.event', (ev) => {
      liveAfterReconnect.push(ev);
      if (ev.event.kind === 'end') resolveDone();
    });

    const rep = await ownerReconnected.ch.request<ReplayResult>('events.replay', {
      runKey: 'rk-replay',
      afterSeq: lastSeqBeforeDrop,
    });
    expect(rep.found).toBe(true);
    if (rep.running) await donePromise;

    const allEvents = [...ownerEvents, ...rep.events.map((e) => ({ runKey: 'rk-replay', ...e })), ...liveAfterReconnect];
    expect(ownerPerms).toHaveLength(1);
    expect(ownerPerms[0].tool).toBe('Bash');
    expect(bystanderPerms).toHaveLength(0);
    expect(resolvedNotes.some((n) => n.requestId === ownerPerms[0].requestId && n.allow)).toBe(true);
    const doneEv = allEvents.find((e) => e.event.kind === 'done');
    expect(doneEv?.event.kind === 'done' && doneEv.event.output).toContain('perm=allowed');

    ownerReconnected.close();
    bystander.close();
    if (process.platform !== 'win32') {
      // 任务结束后 retired daemon 会自动清理自己的旧 socket
      await new Promise((r) => setTimeout(r, 150));
      expect(existsSync(endpoint)).toBe(false);
    }
  });
});
