import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Codex, type ThreadOptions } from '@openai/codex-sdk';
import type { AgentEvent, AgentHealth, TaskSpec } from '@shared/types';
import { collaborationPreamble, type AgentAdapter, type RunContext } from './types';

const TEAM_MCP_TIMEOUT_SEC = 14400; // 4 小时，覆盖长耗时成员分派与两阶段方案评审

/** Codex：通过 @openai/codex-sdk 驱动（内置 codex 二进制），复用本机 ~/.codex 登录状态 */
export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;

  async health(): Promise<AgentHealth> {
    const loggedIn = existsSync(join(homedir(), '.codex', 'auth.json')) || !!process.env.OPENAI_API_KEY;
    return {
      id: this.id,
      installed: true, // SDK 自带 codex 二进制
      loggedIn,
      detail: loggedIn ? '使用本机 Codex 登录' : '未找到 ~/.codex/auth.json，请先登录 Codex',
    };
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const mcpServers: Record<string, { url: string; default_tools_approval_mode: 'approve'; tool_timeout_sec?: number }> = {
      hub: { url: ctx.mcpUrl, default_tools_approval_mode: 'approve' },
    };
    if (ctx.teamMcpUrl) {
      mcpServers.team = {
        url: ctx.teamMcpUrl,
        default_tools_approval_mode: 'approve',
        tool_timeout_sec: TEAM_MCP_TIMEOUT_SEC,
      };
    }
    const codex = new Codex({
      // 把平台 MCP 服务注入 Codex 配置（等价于 config.toml 中的 [mcp_servers.hub] / [mcp_servers.team]）
      // default_tools_approval_mode：hub / team 工具无需审批（approvalPolicy=never 时否则会被直接拒绝）
      // network_access：允许沙箱内联网（npm install 等）
      config: {
        mcp_servers: mcpServers,
        // 「始终需要审批」时不允许沙箱联网
        sandbox_workspace_write: { network_access: ctx.permissionMode !== 'ask' },
      },
    });
    const opts = {
      workingDirectory: task.cwd,
      skipGitRepoCheck: true,
      model: task.model,
      modelReasoningEffort: task.effort as ThreadOptions['modelReasoningEffort'],
      // Codex SDK 以非交互方式运行，无法逐条弹窗审批，用沙箱级别对应权限模式：
      // 只读评审 → read-only；ask / auto → 只能写工作区；full → 不设沙箱
      sandboxMode: (task.readOnly
        ? 'read-only'
        : ctx.permissionMode === 'full'
          ? 'danger-full-access'
          : 'workspace-write') as ThreadOptions['sandboxMode'],
      approvalPolicy: 'never' as const,
    };
    const thread = task.resumeSessionId
      ? codex.resumeThread(task.resumeSessionId, opts)
      : codex.startThread(opts);

    const prefix = ctx.systemPromptAppend
      ? `${ctx.systemPromptAppend}\n\n---\n\n`
      : ctx.skipPreamble
        ? ''
        : collaborationPreamble(this.id, task.readOnly);

    const { events } = await thread.runStreamed(prefix + task.prompt, {
      signal: ctx.signal,
    });

    let threadId: string | undefined;
    let lastMessage = '';
    for await (const ev of events) {
      switch (ev.type) {
        case 'thread.started':
          threadId = ev.thread_id;
          yield { kind: 'session', sessionId: ev.thread_id };
          break;
        case 'item.completed': {
          const item = ev.item;
          if (item.type === 'agent_message') {
            lastMessage = item.text;
            yield { kind: 'text', text: item.text };
          } else if (item.type === 'command_execution') {
            yield { kind: 'tool', name: 'shell', detail: item.command };
          } else if (item.type === 'file_change') {
            yield { kind: 'tool', name: 'edit', detail: item.changes.map((c) => c.path).join(', ') };
          } else if (item.type === 'mcp_tool_call') {
            yield { kind: 'tool', name: `${item.server}.${item.tool}` };
          } else if (item.type === 'error') {
            // Codex 把配置提示（如启用了实验特性）也作为 error item 发出，不影响执行，直接忽略
            if (!/^Under-development features enabled/i.test(item.message)) {
              yield { kind: 'error', text: item.message };
            }
          }
          break;
        }
        case 'turn.failed':
          throw new Error(`Codex 执行失败：${ev.error.message}`);
        case 'error':
          throw new Error(`Codex 错误：${ev.message}`);
      }
    }
    yield { kind: 'done', output: lastMessage, sessionId: threadId ?? thread.id ?? undefined };
  }
}
