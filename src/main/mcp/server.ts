import { createServer, type Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { usageNote } from '@shared/context';
import type { ContextHub, ContextStore } from '../context/store';

/**
 * 平台本地 MCP 服务（Streamable HTTP，仅监听 127.0.0.1）。
 * Claude / Codex / Antigravity 都作为 MCP 客户端连接它来共享上下文。
 */
/**
 * 地址 /mcp 使用全局共享上下文；/mcp/<scope> 使用该对话任务自己的共享上下文。
 */
export function startMcpServer(hub: ContextHub, port: number): Promise<{ url: string; server: Server }> {
  const build = (store: ContextStore): McpServer => {
    const mcp = new McpServer({ name: 'agent-hub', version: '0.1.0' });

    mcp.registerTool(
      'context_list',
      { description: '列出共享上下文中的所有条目（key、作者、更新时间、内容预览）' },
      async () => ({
        content: [
          {
            type: 'text',
            text: [
              usageNote(store.list()),
              store
                .list()
                .map((e) => `- ${e.key} (by ${e.author}, ${new Date(e.updatedAt).toISOString()}): ${preview(e.value)}`)
                .join('\n') || '（空）',
            ].join('\n'),
          },
        ],
      }),
    );

    mcp.registerTool(
      'context_read',
      { description: '读取一个共享上下文条目的完整内容', inputSchema: { key: z.string() } },
      async ({ key }) => {
        const e = store.get(key);
        return { content: [{ type: 'text', text: e ? e.value : `未找到 key: ${key}` }], isError: !e };
      },
    );

    mcp.registerTool(
      'context_write',
      {
        description:
          '写入/覆盖共享上下文条目，用于记录需求、决策、接口约定、产出摘要等。共享上下文有总量额度，只写精简的约定和摘要，不要写入完整代码或日志。',
        inputSchema: { key: z.string(), value: z.string(), author: z.string().optional() },
      },
      async ({ key, value, author }) => {
        store.set(key, value, author ?? 'agent');
        return { content: [{ type: 'text', text: `已写入 ${key}。${usageNote(store.list())}` }] };
      },
    );

    return mcp;
  };

  const server = createServer(async (req, res) => {
    const m = req.url?.match(/^\/mcp(?:\/([\w-]+))?\/?(?:\?|$)/);
    if (!m) {
      res.writeHead(404).end();
      return;
    }
    // 无状态模式：每个请求一个 server + transport
    const mcp = build(hub.scope(m[1]));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${port}/mcp`, server }));
  });
}

function preview(s: string): string {
  const one = s.replace(/\s+/g, ' ');
  return one.length > 120 ? one.slice(0, 120) + '…' : one;
}
