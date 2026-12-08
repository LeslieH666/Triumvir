import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AgentEvent, AgentHealth, AgentMediaArtifact, TaskSpec } from '@shared/types';
import { collaborationPreamble, SessionNotFoundError, type AgentAdapter, type RunContext } from './types';

const execFileP = promisify(execFile);
const AG_HOME = join(homedir(), '.gemini', 'antigravity');
const DAEMON_DIR = join(AG_HOME, 'daemon');
const IS_WINDOWS = process.platform === 'win32';
const WIN_APP_DIRS = [
  join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs'),
  process.env.ProgramFiles,
  process.env['ProgramFiles(x86)'],
].flatMap((root) => root ? [join(root, 'antigravity')] : []);
const APPS = IS_WINDOWS ? WIN_APP_DIRS.map((dir) => join(dir, 'Antigravity.exe')) : ['/Applications/Antigravity.app'];
const POLL_MS = 3000;
const CHAT_IMAGE_WAIT_MS = 30_000;
const DESIGN_IMAGE_WAIT_MS = 180_000;
const IMAGE_POLL_TIMEOUT_MS = 2_000;
const MAX_UNAVAILABLE_IMAGE_POLLS = 5;
const TIMEOUT_MS = 30 * 60 * 1000;
const DISCOVERY_TTL_MS = 4000;
const PROMPT_ARG_LIMIT = 24000;
const DISCOVERY_TIMEOUT = 'Antigravity 语言服务探测超时，请稍后重试';
const OFFLINE = '未检测到正在运行的 Antigravity，请先打开 Antigravity 后重试';

export function antigravityTextModel(
  model: string | undefined, prompt: string, platform = process.platform,
): string | undefined {
  // Windows 的 agentapi 通过 argv 收取提示词。超长时改走默认模型的 JSON RPC。
  if (platform === 'win32' && JSON.stringify(prompt).length > PROMPT_ARG_LIMIT) return undefined;
  return model;
}

export interface Endpoint {
  address: string; // host:port，无 scheme
  csrfToken: string;
  file: string;
}

type Discovery = Endpoint | { error: string };
let cachedEndpoint: { endpoint: Endpoint; expiresAt: number } | undefined;
let pendingDiscovery: Promise<Discovery> | undefined;
/** 正在运行的 Antigravity 会话（conversationId -> endpoint），用于退出或取消时中止远端会话 */
const activeConversations = new Map<string, Endpoint>();

/** 返回已安装的 Antigravity 可执行路径（macOS 为 .app，Windows 为 Antigravity.exe） */
export function findAntigravityApp(): string | undefined {
  return APPS.find((p) => existsSync(p));
}

/** 清除端点缓存，用于启动应用后立即重新探测 */
export function clearDiscoveryCache(): void {
  cachedEndpoint = undefined;
}

/** 尝试中止单个正在运行的 Antigravity 会话（忽略失败） */
async function cancelConversation(ep: Endpoint, conversationId: string): Promise<void> {
  const signal = AbortSignal.timeout(3000);
  try {
    await callLanguageServer(ep, 'CancelCascadeInvocation', { cascadeId: conversationId }, signal);
  } catch {
    try {
      await call(ep, 'CancelConversation', { conversationId }, signal);
    } catch {
      // 忽略取消失败（会话可能已自然结束或应用已退出）
    }
  }
}

/** 退出 Triumvir 时取消所有仍在运行的 Antigravity 会话 */
export async function cancelActiveAntigravityConversations(): Promise<void> {
  const entries = [...activeConversations.entries()];
  activeConversations.clear();
  await Promise.allSettled(entries.map(([id, ep]) => cancelConversation(ep, id)));
}

/**
 * Antigravity：调用其本地语言服务暴露的 ConversationService（Connect HTTP+JSON）。
 *
 * 该 API 文档内嵌在 Antigravity 的 language_server 中：
 *   POST http://<LS_ADDRESS>/product.v1.ConversationService/<Method>
 *   headers: Content-Type: application/json / Connect-Protocol-Version: 1 /
 *            x-antigravity-csrf-token: <token>
 *   CreateConversation {title, tags, model, prompt:[{text}]} -> {conversation}
 *   GetConversation {conversationId} -> Conversation（state.runState: RUN_STATE_IDLE|RUNNING|CANCELLING）
 *
 * Antigravity 只把地址和 token 注入它自己启动的进程（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN），
 * 外部程序需要从运行时生成的发现文件 ~/.gemini/antigravity/daemon/hub_<port>.json 读取。
 *
 * 发现文件实际字段：pid / httpsPort / httpPort / lsVersion / csrfToken（已确认）。
 * 对话正文通过 LanguageServerService/GetCascadeTrajectorySteps 读取（PLANNER_RESPONSE 即 Gemini 的回复）。
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity' as const;

  async health(): Promise<AgentHealth> {
    try {
      const ep = await discover();
      if (!('error' in ep)) {
        return { id: this.id, installed: true, loggedIn: true, detail: `语言服务 ${ep.address}（${ep.file}）` };
      }
      const installed = APPS.some((path) => existsSync(path));
      if (ep.error === OFFLINE && !installed) {
        return { id: this.id, installed, loggedIn: false, label: '未安装', detail: '请先安装 Antigravity' };
      }
      return { id: this.id, installed, loggedIn: false, label: ep.error === DISCOVERY_TIMEOUT ? '探测超时' : '未运行', detail: ep.error };
    } catch {
      return { id: this.id, installed: APPS.some((path) => existsSync(path)), loggedIn: false, label: '未运行', detail: OFFLINE };
    }
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const ep = await discover(ctx.signal);
    if ('error' in ep) throw new Error(ep.error);

    if (ctx.designImage) {
      yield* this.runConversation({ ...task, model: undefined, resumeSessionId: undefined }, ctx, ep, task.prompt);
      return;
    }
    if (ctx.textOnly) {
      const prompt = [ctx.systemPromptAppend, task.prompt].filter(Boolean).join('\n\n');
      const model = antigravityTextModel(task.model, prompt);
      yield* this.runConversation({ ...task, model, resumeSessionId: undefined }, ctx, ep, prompt);
      return;
    }

    // Antigravity 外部创建的对话不属于任何项目：文件需要用绝对路径写入工作目录（已验证可行）
    // Antigravity 不支持按任务动态注入 MCP 配置，因此在非只读任务中附上本任务的已认证 HTTP MCP 地址与调用说明
    const mcpBlock = !task.readOnly && ctx.mcpUrl
      ? [
          `本任务专属共享上下文 MCP 地址（已绑定你的任务身份与凭证，请勿泄露）：${ctx.mcpUrl}`,
          '若当前会话未挂载 hub MCP 工具，可直接向上述地址发送 Streamable HTTP JSON-RPC POST 请求（Header: Content-Type: application/json, Accept: application/json, text/event-stream），调用 tools/call（name: context_list / context_read / context_write，arguments: {key, value?, scope?: "chat"|"project", expectedVersion?}）。',
          '',
        ].join('\n')
      : '';
    const prompt =
      collaborationPreamble(this.id, task.readOnly) +
      mcpBlock +
      `工作目录：${task.cwd}\n所有文件都用绝对路径读写在该目录下（例如 ${join(task.cwd, 'web', 'index.html')}），不要写到其他位置。\n\n` +
      task.prompt;

    // 默认模型走 JSON RPC；只有 agentapi 的 argv 受命令行长度限制。
    const needsFile = (task.resumeSessionId || task.model) &&
      (prompt.length > PROMPT_ARG_LIMIT || (IS_WINDOWS && JSON.stringify(prompt).length > PROMPT_ARG_LIMIT));
    if (!needsFile) {
      yield* this.runConversation(task, ctx, ep, prompt);
      return;
    }

    const dir = await mkdtemp(resolve(task.cwd, '.triumvir-prompt-'));
    const file = join(dir, 'prompt.md');
    try {
      await writeFile(file, prompt, { flag: 'wx', mode: 0o600, signal: ctx.signal });
      yield* this.runConversation(task, ctx, ep, `请先用文件读取工具完整读取任务文件 ${file}（必要时分段读到末尾），然后按照文件里的指令执行。`);
    } finally {
      await unlink(file).catch(() => {});
      await rmdir(dir).catch(() => {});
    }
  }

  private async *runConversation(task: TaskSpec, ctx: RunContext, ep: Endpoint, prompt: string): AsyncIterable<AgentEvent> {
    let conversationId = task.resumeSessionId;
    if (conversationId) {
      // ConversationService 没有发送消息的方法；追问走 agentapi send-message，并注入连接信息
      // 仅针对 send-message 自身明确指向该会话不存在的错误转换为 SessionNotFoundError，避免轮询/权限调用误判（评审 #10）
      try {
        await agentapi(['send-message', conversationId, prompt], ep, ctx.signal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          !ctx.signal.aborted &&
          /(?:conversation[\s_-]*(?:not[\s_-]*found|does not exist)|no such conversation|HTTP\s*404|NOT_FOUND)/i.test(msg)
        ) {
          throw new SessionNotFoundError('antigravity', conversationId, msg);
        }
        throw err;
      }
    } else if (task.model) {
      // ConversationService 的 model 字段取值未确认；指定模型时改用文档明确的 agentapi new-conversation --model
      const out = await agentapi(['new-conversation', `--model=${task.model}`, '--title=Triumvir task', prompt], ep, ctx.signal,
        ctx.textOnly ? task.cwd : undefined);
      conversationId = parseConversationId(out);
      if (!conversationId) throw new Error(`agentapi 未返回会话 ID：${out.slice(0, 300)}`);
    } else {
      const res = await call<{ conversation?: { id?: string } }>(ep, 'CreateConversation', {
        title: 'Triumvir task',
        tags: ['agenthub'],
        prompt: [{ text: prompt }],
      }, ctx.signal);
      conversationId = res.conversation?.id;
      if (!conversationId) throw new Error(`Antigravity 未返回会话 ID：${JSON.stringify(res).slice(0, 300)}`);
    }
    yield { kind: 'session', sessionId: conversationId };
    yield { kind: 'status', text: '已提交给 Antigravity，等待完成…' };

    activeConversations.set(conversationId, ep);
    const imageChildren = new Set<string>();
    const finishedChildren = new Set<string>();
    const media = new Map<string, AgentMediaArtifact>();
    const trackImageChildren = (steps: Step[]): void => {
      if (ctx.textOnly) return;
      for (const id of imageSubagentIds(steps, task.resumeSessionId ? prompt : undefined)) {
        if (id !== conversationId) imageChildren.add(id);
      }
    };
    let cancelSent = false;
    const ensureCancel = async (): Promise<void> => {
      if (cancelSent) return;
      cancelSent = true;
      const children = [...imageChildren].filter((id) => !finishedChildren.has(id));
      await Promise.all([conversationId!, ...children].map((id) => cancelConversation(ep, id)));
    };
    const onAbort = (): void => {
      void ensureCancel();
    };
    if (ctx.signal.aborted) {
      await ensureCancel();
      activeConversations.delete(conversationId);
      throw new Error('已取消');
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    let completedNormally = false;
    try {
    const started = Date.now();
    let waitingForImagesSince: number | undefined;
    const unavailableImagePolls = new Map<string, number>();
    let seenSteps = 0;
    let lastReply = '';
    let lastState = '';
    let sawRunning = false;
    let idlePolls = 0;
    let answeredStep = -1;
    let notifiedStep = -1;
    while (Date.now() - started < TIMEOUT_MS) {
      await sleep(POLL_MS, undefined, { signal: ctx.signal });
      // 读取新完成的步骤：回复作为文本、其余步骤作为工具调用展示
      const steps = await stepsOf(ep, conversationId, ctx.signal);
      trackImageChildren(steps);
      if (steps.slice(seenSteps).some((step) => blockedDesignStep(step, ctx))) {
        yield { kind: 'tool', name: 'Antigravity' };
        return;
      }
      for (; seenSteps < steps.length; seenSteps++) {
        const st = steps[seenSteps];
        if (st.status !== 'CORTEX_STEP_STATUS_DONE') break;
        const reply = (st.plannerResponse?.modifiedResponse || st.plannerResponse?.response || '').trim();
        if (st.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
          if (reply) {
            lastReply = reply;
            yield { kind: 'text', text: reply };
          }
          for (const tc of st.plannerResponse?.toolCalls ?? []) {
            yield { kind: 'tool', name: tc.name ?? 'tool', detail: toolDetail(tc.argumentsJson) };
          }
        }
      }
      // Antigravity 在等待用户批准（如写入项目外的文件）：转成本应用的权限卡片，由用户决定
      const waiting = steps.findIndex((st) => st.status === 'CORTEX_STEP_STATUS_WAITING');
      if (waiting >= 0 && waiting !== answeredStep) {
        const st = steps[waiting];
        const perm = st.requestedInteraction?.permission;
        const info = st.metadata?.sourceTrajectoryStepInfo;
        if (perm && info?.trajectoryId && ctx.requestPermission) {
          answeredStep = waiting;
          const tool = st.metadata?.toolCall?.name ?? perm.resource?.action ?? 'permission';
          yield { kind: 'status', text: `Gemini 请求权限：${perm.actionDescription ?? tool}` };
          const allow = await ctx.requestPermission(tool, {
            file_path: perm.resource?.target ?? perm.actionDescription ?? tool,
          });
          // 语言服务版本的请求字段是 cascadeId（远程代理版本是 conversationId，多余字段会被忽略）
          await callLanguageServer(ep, 'HandleCascadeUserInteraction', {
            cascadeId: conversationId,
            conversationId,
            interaction: {
              trajectoryId: info.trajectoryId,
              stepIndex: info.stepIndex ?? waiting,
              permission: { allow, scope: 'PERMISSION_SCOPE_ONCE' },
            },
          }, ctx.signal);
          yield { kind: 'status', text: allow ? '已批准，Gemini 继续执行' : '已拒绝该操作' };
          continue;
        } else if (waiting !== notifiedStep) {
          notifiedStep = waiting;
          yield { kind: 'status', text: 'Gemini 正在等待确认，请在 Antigravity 中处理' };
        }
      }
      const conv = await call<Conversation>(ep, 'GetConversation', { conversationId }, ctx.signal);
      const state = conv.state?.runState ?? 'UNKNOWN';
      if (state !== lastState) {
        lastState = state;
        yield { kind: 'status', text: `Antigravity：${STATE_LABEL[state] ?? state}` };
      }
      if (state === 'RUN_STATE_RUNNING' || state === 'RUN_STATE_CANCELLING') {
        waitingForImagesSince = undefined;
        sawRunning = true;
        idlePolls = 0;
      } else if (state === 'RUN_STATE_IDLE') {
        idlePolls++;
        // 见过运行态后回到空闲 = 完成；若一直没捕捉到运行态（任务极快），连续空闲 2 次也视为完成
        if (sawRunning || idlePolls >= 2) {
          // 再读一次，避免漏掉最后一步
          const latestSteps = await stepsOf(ep, conversationId, ctx.signal);
          const finalSteps = latestSteps.slice(seenSteps);
          if (finalSteps.some((step) => blockedDesignStep(step, ctx))) {
            yield { kind: 'tool', name: 'Antigravity' };
            return;
          }
          trackImageChildren(latestSteps);
          const pending = [...imageChildren].filter((id) => !finishedChildren.has(id));
          if (pending.length) {
            const now = Date.now();
            waitingForImagesSince ??= now;
            const remaining = (ctx.designImage ? DESIGN_IMAGE_WAIT_MS : CHAT_IMAGE_WAIT_MS) -
              (now - waitingForImagesSince);
            const results = remaining > 0
              ? await Promise.all(pending.map((id) => imageSubagentResult(ep, id, ctx.signal,
                Math.min(IMAGE_POLL_TIMEOUT_MS, remaining), !!ctx.designImage)))
              : pending.map(() => ({ kind: 'missing' as const }));
            let receivedCompletion = false;
            for (const [index, result] of results.entries()) {
              const id = pending[index];
              if (result.kind === 'complete') {
                for (const artifact of result.media) media.set(artifact.path, artifact);
                finishedChildren.add(id);
                receivedCompletion = true;
              } else if (result.kind === 'running') {
                unavailableImagePolls.delete(id);
              } else {
                const attempts = (unavailableImagePolls.get(id) ?? 0) + 1;
                unavailableImagePolls.set(id, attempts);
                if (result.kind === 'missing' || attempts >= MAX_UNAVAILABLE_IMAGE_POLLS) {
                  if (ctx.designImage) throw new ImageSubagentUnavailableError();
                  finishedChildren.add(id);
                }
              }
            }
            if (pending.some((id) => !finishedChildren.has(id)) || receivedCompletion) {
              // 子会话结果送达后，至少再确认两轮空闲，允许父会话收到回调后恢复运行。
              if (receivedCompletion) {
                sawRunning = false;
                idlePolls = 0;
              }
              continue;
            }
          }
          for (const st of finalSteps) {
            const reply = (st.plannerResponse?.modifiedResponse || st.plannerResponse?.response || '').trim();
            if (st.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && reply) {
              lastReply = reply;
              yield { kind: 'text', text: reply };
            }
          }
          const output = lastReply || '（Gemini 没有给出文字回复，请在 Antigravity 中查看完整对话）';
          completedNormally = true;
          yield { kind: 'done', output, sessionId: conversationId, ...(media.size ? { media: [...media.values()] } : {}) };
          return;
        }
      }
    }
    await ensureCancel();
    throw new Error('Antigravity 任务超时（30 分钟）');
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      if (!completedNormally) {
        await ensureCancel();
      }
      activeConversations.delete(conversationId);
    }
  }
}

interface Conversation {
  id?: string;
  state?: { summary?: string; runState?: string; updateTime?: string };
}

interface Step {
  type: string;
  status: string;
  userInput?: { userResponse?: string; items?: { text?: string }[] };
  invokeSubagent?: {
    subagents?: { typeName?: string }[];
    results?: { conversationId?: string }[];
  };
  error?: { shortError?: string };
  generateImage?: { modelName?: string; generatedMedia?: { uri?: string; mimeType?: string } };
  plannerResponse?: {
    response?: string;
    modifiedResponse?: string;
    toolCalls?: { name?: string; argumentsJson?: string }[];
  };
  metadata?: {
    toolCall?: { name?: string };
    sourceTrajectoryStepInfo?: { trajectoryId?: string; stepIndex?: number };
  };
  /** 等待用户确认时的请求，回复走 LanguageServerService/HandleCascadeUserInteraction */
  requestedInteraction?: {
    permission?: { resource?: { action?: string; target?: string }; actionDescription?: string };
  };
}

function blockedDesignStep(step: Step, ctx: RunContext): boolean {
  if (!ctx.textOnly && !ctx.designImage) return false;
  if (step.requestedInteraction?.permission) return true;
  const calls = [step.metadata?.toolCall, ...(step.plannerResponse?.toolCalls ?? [])].filter(Boolean);
  if (!ctx.designImage) return calls.length > 0;
  return calls.some((call) => call?.name !== 'invoke_subagent') ||
    (step.type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' &&
      !!step.invokeSubagent?.subagents?.some((agent) => agent.typeName !== 'image-generator'));
}

function imageSubagentIds(steps: Step[], resumedPrompt?: string): string[] {
  const input = steps.findLastIndex((step) => step.type === 'CORTEX_STEP_TYPE_USER_INPUT');
  if (resumedPrompt !== undefined) {
    const userInput = steps[input]?.userInput;
    if (userInput?.userResponse !== resumedPrompt && !userInput?.items?.some((item) => item.text === resumedPrompt)) return [];
  }
  return steps.slice(input + 1).flatMap((step) => {
    if (step.type !== 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') return [];
    const { subagents, results } = step.invokeSubagent ?? {};
    return (results ?? []).flatMap(({ conversationId }, index) =>
      conversationId && subagents?.[index]?.typeName === 'image-generator' ? [conversationId] : []);
  });
}

export class ImageCapacityError extends Error {
  constructor() {
    super('Antigravity 生图服务返回 503（容量不足）');
  }
}

export class ImageSubagentUnavailableError extends Error {
  constructor() {
    super('Antigravity 生图子会话不可用或未及时返回结果，请重试');
  }
}

type ImageSubagentResult = { kind: 'complete'; media: AgentMediaArtifact[] } | { kind: 'running' | 'unavailable' | 'missing' };

async function imageSubagentResult(ep: Endpoint, id: string, signal: AbortSignal,
  timeoutMs: number, reportCapacity: boolean,
): Promise<ImageSubagentResult> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const child = await call<Conversation>(ep, 'GetConversation', { conversationId: id }, requestSignal);
    const state = child.state?.runState;
    if (state === 'RUN_STATE_RUNNING' || state === 'RUN_STATE_CANCELLING') return { kind: 'running' };
    if (state !== 'RUN_STATE_IDLE') return { kind: 'unavailable' };
    const { steps } = await callLanguageServer<{ steps?: Step[] }>(ep, 'GetCascadeTrajectorySteps', { cascadeId: id }, requestSignal);
    const completed = steps?.filter((step) => step.type === 'CORTEX_STEP_TYPE_GENERATE_IMAGE' &&
      ['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_ERROR'].includes(step.status)) ?? [];
    if (!completed.length) return { kind: 'unavailable' }; // 子会话可能刚创建，尚未启动。
    if (reportCapacity && completed.some((step) => step.status === 'CORTEX_STEP_STATUS_ERROR' &&
        /\b503\b/i.test(step.error?.shortError ?? ''))) {
      throw new ImageCapacityError();
    }
    const media = completed.flatMap((step): AgentMediaArtifact[] => {
      if (step.status !== 'CORTEX_STEP_STATUS_DONE') return [];
      const { modelName, generatedMedia } = step.generateImage ?? {};
      if (!generatedMedia?.uri) return [];
      try {
        return [{ kind: 'image', path: fileURLToPath(generatedMedia.uri), uri: generatedMedia.uri,
          mimeType: generatedMedia.mimeType, model: modelName }];
      } catch {
        return [];
      }
    });
    return { kind: 'complete', media };
  } catch (error) {
    if (error instanceof ImageCapacityError) throw error;
    signal.throwIfAborted();
    return { kind: error instanceof Error && /HTTP 404|NOT_FOUND/i.test(error.message) ? 'missing' : 'unavailable' };
  }
}

/** 对话的步骤（即完整记录）：LanguageServerService/GetCascadeTrajectorySteps */
async function stepsOf(ep: Endpoint, conversationId: string, signal: AbortSignal): Promise<Step[]> {
  try {
    return (await callLanguageServer<{ steps?: Step[] }>(ep, 'GetCascadeTrajectorySteps', { cascadeId: conversationId },
      AbortSignal.any([signal, AbortSignal.timeout(10000)]))).steps ?? [];
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

/** 工具参数摘要：优先展示路径 / 命令 */
function toolDetail(json?: string): string | undefined {
  if (!json) return undefined;
  try {
    const a = JSON.parse(json) as Record<string, unknown>;
    const key = Object.keys(a).find((k) => /path|command|commandline|query|url/i.test(k));
    const v = String(key ? a[key] : json);
    return v.length > 160 ? v.slice(0, 160) + '…' : v;
  } catch {
    return json.slice(0, 160);
  }
}

const STATE_LABEL: Record<string, string> = {
  RUN_STATE_IDLE: '空闲',
  RUN_STATE_RUNNING: '运行中',
  RUN_STATE_CANCELLING: '取消中',
};

/** 共享扫描，调用方的取消只中断自己的等待。 */
export async function discover(signal?: AbortSignal): Promise<Discovery> {
  signal?.throwIfAborted();
  if (cachedEndpoint && Date.now() < cachedEndpoint.expiresAt) return cachedEndpoint.endpoint;
  const pending = pendingDiscovery ??= scanEndpoints().then((result) => {
    if (!('error' in result)) cachedEndpoint = { endpoint: result, expiresAt: Date.now() + DISCOVERY_TTL_MS };
    return result;
  }).finally(() => { pendingDiscovery = undefined; });
  if (!signal) return pending;

  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** 优先使用最近更新且能通过语言服务验证的 daemon 文件。 */
async function scanEndpoints(): Promise<Discovery> {
  const deadline = AbortSignal.timeout(10000);
  const files: { file: string; mtime: number }[] = [];
  try {
    for (const name of readdirSync(DAEMON_DIR)) {
      const match = /^hub_(\d+)\.json$/.exec(name);
      if (!match) continue;
      const file = join(DAEMON_DIR, name);
      try {
        files.push({ file, mtime: statSync(file).mtimeMs });
      } catch {
        // 语言服务可能刚删除自己的发现文件。
      }
    }
  } catch {
    // 语言服务尚未创建 daemon 目录。
  }
  files.sort((a, b) => b.mtime - a.mtime);
  let timedOut = false;
  for (const { file } of files) {
    if (deadline.aborted) break;
    const probe = AbortSignal.any([deadline, AbortSignal.timeout(1500)]);
    try {
      const ep = readEndpoint(file);
      if (!ep) continue;
      await callLanguageServer(ep, 'GetCascadeModelConfigData', {}, probe);
      return ep;
    } catch {
      timedOut ||= probe.aborted;
      // 忽略旧文件、损坏文件或已失效的地址与 token。
    }
  }
  return { error: timedOut || deadline.aborted ? DISCOVERY_TIMEOUT : OFFLINE };
}

function readEndpoint(file: string): Endpoint | undefined {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const flat = flatten(raw);
  const pick = (re: RegExp): string | undefined => {
    const k = Object.keys(flat).find((key) => re.test(key));
    return k === undefined ? undefined : String(flat[k]);
  };
  const csrfToken = pick(/csrf/i);
  const pid = Number(pick(/(^|\.)pid$/i));
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
      // EPERM 等情况无法通过信号判断，继续用 HTTP 探测。
    }
  }
  const addr = pick(/(^|\.)(ls_?address|address)$/i);
  const port = pick(/(^|\.)(http_?port|port)$/i) ?? file.match(/hub_(\d+)\.json$/)?.[1];
  const address = addr ? addr.replace(/^https?:\/\//, '') : port ? `127.0.0.1:${port}` : undefined;
  if (!address || !csrfToken) return;
  return { address, csrfToken, file };
}

/** agentapi 输出格式未完全确认：优先解析 JSON 中的 id 字段，否则取第一个 UUID */
function parseConversationId(out: string): string | undefined {
  try {
    const flat = flatten(JSON.parse(out));
    const k = Object.keys(flat).find((key) => /(^|\.)(conversation_?id|id)$/i.test(key));
    if (k) return String(flat[k]);
  } catch {
    // 非 JSON
  }
  return out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
}

function flatten(v: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v)) flatten(val, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) {
    out[prefix] = v;
  }
  return out;
}

async function call<T>(ep: Endpoint, method: string, body: unknown, signal: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`http://${ep.address}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': ep.csrfToken,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal.aborted) throw new Error('已取消');
    throw new Error(`无法连接 Antigravity 语言服务 ${ep.address}：${String(err)}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Antigravity ${method} 失败（HTTP ${res.status}）：${text.slice(0, 500)}`);
  return JSON.parse(text) as T;
}

/** 调用语言服务的 LanguageServerService（只读查询，如模型列表） */
export async function languageServerCall<T>(
  method: string,
  body: unknown = {},
  signal?: AbortSignal,
  endpoint?: Endpoint,
): Promise<T> {
  signal?.throwIfAborted();
  const ep = endpoint ?? await discover(signal);
  if ('error' in ep) throw new Error(ep.error);
  // 这里只重试查询。对话创建、发送和审批均通过固定端点执行一次。
  const requestSignal = signal ?? AbortSignal.timeout(10000);
  try {
    return await callLanguageServer(ep, method, body, requestSignal);
  } catch {
    requestSignal.throwIfAborted();
    if (cachedEndpoint?.endpoint === ep) cachedEndpoint = undefined;
    const refreshed = await discover(requestSignal);
    if ('error' in refreshed) throw new Error(refreshed.error);
    try {
      return await callLanguageServer(refreshed, method, body, requestSignal);
    } catch (err) {
      if (!requestSignal.aborted && cachedEndpoint?.endpoint === refreshed) cachedEndpoint = undefined;
      throw err;
    }
  }
}

async function callLanguageServer<T>(ep: Endpoint, method: string, body: unknown, signal: AbortSignal): Promise<T> {
  const res = await fetch(`http://${ep.address}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': ep.csrfToken,
      'x-codeium-csrf-token': ep.csrfToken,
    },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Antigravity ${method} 失败（HTTP ${res.status}）：${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

function agentapiExecutable(): string {
  const bin = join(AG_HOME, 'bin');
  if (!IS_WINDOWS) return join(bin, 'agentapi');
  try {
    // 提取批处理的 EXE 路径，保持 execFile 直接传递 argv。
    const bat = readFileSync(join(bin, 'agentapi.bat'), 'utf8').replace(/^\uFEFF/, '');
    const match = /^[ \t]*@?(?:call[ \t]+)?(?:"([^"\r\n]*language_server\.exe)"|([^\s"]*language_server\.exe))[ \t]+agentapi\b/im.exec(bat);
    const path = (match?.[1] ?? match?.[2])?.replace(/%~dp0/gi, bin + '\\')
      .replace(/%([a-z_][\w()]*)%/gi, (variable, name: string) => process.env[name] ?? variable);
    if (path && isAbsolute(path) && existsSync(path)) return path;
  } catch {
    // 未生成批处理时尝试安装目录。
  }
  const candidates = WIN_APP_DIRS.map((dir) => join(dir, 'resources', 'bin', 'language_server.exe'));
  return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

async function agentapi(args: string[], ep: Endpoint, signal: AbortSignal, cwd?: string): Promise<string> {
  try {
    const { stdout } = await execFileP(agentapiExecutable(), IS_WINDOWS ? ['agentapi', ...args] : args, {
      signal,
      cwd,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: ep.address, ANTIGRAVITY_CSRF_TOKEN: ep.csrfToken },
    });
    return stdout;
  } catch (err) {
    // agentapi 把错误以 JSON 写到 stdout，execFile 的默认报错只含命令行，需要单独取出
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = (e.stdout || e.stderr || '').trim();
    throw new Error(`agentapi ${args[0]} 失败：${detail.slice(0, 500) || e.message}`);
  }
}
