import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextHub } from '../context/store';
import { deriveScopedToken, loadOrCreateMcpToken, startMcpServer, type McpServerHandle } from './server';

const dirs: string[] = [];
const handles: McpServerHandle[] = [];

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'triumvir-mcp-'));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (handles.length) {
    const h = handles.pop()!;
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function mcpRpc(url: string, body: unknown): Promise<{ status: number; json?: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) return { status: res.status };
  const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
  const rawJson = dataLine ? dataLine.slice(6) : text;
  return { status: res.status, json: rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : undefined };
}

describe('HTTP MCP 服务（HMAC 能力凭证隔离、两层上下文与 16k 限额、team 路由）', () => {
  it('按用途 HMAC 派生凭证并严格隔离路径身份，拒绝越权与未知 run/task（评审 #4）', async () => {
    const dir = makeDir();
    const tokenFile = join(dir, 'mcp-token');
    const token1 = loadOrCreateMcpToken(tokenFile);
    const token2 = loadOrCreateMcpToken(tokenFile);
    expect(token1).toBe(token2);
    expect(token1.length).toBeGreaterThanOrEqual(32);

    const hub = new ContextHub(join(dir, 'context.json'), join(dir, 'context'));
    // 非法 scope 直接抛错，不静默回落全局
    expect(() => hub.scope('../escape')).toThrow();

    const handle = await startMcpServer(hub, 0, {
      token: token1,
      resolveRun: (runId) =>
        runId === 'run-1'
          ? {
              projectScope: 'project-p1',
              leadAgent: 'codex',
              taskAgent: (tid) => (tid === 'task-2' ? 'antigravity' : undefined),
            }
          : null,
    });
    handles.push(handle);

    const addr = handle.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    // 保留有限 requestTimeout，同时 team 路由禁用套接字空闲超时
    expect(handle.server.requestTimeout).toBeGreaterThan(0);

    // 1. 全局错误 token -> 401；用主 token 访问对话/成员/team 路由 -> 403
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/wrong-token`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/${token1}/run-1`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/${token1}/run-1/task-2`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/${token1}/run-1/team`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);

    // 2. 用 task-2 的凭证访问 task-3 或 lead 或 team -> 403
    const task2Token = deriveScopedToken(token1, 'run-1', 'task:task-2');
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/${task2Token}/run-1/task-3`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/${task2Token}/run-1`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
    expect((await mcpRpc(`http://127.0.0.1:${port}/mcp/${task2Token}/run-1/team`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);

    // 3. 未知 runId / 未知 taskId（即使持有对应派生 token）-> 404；非法 scope (global / project-*) -> 403
    expect((await mcpRpc(handle.leadUrl('unknown-run'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(404);
    expect((await mcpRpc(handle.taskUrl('run-1', 'task-999'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(404);
    expect((await mcpRpc(handle.leadUrl('global'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
    expect((await mcpRpc(handle.leadUrl('project-p1'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);

    // 4. 成员任务写入对话层：author 与 taskId 强制由平台判定（忽略 spoofed）
    const writeChat = await mcpRpc(handle.taskUrl('run-1', 'task-2'), {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'context_write',
        arguments: { key: 'api', value: 'GET /health', author: 'spoofed' },
      },
    });
    expect(writeChat.status).toBe(200);
    const chatEntry = hub.scope('run-1').get('api');
    expect(chatEntry?.author).toBe('antigravity');
    expect(chatEntry?.taskId).toBe('task-2');

    // 5. 统筹写入项目层与读取合并列表
    const writeProj = await mcpRpc(handle.leadUrl('run-1'), {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'context_write',
        arguments: { key: 'conventions', value: 'use path.join', scope: 'project' },
      },
    });
    expect(writeProj.status).toBe(200);
    expect(hub.scope('project-p1').get('conventions')?.author).toBe('codex');

    const listed = await mcpRpc(handle.leadUrl('run-1'), {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'context_list', arguments: {} },
    });
    expect(listed.status).toBe(200);
    const listText = JSON.stringify(listed.json);
    expect(listText).toContain('对话层');
    expect(listText).toContain('项目层');
    expect(listText).toContain('conventions');

    // 6. 项目层 16k 额度硬拒绝，且全局路由显式 scope=project 返回明确错误（评审 #12）
    const overBudget = await mcpRpc(handle.leadUrl('run-1'), {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'context_write',
        arguments: { key: 'huge', value: '中'.repeat(17_000), scope: 'project' },
      },
    });
    expect(overBudget.status).toBe(200);
    expect((overBudget.json?.result as { isError?: boolean })?.isError).toBe(true);
    expect(hub.scope('project-p1').get('huge')).toBeUndefined();

    const noProjLayer = await mcpRpc(handle.url, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'context_write',
        arguments: { key: 'bad', value: 'x', scope: 'project' },
      },
    });
    expect(noProjLayer.status).toBe(200);
    expect((noProjLayer.json?.result as { isError?: boolean })?.isError).toBe(true);
    expect(hub.scope('global').get('bad')).toBeUndefined();

    // 7. team 路由未注册 404，注册后可正常处理异步长响应，注销后恢复 404
    expect((await mcpRpc(handle.teamUrl('run-1'), { jsonrpc: '2.0', id: 7, method: 'tools/list' })).status).toBe(404);

    let reportedSummary = '';
    handle.registerTeam('run-1', {
      delegate: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return [{ taskId: 'task-1', agent: 'codex', title: 'slow', ok: true, output: 'done' }];
      },
      continueTask: async () => ({ taskId: 'task-1', agent: 'codex', title: 't', ok: true, output: 'ok' }),
      reportArtifacts: (r) => {
        reportedSummary = r.summary ?? '';
      },
    });

    const teamCall = await mcpRpc(handle.teamUrl('run-1'), {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'report_artifacts',
        arguments: { summary: 'W1 后端完成', files: [], run: [], packages: [] },
      },
    });
    expect(teamCall.status).toBe(200);
    expect(reportedSummary).toBe('W1 后端完成');

    handle.unregisterTeam('run-1');
    expect((await mcpRpc(handle.teamUrl('run-1'), { jsonrpc: '2.0', id: 9, method: 'tools/list' })).status).toBe(404);
  });
});
