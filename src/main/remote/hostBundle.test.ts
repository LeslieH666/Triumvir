import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RpcChannel,
  type AgentEventNotification,
  type FsHomeResult,
  type HelloResult,
  type PermAskParams,
  type ReplayResult,
  type WsListResult,
} from '../../host/rpc';
import type { AgentHealth } from '@shared/types';
import { ContextHub } from '../context/store';
import { startMcpServer } from '../mcp/server';

const HOST_BUNDLE = resolve(process.cwd(), 'out/host/host.cjs');

describe('out/host/host.cjs 真实子进程 attach/daemon/replay/MCP 集成验证', () => {
  const tempDirs: string[] = [];
  const procs: ChildProcess[] = [];

  afterEach(() => {
    for (const p of procs.splice(0)) {
      try {
        p.kill();
      } catch {
        // 忽略
      }
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('构建产物 host.cjs 支持 attach 自动拉起 daemon、RPC 完整往返、MCP(带 token) 访问与断线重连 replay', async () => {
    if (!existsSync(HOST_BUNDLE)) {
      // 若尚未运行 build，跳过（npm run build 后会生成 out/host/host.cjs）
      return;
    }

    const hostDir = mkdtempSync(join(tmpdir(), 'triumvir-bundle-host-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'triumvir-bundle-ws-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'triumvir-bundle-mcp-'));
    tempDirs.push(hostDir, wsDir, dataDir);

    const contexts = new ContextHub(join(dataDir, 'context.json'), join(dataDir, 'context'));
    contexts.scope().set('k1', 'v1', 'user');
    const mcp = await startMcpServer(contexts, 0, { token: randomBytes(16).toString('hex') });

    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\triumvir-it-${Date.now()}-${randomBytes(3).toString('hex')}`
        : join(hostDir, `it-${randomBytes(3).toString('hex')}.sock`);

    const spawnAttach = (): { proc: ChildProcess; ch: RpcChannel } => {
      const proc = spawn(
        process.execPath,
        [HOST_BUNDLE, 'attach', '--dir', hostDir, '--version', '0.1.0-it', '--endpoint', endpoint],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TRIUMVIR_HOST_DIR: hostDir,
            TRIUMVIR_HOST_ENDPOINT: endpoint,
            TRIUMVIR_ENABLE_ECHO_AGENT: '1',
            TRIUMVIR_DAEMON_IDLE_MS: '60000',
          },
          windowsHide: true,
        },
      );
      procs.push(proc);
      const ch = new RpcChannel(proc.stdout!, proc.stdin!);
      return { proc, ch };
    };

    try {
      const a1 = spawnAttach();
      const hello1 = await a1.ch.request<HelloResult>('hello', {});
      expect(hello1.version).toBe('0.1.0-it');
      expect(hello1.pid).toBeGreaterThan(0);
      expect(hello1.mcpProxyPort).toBeGreaterThan(0);

      // 将 daemon 固定回环 MCP 代理指向本机真实 HMAC MCP 服务（模拟 -R 反向转发上游）
      const mcpPort = (mcp.server.address() as { port: number }).port;
      await a1.ch.request('mcp.setUpstream', { port: mcpPort });
      const proxiedMcpUrl = mcp.url.replace(`:${mcpPort}`, `:${hello1.mcpProxyPort}`);

      const health = await a1.ch.request<AgentHealth[]>('health', {});
      expect(health.find((h) => h.id === 'antigravity')?.installed).toBe(false);

      const home = await a1.ch.request<FsHomeResult>('fs.home', {});
      expect(home.path).toBeTruthy();

      await a1.ch.request('ws.authorize', { root: wsDir });
      await a1.ch.request('ws.write', {
        root: wsDir,
        rel: 'demo.txt',
        dataBase64: Buffer.from('from-bundle-test', 'utf8').toString('base64'),
      });
      const listed = await a1.ch.request<WsListResult>('ws.list', { dir: wsDir });
      expect(listed.entries.some((e) => e.name === 'demo.txt')).toBe(true);
      const snap = await a1.ch.request<{ entries: Array<[string, { size: number; mtime: number }]> }>('ws.snapshot', {
        root: wsDir,
      });
      expect(snap.entries.some(([k]) => k === 'demo.txt')).toBe(true);

      // echo agent + perm.ask + 经固定 mcpProxyPort 访问带 token 的本机 MCP
      const perms: PermAskParams[] = [];
      a1.ch.onRequest<PermAskParams, { allow: boolean }>('perm.ask', (p) => {
        perms.push(p);
        return { allow: true };
      });
      const evs1: AgentEventNotification[] = [];
      let finish1!: () => void;
      const done1 = new Promise<void>((r) => {
        finish1 = r;
      });
      a1.ch.onNotification<AgentEventNotification>('agent.event', (n) => {
        if (n.runKey === 'rk-1') {
          evs1.push(n);
          if (n.event.kind === 'end') finish1();
        }
      });
      await a1.ch.request('agent.run', {
        runKey: 'rk-1',
        agent: 'claude',
        task: { prompt: '[ASK_PERM] [FETCH_MCP] bundle-check', cwd: wsDir, model: '__echo__' },
        ctx: { mcpUrl: proxiedMcpUrl, hasPermissionHandler: true },
      });
      await done1;
      expect(perms.length).toBe(1);
      const doneEv1 = evs1.find((e) => e.event.kind === 'done');
      expect(doneEv1?.event.kind === 'done' && doneEv1.event.output).toContain('perm=allowed');
      expect(doneEv1?.event.kind === 'done' && doneEv1.event.output).toContain('mcp_status=200');
      expect(doneEv1?.event.kind === 'done' && doneEv1.event.output).toContain('has_context_list=true');

      // 断开 attach 后等待 attach 进程完全退出，断言 daemon 进程仍存活，新 attach 连上后同 PID/同代理端口且可 replay
      let seqBeforeDrop = 0;
      a1.ch.onNotification<AgentEventNotification>('agent.event', (n) => {
        if (n.runKey === 'rk-2') seqBeforeDrop = Math.max(seqBeforeDrop, n.seq);
      });
      await a1.ch.request('agent.run', {
        runKey: 'rk-2',
        agent: 'claude',
        task: { prompt: '[SLEEP:350] after-drop', cwd: wsDir, model: '__echo__' },
        ctx: { mcpUrl: proxiedMcpUrl, hasPermissionHandler: false },
      });
      await sleep(100);
      const a1Exited = new Promise<void>((resolve) => {
        if (a1.proc.exitCode !== null || a1.proc.killed) return resolve();
        a1.proc.once('exit', () => resolve());
      });
      a1.ch.close();
      a1.proc.stdin?.end();
      a1.proc.kill();
      await a1Exited;
      expect(a1.proc.exitCode !== null || a1.proc.signalCode !== null).toBe(true);

      // attach 退出后立即及任务完成后，原 daemon PID 必须持续存活
      expect(() => process.kill(hello1.pid, 0)).not.toThrow();
      await sleep(450);
      expect(() => process.kill(hello1.pid, 0)).not.toThrow();

      const a2 = spawnAttach();
      const hello2 = await a2.ch.request<HelloResult>('hello', {});
      expect(hello2.pid).toBe(hello1.pid);
      expect(hello2.mcpProxyPort).toBe(hello1.mcpProxyPort);

      const rep = await a2.ch.request<ReplayResult>('events.replay', { runKey: 'rk-2', afterSeq: seqBeforeDrop });
      expect(rep.found).toBe(true);
      expect(rep.events.some((e) => e.event.kind === 'done' && e.event.output.includes('after-drop'))).toBe(true);

      await a2.ch.request('daemon.shutdown', {});
      a2.ch.close();
      a2.proc.kill();
    } finally {
      await new Promise<void>((r) => mcp.server.close(() => r()));
    }
  });
});
