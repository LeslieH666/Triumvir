import { existsSync, statSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { Codex, type ThreadEvent, type ThreadOptions } from '@openai/codex-sdk';
import type { AgentEvent, AgentHealth, TaskSpec } from '@shared/types';
import { CodexDesignError } from './codex-diagnostic';
import { locateCli, type CliLocateResult } from './cliLocator';
import { collaborationPreamble, omitEnvironmentKeys, type AgentAdapter, type RunContext } from './types';

const TEAM_MCP_TIMEOUT_SEC = 14400; // 4 小时，覆盖长耗时成员分派与两阶段方案评审

function defaultIsDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 根据实际使用的 Codex 二进制路径推算配套工具目录（例如内置 `rg` 所在的 `codex-path` / `path`）：
 * - npm 新版布局：`vendor/<triple>/bin/codex(.exe)` -> `vendor/<triple>/codex-path`
 * - npm 旧版布局：`vendor/<triple>/codex/codex(.exe)` -> `vendor/<triple>/path`
 * - ChatGPT 桌面版：`codex-cli/bin/codex`（或 `codex-cli/CodexCLI.app/Contents/MacOS/codex`）-> `codex-cli/codex-path`
 * - Windows Codex 桌面版：`Codex/bin/<hash>/codex.exe` -> `Codex/codex-path`（若存在）
 * 参考 `@openai/codex-sdk/dist/index.js` 中 `resolveNativePackage` 与 `prependPathDirs` 逻辑。
 */
export function resolveCodexCompanionPathDirs(
  binPath: string,
  opts?: { platform?: NodeJS.Platform; isDirectory?: (p: string) => boolean },
): string[] {
  const platform = opts?.platform ?? process.platform;
  const isDir = opts?.isDirectory ?? defaultIsDirectory;
  const pathApi = platform === 'win32' ? win32 : posix;
  const binDir = pathApi.dirname(binPath);

  const candidates: string[] = [
    pathApi.resolve(binDir, '..', 'codex-path'),
    pathApi.resolve(binDir, '..', 'path'),
    pathApi.resolve(binDir, 'codex-path'),
    pathApi.resolve(binDir, 'path'),
    pathApi.resolve(binDir, '..', '..', 'codex-path'),
    pathApi.resolve(binDir, '..', '..', 'path'),
  ];

  // macOS 直接选中嵌套 bundle 内二进制（如 CodexCLI.app/Contents/MacOS/codex）时，回到 .app 同级查 codex-path
  if (platform !== 'win32' && /\.app\/Contents\/MacOS$/i.test(binDir)) {
    candidates.push(
      pathApi.resolve(binDir, '..', '..', '..', 'codex-path'),
      pathApi.resolve(binDir, '..', '..', '..', 'path'),
    );
  }

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of candidates) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isDir(dir)) dirs.push(dir);
  }
  return dirs;
}

/**
 * 构造传给 `new Codex({ env })` 的环境变量：
 * - 当检测到配套工具目录（如 `codex-path`）时，完整保留原环境变量并把配套目录前置到 PATH；
 * - 注意 `@openai/codex-sdk` 传入 `env` 后不再继承 `process.env`，因此必须完整拷贝 `baseEnv` 中已定义的键；
 * - 若不存在配套目录则返回 `undefined`，由 SDK 按默认行为继承 `process.env`。
 */
export function buildCodexEnv(
  binPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: { platform?: NodeJS.Platform; isDirectory?: (p: string) => boolean },
): Record<string, string> | undefined {
  const platform = opts?.platform ?? process.platform;
  const pathDirs = resolveCodexCompanionPathDirs(binPath, opts);
  if (pathDirs.length === 0) return undefined;

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) env[k] = v;
  }

  const delimiter = platform === 'win32' ? ';' : ':';
  let pathKey = 'PATH';
  if (platform === 'win32') {
    const matchingKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
    pathKey = matchingKeys.includes('Path') ? 'Path' : matchingKeys.at(-1) ?? 'PATH';
    for (const k of matchingKeys) {
      if (k !== pathKey) delete env[k];
    }
  }

  const norm = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p);
  const prependSet = new Set(pathDirs.map(norm));
  const existing = (env[pathKey] ?? '')
    .split(delimiter)
    .filter((entry) => entry.length > 0 && !prependSet.has(norm(entry)));
  env[pathKey] = [...pathDirs, ...existing].join(delimiter);
  return env;
}

/** Codex：通过 @openai/codex-sdk 调用本机 Codex CLI，复用本机 ~/.codex 登录状态 */
export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;

  constructor(private readonly locate: () => Promise<CliLocateResult> = () => locateCli('codex')) {}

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
    const loggedIn = existsSync(join(homedir(), '.codex', 'auth.json')) || !!process.env.OPENAI_API_KEY;
    return {
      id: this.id,
      installed: true,
      loggedIn,
      ...(found.version ? { version: found.version } : {}),
      binPath: found.path,
      binSource: found.source,
      detail: loggedIn ? '沿用本机 Codex 登录信息' : '请在终端运行 codex login 后刷新。',
    };
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const { found } = await this.locate();
    if (!found) {
      const message = '本机找不到 Codex。请先安装，或在左侧 Agent 面板选择已有路径。';
      if (ctx.textOnly || ctx.designImage) throw new CodexDesignError(message);
      throw new Error(message);
    }
    if (ctx.textOnly || ctx.designImage) {
      const events = designEvents(found.path, task, ctx);
      yield* translateEvents(events, () => undefined, true);
      return;
    }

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
    const codexEnv = buildCodexEnv(found.path);
    // 注：@openai/codex-sdk 内部 spawn 未透传 windowsHide（SDK 原有行为），本轮不做额外封装处理。
    const codex = new Codex({
      codexPathOverride: found.path,
      ...(codexEnv ? { env: codexEnv } : {}),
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
    yield* translateEvents(events, () => thread.id ?? undefined);
  }
}

async function* translateEvents(
  events: AsyncIterable<ThreadEvent>, fallbackId: () => string | undefined, textOnly = false,
): AsyncIterable<AgentEvent> {
  let threadId: string | undefined;
  let lastMessage = '';
  for await (const ev of events) {
    switch (ev.type) {
      case 'thread.started':
        threadId = ev.thread_id;
        yield { kind: 'session', sessionId: ev.thread_id };
        break;
      case 'item.started':
        if (textOnly && ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(ev.item.type)) {
          yield { kind: 'tool', name: ev.item.type };
        }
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
  yield { kind: 'done', output: lastMessage, sessionId: threadId ?? fallbackId() };
}

const authStorage = 'cli_auth_credentials_store="auto"';

async function assertCodexSubscription(bin: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  // Use the same credential storage and scrubbed environment as exec. New CLIs reject force_login_method via -c.
  const output = await new Promise<string>((resolve, reject) => {
    execFile(bin, ['login', 'status', '--config', authStorage], {
      cwd, env, signal, windowsHide: true, timeout: 5000, maxBuffer: 16_384,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new CodexDesignError('无法确认 Codex 的 ChatGPT 订阅登录', [stderr, stdout, stderr || stdout ? '' : error.message]));
      } else {
        resolve(stdout + '\n' + stderr);
      }
    });
  }).catch((error: unknown) => {
    signal.throwIfAborted();
    throw error;
  });
  signal.throwIfAborted();
  if (!/^Logged in using ChatGPT\s*$/im.test(output)) {
    throw new CodexDesignError('Codex 设计需要使用 ChatGPT 登录', [output]);
  }
}

// SDK 不暴露忽略用户配置、临时会话或 windowsHide；设计模式仍复用同一本机 CLI 和事件适配。
async function* designEvents(bin: string, task: TaskSpec, ctx: RunContext): AsyncIterable<ThreadEvent> {
  ctx.signal.throwIfAborted();
  const env = omitEnvironmentKeys(buildCodexEnv(bin) ?? process.env,
    ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'CODEX_BASE_URL', 'CODEX_ACCESS_TOKEN', 'CHATGPT_ACCESS_TOKEN']);
  await assertCodexSubscription(bin, task.cwd, env, ctx.signal);
  const disabled = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'view_image'];
  const args = [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--sandbox', 'read-only', '--config', 'approval_policy="never"', '--config', 'web_search="disabled"',
    '--config', authStorage,
    ctx.designImage ? '--enable' : '--disable', 'image_generation',
    ...(ctx.designImage?.referencePaths.flatMap((file) => ['--image', file]) ?? []),
    ...disabled.flatMap((feature) => ['--disable', feature]),
    ...(task.model ? ['--model', task.model] : []),
    ...(task.effort ? ['--config', `model_reasoning_effort=${JSON.stringify(task.effort)}`] : []),
    '-',
  ];
  const child = spawn(bin, args, { cwd: task.cwd, env, windowsHide: true });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let processError: Error | undefined;
  child.on('error', (error) => { processError = error; });
  let forceStop: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (forceStop || child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    forceStop = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2000);
    forceStop.unref();
  };
  ctx.signal.addEventListener('abort', stop, { once: true });
  if (ctx.signal.aborted) stop();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr = (stderr + data).slice(-1500); });
  child.stdin.on('error', () => {});
  child.stdin.end([ctx.systemPromptAppend, task.prompt].filter(Boolean).join('\n\n'));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    let turnError: string | undefined;
    for await (const line of lines) {
      let event: ThreadEvent;
      try {
        event = JSON.parse(line) as ThreadEvent;
      } catch {
        // CLI 也可能把诊断文字写到 stdout。
        continue;
      }
      if (event?.type === 'turn.failed') turnError = event.error.message;
      else if (event?.type === 'error') turnError = event.message;
      else if (event?.type) yield event;
    }
    const { code, signal } = await exited;
    ctx.signal.throwIfAborted();
    if (code !== 0 || turnError || processError) {
      throw new CodexDesignError(`Codex 设计会话退出（${code ?? signal ?? '无退出码'}）`,
        [processError?.message ?? '', turnError ?? '', stderr]);
    }
  } finally {
    lines.close();
    stop();
    // close 在进程退出且标准流关闭后发出，随后才允许清理其 cwd。
    await exited;
    clearTimeout(forceStop);
    ctx.signal.removeEventListener('abort', stop);
  }
}
