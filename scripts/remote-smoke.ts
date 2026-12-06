/**
 * 远程工作区端到端集成冒烟测试（不启动 Electron，不消耗任何真实 Claude/Codex 额度）。
 *
 * 运行方式：
 *   TRIUMVIR_HOST_DIR='D:\triumvir-host' npx vite-node scripts/remote-smoke.ts
 *   或：
 *   TRIUMVIR_HOST_DIR='D:\triumvir-host' node scripts/run-smoke.mjs
 *
 * 环境变量：
 *   REMOTE_HOST         SSH 主机别名，默认 win
 *   TRIUMVIR_HOST_DIR   远程安装目录，默认 Windows 下 D:\triumvir-host，POSIX 下 ~/.triumvir-host
 *   SKIP_NPM_INSTALL    设为 1 时跳过首次 npm install（仅上传 host.cjs + package.json）
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentEventNotification, FsHomeResult, HelloResult, ReplayResult, WsListResult } from '../src/host/rpc';
import type { AgentHealth } from '@shared/types';
import { ContextHub } from '../src/main/context/store';
import { startMcpServer } from '../src/main/mcp/server';
import {
  buildRemoteStopCommand,
  deployHost,
  detectRemotePlatform,
  probeRemoteEnv,
  RemoteAdapter,
  RemoteConnection,
  sshExec,
} from '../src/main/remote';
import { baseSshArgs, encodePowerShellCommand, quotePosixArg, quotePowerShellArg, resolveOpenSshBin } from '../src/main/remote/sshArgs';
import { formatRemoteUri, RemoteWorkspace } from '../src/main/workspace';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

function logStep(step: string, detail?: string): void {
  console.log(`\n▸ ${step}${detail ? ` — ${detail}` : ''}`);
}

async function main(): Promise<void> {
  const hostAlias = process.env.REMOTE_HOST || 'win';
  const host = { id: hostAlias, label: hostAlias, target: hostAlias, source: 'ssh-config' as const };
  const skipNpmInstall = process.env.SKIP_NPM_INSTALL === '1';

  const localTmp = mkdtempSync(join(tmpdir(), 'triumvir-smoke-'));
  const contexts = new ContextHub(join(localTmp, 'context.json'), join(localTmp, 'context'));
  contexts.scope().set('smoke-key', 'hello-from-local-mcp', 'user');
  const token = randomBytes(16).toString('hex');
  const mcpServer = await startMcpServer(contexts, 0, { token });
  const mcpAddr = mcpServer.server.address();
  const localMcpPort = typeof mcpAddr === 'object' && mcpAddr ? mcpAddr.port : 0;
  assert(localMcpPort > 0, '本机 MCP 服务端口无效');

  let conn1: RemoteConnection | null = null;
  let conn2: RemoteConnection | null = null;
  let remoteTmpDir: string | null = null;
  let isolatedEndpoint: string | null = null;
  let detectedPlatform: 'linux' | 'darwin' | 'win32' | null = null;
  let deployInfo: Awaited<ReturnType<typeof deployHost>> | null = null;
  let remoteHttpProc: ReturnType<typeof spawn> | null = null;

  try {
    // 1. 平台检测与环境探测
    logStep('1. 远程平台检测与环境探测', `target=${host.target}`);
    const platform = await detectRemotePlatform(host);
    detectedPlatform = platform;
    const requestedHostDir =
      process.env.TRIUMVIR_HOST_DIR || (platform === 'win32' ? 'D:\\triumvir-host' : undefined);
    const envInfo = await probeRemoteEnv(host, { platform, remoteHostDir: requestedHostDir });
    console.log(
      `  platform=${envInfo.platform}, node=${envInfo.nodeVersion} (${envInfo.nodeBin}), npm=${envInfo.npmVersion ?? 'none'}, hostDir=${envInfo.hostDir}`,
    );
    assert(envInfo.nodeMajor >= 20, `远程 Node 版本不足 20：${envInfo.nodeVersion}`);

    // 2. 部署 host 到远程 <hostDir>（Windows 默认 D:\triumvir-host，npm 缓存也在 D 盘）
    logStep('2. 部署 triumvir-host', `dir=${envInfo.hostDir}`);
    deployInfo = await deployHost(host, envInfo, {
      remoteHostDir: envInfo.hostDir,
      skipNpmInstall,
      onProgress: (s) => console.log(`  [deploy] ${s}`),
    });
    console.log(
      `  version=${deployInfo.version}, script=${deployInfo.hostScriptPath}, installedNow=${deployInfo.installedNow}`,
    );

    // 3. 启动隔离测试 endpoint 的 daemon + attach + -R 反向转发（绝不污染生产 daemon 端点，review-w3 #15）
    const smokeTag = randomBytes(4).toString('hex');
    isolatedEndpoint =
      platform === 'win32'
        ? `\\\\.\\pipe\\triumvir-smoke-${smokeTag}`
        : posix.join(deployInfo.hostDir, `smoke-${smokeTag}.sock`);
    logStep('3. 启动隔离 daemon、attach 与 -R 反向转发', `endpoint=${isolatedEndpoint}`);
    conn1 = new RemoteConnection({
      host: { ...host, platform },
      deploy: deployInfo,
      localMcpPort,
      endpoint: isolatedEndpoint,
      extraEnv: { TRIUMVIR_ENABLE_ECHO_AGENT: '1' },
    });
    const hello1 = await conn1.connect();
    console.log(
      `  hello: version=${hello1.version} platform=${hello1.platform} pid=${hello1.pid} remoteMcpPort=${conn1.remoteMcpPort} mcpProxyPort=${conn1.mcpProxyPort}`,
    );
    assert(hello1.version === deployInfo.version, 'hello 版本不匹配');
    assert(conn1.remoteMcpPort > 0, '未分配 -R 远程转发端口');
    assert(conn1.mcpProxyPort > 0, '未返回 daemon 固定 MCP 代理端口');

    // 4. 验证 health / fs.home / ws.list / ws.snapshot
    logStep('4. 验证 health / fs.home / ws.list / ws.snapshot');
    const health = await conn1.rpc<AgentHealth[]>('health');
    console.log('  health:', health.map((h) => `${h.id}:installed=${h.installed},loggedIn=${h.loggedIn}`).join(' | '));
    assert(health.find((h) => h.id === 'antigravity')?.installed === false, '远程 antigravity 应为未安装');

    const home = await conn1.rpc<FsHomeResult>('fs.home');
    console.log(`  fs.home: path=${home.path} native=${home.nativePath} platform=${home.platform}`);
    assert(!!home.path, 'fs.home 路径为空');

    const listedHome = await conn1.rpc<WsListResult>('ws.list', { dir: home.path });
    console.log(`  ws.list(home): path=${listedHome.path} entries=${listedHome.entries.length}`);
    assert(Array.isArray(listedHome.entries), 'ws.list 返回非数组');

    // 在 <hostDir> 下创建临时工作区（绝不触碰 D:\triumvir）
    const pApi = platform === 'win32' ? win32 : posix;
    const tmpName = `smoke-ws-${randomBytes(4).toString('hex')}`;
    remoteTmpDir = pApi.join(deployInfo.hostDir, tmpName);
    if (platform === 'win32') {
      await sshExec(
        host,
        `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
          `New-Item -ItemType Directory -Force -Path ${quotePowerShellArg(remoteTmpDir)} | Out-Null`,
        )}`,
      );
    } else {
      await sshExec(host, `mkdir -p ${quotePosixArg(remoteTmpDir)}`);
    }

    const remoteWsUri = formatRemoteUri(host.id, remoteTmpDir);
    const rws = new RemoteWorkspace(remoteWsUri, conn1);
    assert(await rws.exists(), '远程临时工作区应存在');
    await rws.writeFile('hello.txt', Buffer.from('remote-smoke-content\nline2\n', 'utf8'));
    const readBack = (await rws.readFile('hello.txt')).toString('utf8');
    assert(readBack.includes('remote-smoke-content'), 'ws.read 内容不匹配');
    const snap = await rws.snapshot();
    console.log(`  ws.snapshot: uri=${remoteWsUri} files=${snap.size} keys=[${[...snap.keys()].join(', ')}]`);
    assert(snap.has('hello.txt'), 'ws.snapshot 缺少 hello.txt');

    // 5. 验证 echo agent 的 agent.run 事件流、perm.ask 往返与 -R 反向转发访问本机 MCP（带 token）
    logStep('5. 验证 agent.run 事件流 + perm.ask 往返 + -R 反向转发访问本机 MCP（带 token）');
    const adapter = new RemoteAdapter('claude', conn1);
    const permAsked: Array<{ tool: string; input: Record<string, unknown> }> = [];
    const seenEvents: string[] = [];
    let finalOutput = '';
    const ac = new AbortController();

    for await (const ev of adapter.run(
      { prompt: '[ASK_PERM] [FETCH_MCP] smoke-verify', cwd: remoteWsUri, model: '__echo__' },
      {
        mcpUrl: mcpServer.url,
        signal: ac.signal,
        requestPermission: async (tool, input) => {
          permAsked.push({ tool, input });
          return true;
        },
        remoteLockOwner: 'smoke-run-1',
      },
    )) {
      seenEvents.push(ev.kind);
      if (ev.kind === 'done') finalOutput = ev.output;
    }
    console.log(`  events=[${seenEvents.join(', ')}] permAsked=${permAsked.length}`);
    console.log(`  output=${finalOutput}`);
    assert(permAsked.length === 1 && permAsked[0].tool === 'Bash', '未触发预期 perm.ask 往返');
    assert(finalOutput.includes('perm=allowed'), 'perm.ask 结果未传回远程 agent');
    assert(finalOutput.includes('mcp_status=200'), '远程经 -R 访问本机 MCP 未返回 200');
    assert(finalOutput.includes('has_context_list=true'), '远程 MCP 未能列出本机 context_list 工具');

    // 6. 验证断开 attach 后 daemon 仍在，且重连后可 replay
    logStep('6. 验证断开 attach 后 daemon 存活与重连 events.replay');
    const runKey = `smoke-replay-${randomBytes(4).toString('hex')}`;
    let lastSeq = 0;
    const preDropEvents: AgentEventNotification[] = [];
    const unsub1 = conn1.subscribeRun({
      runKey,
      lastSeq: 0,
      onEvent: (n) => {
        lastSeq = Math.max(lastSeq, n.seq);
        preDropEvents.push(n);
      },
      onFatalDisconnect: () => {},
    });

    await conn1.rpc('agent.run', {
      runKey,
      agent: 'claude',
      task: { prompt: '[SLEEP:1200] replay-after-drop', cwd: remoteTmpDir, model: '__echo__' },
      ctx: { mcpUrl: conn1.rewriteMcpUrl(mcpServer.url), hasPermissionHandler: false },
    });
    // 等待至少收到 session/status 事件后断开 attach
    await sleep(300);
    unsub1();
    const seqBeforeDrop = lastSeq;
    console.log(`  断线前收到 ${preDropEvents.length} 条事件（lastSeq=${seqBeforeDrop}），正在断开 attach...`);
    conn1.detach();
    conn1 = null;

    // 等远程任务在 daemon 中继续跑完，再重新建立 attach（使用同一个隔离 endpoint）
    await sleep(1400);
    conn2 = new RemoteConnection({
      host: { ...host, platform },
      deploy: deployInfo,
      localMcpPort,
      endpoint: isolatedEndpoint,
      extraEnv: { TRIUMVIR_ENABLE_ECHO_AGENT: '1' },
    });
    const hello2 = await conn2.connect();
    console.log(
      `  重连成功: oldPid=${hello1.pid} newPid=${hello2.pid} oldProxy=${hello1.mcpProxyPort} newProxy=${hello2.mcpProxyPort}`,
    );
    assert(hello2.pid === hello1.pid, '断开 attach 后 daemon PID 发生变化（未能常驻）');
    assert(
      hello2.mcpProxyPort === hello1.mcpProxyPort,
      '重连后 daemon 固定 MCP 代理端口发生变化（无法保持在途 Agent URL 稳定）',
    );

    const replay = await conn2.rpc<ReplayResult>('events.replay', { runKey, afterSeq: seqBeforeDrop });
    console.log(
      `  replay(afterSeq=${seqBeforeDrop}): found=${replay.found} running=${replay.running} replayed=${replay.events.length} finishedOk=${replay.finished?.ok}`,
    );
    assert(replay.found && replay.events.length > 0, '重连 replay 未补拉到断线期间事件');
    assert(
      replay.events.some((e) => e.event.kind === 'done' && e.event.output.includes('replay-after-drop')),
      '重连 replay 缺少 done 事件',
    );

    // 7. 验证 -L 本地端口转发
    logStep('7. 验证 -L 本地端口转发');
    const httpScript =
      "const http=require('http');const s=http.createServer((q,r)=>{r.end('smoke-local-forward-ok');setTimeout(()=>s.close(()=>process.exit(0)),200);});s.listen(0,'127.0.0.1',()=>{console.log('PORT='+s.address().port);});setTimeout(()=>process.exit(0),15000);";
    const remoteHttpCmd =
      platform === 'win32'
        ? `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
            `& ${quotePowerShellArg(deployInfo.nodeBin)} '-e' ${quotePowerShellArg(httpScript)}`,
          )}`
        : `${quotePosixArg(deployInfo.nodeBin)} -e ${quotePosixArg(httpScript)}`;

    remoteHttpProc = spawn(
      resolveOpenSshBin('ssh'),
      [...baseSshArgs({ port: host.port }), host.target, remoteHttpCmd],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    const remoteHttpPort = await new Promise<number>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('等待远程测试 HTTP 服务启动超时')), 15_000);
      remoteHttpProc!.stdout!.on('data', (c: Buffer) => {
        buf += c.toString('utf8');
        const m = /PORT=(\d+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      remoteHttpProc!.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`远程测试 HTTP 服务提前退出（code=${code}）`));
      });
    });

    const localForwardedUrl = await conn2.forwardLocalUrl(`http://127.0.0.1:${remoteHttpPort}/ping`);
    console.log(`  remote=http://127.0.0.1:${remoteHttpPort}/ping -> local=${localForwardedUrl}`);
    const fwdResp = await fetch(localForwardedUrl);
    const fwdBody = await fwdResp.text();
    console.log(`  GET ${localForwardedUrl} -> status=${fwdResp.status} body=${fwdBody}`);
    assert(fwdResp.status === 200 && fwdBody === 'smoke-local-forward-ok', '-L 本地转发请求内容不符');

    console.log('\n✓ 全部 7 项远程冒烟验证通过！');
  } finally {
    logStep('清理：停止远程 daemon 并删除临时文件');
    try {
      if (remoteHttpProc && remoteHttpProc.exitCode === null) remoteHttpProc.kill();
    } catch {
      // 忽略
    }
    try {
      const activeConn = conn2 ?? conn1;
      if (activeConn?.isConnected) {
        await activeConn.rpc('daemon.shutdown').catch(() => undefined);
      } else if (deployInfo && detectedPlatform) {
        await sshExec(
          host,
          buildRemoteStopCommand({
            platform: detectedPlatform,
            nodeBin: deployInfo.nodeBin,
            hostScriptPath: deployInfo.hostScriptPath,
            hostDir: deployInfo.hostDir,
            ...(isolatedEndpoint ? { endpoint: isolatedEndpoint } : {}),
          }),
          10_000,
        ).catch(() => undefined);
      }
    } catch {
      // 忽略
    }
    conn1?.disconnect();
    conn2?.disconnect();

    if (remoteTmpDir && detectedPlatform) {
      if (detectedPlatform === 'win32') {
        await sshExec(
          host,
          `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShellCommand(
            `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${quotePowerShellArg(remoteTmpDir)}`,
          )}`,
          15_000,
        ).catch(() => undefined);
      } else {
        await sshExec(host, `rm -rf ${quotePosixArg(remoteTmpDir)}`, 15_000).catch(() => undefined);
      }
    }

    await new Promise<void>((resolve) => mcpServer.server.close(() => resolve()));
    rmSync(localTmp, { recursive: true, force: true });
    console.log('  清理完成（保留远程安装目录，未改动 D:\\triumvir 等其他目录）');
  }
}

main().catch((err) => {
  console.error('\n✗ 远程冒烟测试失败：', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
