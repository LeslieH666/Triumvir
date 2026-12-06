import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { CONTEXT_BUDGET_TOKENS, PROJECT_CONTEXT_BUDGET_TOKENS, formatTokens, usageNote } from '@shared/context';
import type { AgentId, ContextEntry } from '@shared/types';
import { GLOBAL_SCOPE, isProjectScope, isValidScopeId, type ContextHub, type ContextStore } from '../context/store';
import { registerTeamTools, type TeamDeps } from '../workflow/lead';

export interface RunMcpMeta {
  projectScope?: string;
  leadAgent?: AgentId;
  taskAgent?: (taskId: string) => AgentId | undefined;
}

export interface McpServerHandle {
  /** 工作流/全局使用的根地址（主 token）：http://127.0.0.1:<port>/mcp/<masterToken> */
  url: string;
  token: string;
  server: Server;
  /** 为具体用途签发 HMAC 派生能力地址 */
  leadUrl(runId: string): string;
  teamUrl(runId: string): string;
  taskUrl(runId: string, taskId: string): string;
  readOnlyUrl(scope: string): string;
  registerTeam(runId: string, deps: TeamDeps): void;
  unregisterTeam(runId: string): void;
  registerReadOnly(scope: string): void;
  unregisterReadOnly(scope: string): void;
}

/** 读取或首次生成持久化的 MCP 主密钥/全局 token（userData/mcp-token） */
export function loadOrCreateMcpToken(tokenFile: string): string {
  if (existsSync(tokenFile)) {
    try {
      const existing = readFileSync(tokenFile, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{16,}$/.test(existing)) return existing;
    } catch {
      // 读取失败则重新生成
    }
  }
  const token = randomBytes(24).toString('hex');
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, token + '\n', { mode: 0o600, encoding: 'utf8' });
  return token;
}

/** 用持久化主密钥按 (runId, purpose) 派生单用途能力凭证（HMAC-SHA256） */
export function deriveScopedToken(secret: string, runId: string, purpose: string): string {
  return createHmac('sha256', secret).update(`${runId}\0${purpose}`).digest('hex').slice(0, 32);
}

function tokenMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 平台本地 MCP 服务（Streamable HTTP，仅监听 127.0.0.1）：
 *   /mcp/<masterToken>                    全局共享上下文（工作流）
 *   /mcp/<leadToken>/<runId>              统筹共享上下文（对话层 + 项目层）
 *   /mcp/<taskToken>/<runId>/<taskId>     成员任务共享上下文（凭证绑定 taskId，平台判定 author）
 *   /mcp/<roToken>/<runId>-ro-<nodeId>    只读方案评审隔离作用域
 *   /mcp/<teamToken>/<runId>/team         统筹专用 team 工具（活跃响应不因空闲超时断开）
 */
export function startMcpServer(
  hub: ContextHub,
  port: number,
  opts: {
    token: string;
    resolveRun?: (runId: string) => RunMcpMeta | null;
  },
): Promise<McpServerHandle> {
  const teams = new Map<string, TeamDeps>();
  const readOnlyScopes = new Set<string>();

  const buildHubMcp = (
    chatStore: ContextStore,
    projectStore: ContextStore | undefined,
    resolvedAuthor: string | undefined,
    taskId: string | undefined,
    isReadOnly: boolean,
  ): McpServer => {
    const mcp = new McpServer({ name: 'agent-hub', version: '0.1.0' });

    mcp.registerTool(
      'context_list',
      { description: '列出共享上下文中的所有条目（合并对话层与项目层，含版本号、作者、任务来源、内容预览）' },
      async () => {
        if (projectStore) {
          const chatList = chatStore.list();
          const projList = projectStore.list();
          const text = [
            '## 对话层（scope: chat）',
            usageNote(chatList, CONTEXT_BUDGET_TOKENS, '对话层上下文'),
            formatEntryList(chatList),
            '',
            '## 项目层（scope: project）',
            usageNote(projList, PROJECT_CONTEXT_BUDGET_TOKENS, '项目层上下文'),
            formatEntryList(projList),
          ].join('\n');
          return { content: [{ type: 'text', text }] };
        }
        const list = chatStore.list();
        return {
          content: [
            {
              type: 'text',
              text: [usageNote(list, CONTEXT_BUDGET_TOKENS), formatEntryList(list)].join('\n'),
            },
          ],
        };
      },
    );

    mcp.registerTool(
      'context_read',
      {
        description: '读取一个共享上下文条目的完整内容；省略 scope 时优先读对话层，未找到再读项目层',
        inputSchema: {
          key: z.string(),
          scope: z.enum(['chat', 'project']).optional().describe('显式指定对话层（chat）或项目层（project）'),
        },
      },
      async ({ key, scope }) => {
        let entry: ContextEntry | undefined;
        let layer: 'chat' | 'project' | 'global' = projectStore ? 'chat' : 'global';
        if (scope === 'project') {
          if (!projectStore) {
            return { content: [{ type: 'text', text: '当前作用域不支持项目层共享上下文' }], isError: true };
          }
          entry = projectStore.get(key);
          layer = 'project';
        } else if (scope === 'chat') {
          entry = chatStore.get(key);
          layer = 'chat';
        } else {
          entry = chatStore.get(key);
          if (!entry && projectStore) {
            entry = projectStore.get(key);
            if (entry) layer = 'project';
          }
        }
        if (!entry) {
          return { content: [{ type: 'text', text: `未找到 key: ${key}` }], isError: true };
        }
        const header = `[${layer} v${entry.version} by ${entry.author}${entry.taskId ? ` (${entry.taskId})` : ''}${entry.redacted ? ' · 已打码' : ''}]`;
        return { content: [{ type: 'text', text: `${header}\n${entry.value}` }] };
      },
    );

    mcp.registerTool(
      'context_write',
      {
        description:
          '写入/更新共享上下文条目。支持 scope（chat 对话层 / project 项目层，默认 chat）与 expectedVersion（乐观锁，防止并行覆盖）。疑似密钥会自动打码；项目层受 16k token 上限约束。',
        inputSchema: {
          key: z.string(),
          value: z.string(),
          scope: z.enum(['chat', 'project']).optional().describe('写入层级：chat（默认）或 project（跨对话长期保留）'),
          expectedVersion: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe('期望的当前版本号；不一致时拒绝写入并返回最新内容供合并'),
          author: z.string().optional().describe('（仅全局工作流路由可用；对话与成员路由由平台按凭证自动判定）'),
        },
      },
      async ({ key, value, scope, expectedVersion, author }) => {
        if (isReadOnly) {
          return {
            isError: true,
            content: [{ type: 'text', text: '只读任务作用域禁止写入共享上下文。' }],
          };
        }
        if (scope === 'project' && !projectStore) {
          return {
            isError: true,
            content: [{ type: 'text', text: '当前作用域没有项目层共享上下文，无法写入 scope="project"。' }],
          };
        }
        const useProject = scope === 'project';
        const target = useProject ? projectStore! : chatStore;
        const budget = useProject ? PROJECT_CONTEXT_BUDGET_TOKENS : CONTEXT_BUDGET_TOKENS;
        const label = useProject ? '项目层上下文' : projectStore ? '对话层上下文' : '共享上下文';

        // 项目层写入前强制校验 16k 额度，超出拒绝写入
        if (useProject) {
          const check = target.wouldExceedBudget(key, value, PROJECT_CONTEXT_BUDGET_TOKENS);
          if (check.exceeded) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `项目层写入被拒绝：写入后约 ${formatTokens(check.tokens)} tokens，超过项目层 ${formatTokens(check.budget)} tokens 上限。请先精简内容或删除旧条目后再写入。`,
                },
              ],
            };
          }
        }

        // 绑定身份的路由一律采用平台推导的 author，不采信调用方自填
        const effectiveAuthor = resolvedAuthor ?? (author && /^[\w:.-]{1,64}$/.test(author) ? author : 'agent');
        const res = target.set(key, value, effectiveAuthor, { expectedVersion, taskId });
        if (!res.ok) {
          const c = res.conflict;
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: [
                  `版本冲突：${key} 期望版本 v${expectedVersion}，当前版本为 v${c.version}（作者 ${c.author}，更新于 ${new Date(c.updatedAt).toISOString()}）。`,
                  '请合并以下最新内容后，带上新的 expectedVersion 重新写入：',
                  '---',
                  c.value,
                ].join('\n'),
              },
            ],
          };
        }
        const notes = [
          `已写入 ${key}（${useProject ? 'project' : projectStore ? 'chat' : 'global'}，v${res.entry.version}）。`,
          ...(res.entry.redacted ? ['⚠️ 检测到疑似密钥/凭据，已自动打码（redacted=true）。'] : []),
          usageNote(target.list(), budget, label),
        ];
        return { content: [{ type: 'text', text: notes.join('\n') }] };
      },
    );

    return mcp;
  };

  const buildTeamMcp = (deps: TeamDeps): McpServer => {
    const mcp = new McpServer({ name: 'team', version: '0.1.0' });
    registerTeamTools(mcp, deps);
    return mcp;
  };

  const server = createServer(async (req, res) => {
    try {
      const rawPath = (req.url ?? '').split('?')[0];
      const parts = rawPath.split('/').filter(Boolean);
      // 期望路径：/mcp/<token>[/<runId>[/<segment>]]
      if (parts[0] !== 'mcp' || parts.length < 2 || parts.length > 4) {
        res.writeHead(404).end('Not Found');
        return;
      }

      const [, token, second, third] = parts;
      if (!token) {
        res.writeHead(401).end('Unauthorized');
        return;
      }

      let mcp: McpServer;
      if (!second) {
        // /mcp/<masterToken>：全局作用域（工作流专用）
        if (!tokenMatches(token, opts.token)) {
          res.writeHead(401).end('Unauthorized');
          return;
        }
        mcp = buildHubMcp(hub.scope(GLOBAL_SCOPE), undefined, undefined, undefined, false);
      } else {
        if (!isValidScopeId(second) || second === GLOBAL_SCOPE || isProjectScope(second)) {
          res.writeHead(403).end('Forbidden');
          return;
        }

        if (third === 'team') {
          // /mcp/<teamToken>/<runId>/team
          if (!tokenMatches(token, deriveScopedToken(opts.token, second, 'team'))) {
            res.writeHead(403).end('Forbidden');
            return;
          }
          const deps = teams.get(second);
          if (!deps) {
            res.writeHead(404).end('Team session not active');
            return;
          }
          // team 工具会等待成员任务长时间运行：禁用当前活跃请求的套接字空闲超时（保持 server.requestTimeout 有限）
          req.setTimeout(0);
          res.setTimeout(0);
          mcp = buildTeamMcp(deps);
        } else if (third) {
          // /mcp/<taskToken>/<runId>/<taskId>
          if (!isValidScopeId(third)) {
            res.writeHead(403).end('Forbidden');
            return;
          }
          if (!tokenMatches(token, deriveScopedToken(opts.token, second, `task:${third}`))) {
            res.writeHead(403).end('Forbidden');
            return;
          }
          const meta = opts.resolveRun?.(second) ?? null;
          if (!meta) {
            res.writeHead(404).end('Unknown run');
            return;
          }
          const agent = meta.taskAgent?.(third);
          if (!agent) {
            res.writeHead(404).end('Unknown task');
            return;
          }
          const projectStore = meta.projectScope ? hub.scope(meta.projectScope) : undefined;
          mcp = buildHubMcp(hub.scope(second), projectStore, agent, third, false);
        } else if (/-ro-/.test(second)) {
          // /mcp/<roToken>/<runId>-ro-<nodeId>
          if (!tokenMatches(token, deriveScopedToken(opts.token, second, 'ro'))) {
            res.writeHead(403).end('Forbidden');
            return;
          }
          if (!readOnlyScopes.has(second)) {
            res.writeHead(404).end('Read-only scope not active');
            return;
          }
          mcp = buildHubMcp(hub.scope(second), undefined, 'review', undefined, true);
        } else {
          // /mcp/<leadToken>/<runId>
          if (!tokenMatches(token, deriveScopedToken(opts.token, second, 'lead'))) {
            res.writeHead(403).end('Forbidden');
            return;
          }
          const meta = opts.resolveRun?.(second) ?? null;
          if (!meta) {
            res.writeHead(404).end('Unknown run');
            return;
          }
          const projectStore = meta.projectScope ? hub.scope(meta.projectScope) : undefined;
          mcp = buildHubMcp(hub.scope(second), projectStore, meta.leadAgent ?? 'claude', undefined, false);
        }
      }

      // 无状态模式：每个请求一个 server + transport
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const base = `http://127.0.0.1:${actualPort}/mcp`;
      resolve({
        url: `${base}/${opts.token}`,
        token: opts.token,
        server,
        leadUrl: (runId) => `${base}/${deriveScopedToken(opts.token, runId, 'lead')}/${runId}`,
        teamUrl: (runId) => `${base}/${deriveScopedToken(opts.token, runId, 'team')}/${runId}/team`,
        taskUrl: (runId, taskId) => `${base}/${deriveScopedToken(opts.token, runId, `task:${taskId}`)}/${runId}/${taskId}`,
        readOnlyUrl: (scope) => `${base}/${deriveScopedToken(opts.token, scope, 'ro')}/${scope}`,
        registerTeam: (runId, deps) => {
          teams.set(runId, deps);
        },
        unregisterTeam: (runId) => {
          teams.delete(runId);
        },
        registerReadOnly: (scope) => {
          readOnlyScopes.add(scope);
        },
        unregisterReadOnly: (scope) => {
          readOnlyScopes.delete(scope);
        },
      });
    });
  });
}

function formatEntryList(list: ContextEntry[]): string {
  if (!list.length) return '（空）';
  return list
    .map((e) => {
      const tags = [`v${e.version}`, `by ${e.author}`];
      if (e.taskId) tags.push(`task:${e.taskId}`);
      if (e.redacted) tags.push('已打码');
      const d = new Date(e.updatedAt);
      const userNote =
        e.author === 'user'
          ? `，用户在 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 修改过`
          : '';
      return `- ${e.key} (${tags.join(', ')}, ${d.toISOString()}${userNote}): ${preview(e.value)}`;
    })
    .join('\n');
}

function preview(s: string): string {
  const one = s.replace(/\s+/g, ' ');
  return one.length > 120 ? one.slice(0, 120) + '…' : one;
}
