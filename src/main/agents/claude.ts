import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent, AgentHealth, TaskSpec } from '@shared/types';
import { CLAUDE_LOGIN_ERROR, claudeToken } from '../quota/claude';
import { locateCli, type CliLocateResult } from './cliLocator';
import { collaborationPreamble, omitEnvironmentKeys, type AgentAdapter, type RunContext } from './types';

const CLAUDE_PROVIDERS = ['BEDROCK', 'VERTEX', 'FOUNDRY', 'MANTLE', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD'];
const TEAM_MCP_TIMEOUT_MS = 4 * 3600 * 1000;

async function hasWindowsLogin(): Promise<boolean> {
  const hasValue = (value: unknown): boolean => typeof value === 'string' && !!value.trim();
  const hasProvider = (env?: Record<string, unknown> | null): boolean =>
    CLAUDE_PROVIDERS.some((provider) => /^(1|true|yes|on)$/i.test(String(env?.['CLAUDE_CODE_USE_' + provider] ?? '')));
  const hasKey = (env?: Record<string, unknown> | null): boolean =>
    ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some((key) => hasValue(env?.[key]));
  if (hasKey(process.env) || hasProvider(process.env)) return true;
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const contents = await readFile(join(configDir, 'settings.json'), 'utf8');
    const settings = JSON.parse(contents.replace(/^\uFEFF/, '')) as { env?: Record<string, unknown>; apiKeyHelper?: unknown } | null;
    if (hasKey(settings?.env) || hasProvider(settings?.env) || hasValue(settings?.apiKeyHelper)) return true;
  } catch {
    // 配置缺失或无效时继续检查 OAuth 凭据。
  }
  return !!await claudeToken().catch(() => undefined);
}

/** Claude：通过 Claude Agent SDK 调用本机 Claude Code CLI，复用本机 ~/.claude 登录状态 */
export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude' as const;

  constructor(private readonly locate: () => Promise<CliLocateResult> = () => locateCli('claude')) {}

  async health(): Promise<AgentHealth> {
    const { found, searchedSummary } = await this.locate();
    if (!found) {
      return {
        id: this.id,
        installed: false,
        loggedIn: false,
        label: '未安装',
        detail: searchedSummary,
      };
    }
    const configDir = join(homedir(), '.claude');
    const loggedIn = process.platform === 'win32'
      ? await hasWindowsLogin()
      : existsSync(configDir) || !!process.env.ANTHROPIC_API_KEY;
    return {
      id: this.id,
      installed: true,
      loggedIn,
      ...(found.version ? { version: found.version } : {}),
      binPath: found.path,
      binSource: found.source,
      ...(loggedIn ? { detail: '沿用本机 Claude 登录信息' } : { label: '未登录', detail: CLAUDE_LOGIN_ERROR }),
    };
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const { found } = await this.locate();
    if (!found) {
      throw new Error('本机找不到 Claude Code。请先安装，或在左侧 Agent 面板选择已有路径。');
    }

    const abortController = new AbortController();
    const onAbort = (): void => abortController.abort();
    if (ctx.signal.aborted) {
      abortController.abort();
      throw new Error('已取消');
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const q = query({
      prompt: (ctx.skipPreamble ? '' : collaborationPreamble(this.id, task.readOnly)) + task.prompt,
      options: {
        pathToClaudeCodeExecutable: found.path,
        cwd: task.cwd,
        resume: task.resumeSessionId,
        model: task.model,
        effort: task.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
        // ask：编辑文件和运行命令都经 canUseTool 交给界面批准；
        // auto：编辑自动放行，命令仍经 canUseTool（平台按风险决定是否询问）；full：全部放行。
        // 共享上下文、团队工具和只读工具始终直接放行
        ...claudePermissions(task.readOnly ? 'ask' : ctx.permissionMode),
        allowedTools: ['mcp__hub', 'mcp__team', 'Read', 'Glob', 'Grep'],
        disallowedTools: task.readOnly ? ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash'] : undefined,
        canUseTool: async (toolName, input) => {
          const ok = ctx.requestPermission ? await ctx.requestPermission(toolName, input) : false;
          return ok
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: ctx.requestPermission ? '用户拒绝了这次操作' : '无界面运行，未获批准' };
        },
        abortController,
        settingSources: ['user', 'project'],
        systemPrompt: { type: 'preset', preset: 'claude_code', append: ctx.systemPromptAppend },
        // alwaysLoad：hub 与 team 工具直接出现在工具列表中；team 配 4h 硬超时覆盖长耗时子任务
        mcpServers: {
          hub: { type: 'http', url: ctx.mcpUrl, alwaysLoad: true },
          ...(ctx.teamMcpUrl
            ? { team: { type: 'http', url: ctx.teamMcpUrl, alwaysLoad: true, timeout: TEAM_MCP_TIMEOUT_MS } }
            : {}),
        },
        ...(ctx.textOnly && {
          resume: undefined,
          tools: [],
          allowedTools: [],
          settingSources: [],
          strictMcpConfig: true,
          mcpServers: {},
          persistSession: false,
          maxTurns: 1,
          permissionMode: 'dontAsk' as const,
          canUseTool: async () => ({ behavior: 'deny' as const, message: '设计会话已关闭工具' }),
          systemPrompt: ctx.systemPromptAppend ?? '',
          env: omitEnvironmentKeys(process.env, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
            'CLAUDECODE', ...CLAUDE_PROVIDERS.map((name) => `CLAUDE_CODE_USE_${name}`)]),
          spawnClaudeCodeProcess: ({ command, args, ...opts }) => spawn(command, args, { ...opts, windowsHide: true }),
        }),
      },
    });

    try {
      for await (const msg of q) {
        yield* translate(msg);
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      q.close();
    }
  }
}

function claudePermissions(mode: RunContext['permissionMode']): {
  permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions';
  allowDangerouslySkipPermissions?: boolean;
} {
  if (mode === 'full') return { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true };
  if (mode === 'ask') return { permissionMode: 'default' };
  return { permissionMode: 'acceptEdits' };
}

function* translate(msg: SDKMessage): Generator<AgentEvent> {
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init') yield { kind: 'session', sessionId: msg.session_id };
      return;
    case 'assistant':
      if (msg.error === 'authentication_failed') throw new Error(CLAUDE_LOGIN_ERROR);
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
