import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent, AgentHealth, TaskSpec } from '@shared/types';
import { collaborationPreamble, type AgentAdapter, type RunContext } from './types';

/** Claude：通过 Claude Agent SDK（内置 Claude Code 运行时）驱动，复用本机 ~/.claude 登录状态 */
export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude' as const;

  async health(): Promise<AgentHealth> {
    const configDir = join(homedir(), '.claude');
    const loggedIn = existsSync(configDir) || !!process.env.ANTHROPIC_API_KEY;
    return {
      id: this.id,
      installed: true, // SDK 自带运行时
      loggedIn,
      detail: loggedIn ? '使用本机 Claude 登录' : '未找到 ~/.claude，请先在终端运行 claude 登录',
    };
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const abortController = new AbortController();
    ctx.signal.addEventListener('abort', () => abortController.abort(), { once: true });

    const q = query({
      prompt: collaborationPreamble(this.id) + task.prompt,
      options: {
        cwd: task.cwd,
        resume: task.resumeSessionId,
        // acceptEdits 只自动放行文件编辑；MCP 工具需单独放行，否则无界面运行时会被直接拒绝
        permissionMode: 'acceptEdits',
        allowedTools: ['mcp__hub'],
        abortController,
        settingSources: ['user', 'project'],
        // alwaysLoad：hub 工具直接出现在工具列表中，省去一次 ToolSearch
        mcpServers: { hub: { type: 'http', url: ctx.mcpUrl, alwaysLoad: true } },
      },
    });

    for await (const msg of q) {
      yield* translate(msg);
    }
  }
}

function* translate(msg: SDKMessage): Generator<AgentEvent> {
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init') yield { kind: 'session', sessionId: msg.session_id };
      return;
    case 'assistant':
      for (const block of msg.message.content) {
        if (block.type === 'text' && block.text.trim()) yield { kind: 'text', text: block.text };
        else if (block.type === 'tool_use') {
          yield { kind: 'tool', name: block.name, detail: summarize(block.input) };
        }
      }
      return;
    case 'result':
      if (msg.subtype === 'success') {
        yield { kind: 'done', output: msg.result, sessionId: msg.session_id };
      } else {
        throw new Error(`Claude 执行失败：${msg.subtype}`);
      }
      return;
  }
}

function summarize(input: unknown): string {
  const s = JSON.stringify(input);
  return s.length > 160 ? s.slice(0, 160) + '…' : s;
}
