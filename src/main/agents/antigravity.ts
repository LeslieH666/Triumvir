import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentEvent, AgentHealth, TaskSpec } from '@shared/types';
import { collaborationPreamble, type AgentAdapter, type RunContext } from './types';

const execFileP = promisify(execFile);
const AG_HOME = join(homedir(), '.gemini', 'antigravity');
const DAEMON_DIR = join(AG_HOME, 'daemon');
const AGENTAPI = join(AG_HOME, 'bin', 'agentapi');
const APP = '/Applications/Antigravity.app';
const POLL_MS = 3000;
const TIMEOUT_MS = 30 * 60 * 1000;

interface Endpoint {
  address: string; // host:port，无 scheme
  csrfToken: string;
  file: string;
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
    if (!existsSync(APP)) {
      return { id: this.id, installed: false, loggedIn: false, label: '未安装', detail: `未找到 ${APP}` };
    }
    const ep = discover();
    if ('error' in ep) {
      return { id: this.id, installed: true, loggedIn: false, label: '未运行', detail: ep.error };
    }
    return { id: this.id, installed: true, loggedIn: true, detail: `语言服务 ${ep.address}（${ep.file}）` };
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const ep = discover();
    if ('error' in ep) throw new Error(ep.error);

    // Antigravity 外部创建的对话不属于任何项目：文件需要用绝对路径写入工作目录（已验证可行）
    const prompt =
      collaborationPreamble(this.id, task.readOnly) +
      `工作目录：${task.cwd}\n所有文件都用绝对路径读写在该目录下（例如 ${task.cwd}/web/index.html），不要写到其他位置。\n\n` +
      task.prompt;

    let conversationId = task.resumeSessionId;
    if (conversationId) {
      // ConversationService 没有发送消息的方法；追问走 agentapi send-message，并注入连接信息
      await agentapi(['send-message', conversationId, prompt], ep, ctx.signal);
    } else if (task.model) {
      // ConversationService 的 model 字段取值未确认；指定模型时改用文档明确的 agentapi new-conversation --model
      const out = await agentapi(['new-conversation', `--model=${task.model}`, '--title=Triumvir task', prompt], ep, ctx.signal);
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

    const started = Date.now();
    let seenSteps = 0;
    let lastReply = '';
    let lastState = '';
    let sawRunning = false;
    let idlePolls = 0;
    let answeredStep = -1;
    let notifiedStep = -1;
    while (Date.now() - started < TIMEOUT_MS) {
      await sleep(POLL_MS, ctx.signal);
      // 读取新完成的步骤：回复作为文本、其余步骤作为工具调用展示
      const steps = await stepsOf(conversationId);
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
          await languageServerCall('HandleCascadeUserInteraction', {
            cascadeId: conversationId,
            conversationId,
            interaction: {
              trajectoryId: info.trajectoryId,
              stepIndex: info.stepIndex ?? waiting,
              permission: { allow, scope: 'PERMISSION_SCOPE_ONCE' },
            },
          });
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
        sawRunning = true;
        idlePolls = 0;
      } else if (state === 'RUN_STATE_IDLE') {
        idlePolls++;
        // 见过运行态后回到空闲 = 完成；若一直没捕捉到运行态（任务极快），连续空闲 2 次也视为完成
        if (sawRunning || idlePolls >= 2) {
          // 再读一次，避免漏掉最后一步
          for (const st of (await stepsOf(conversationId)).slice(seenSteps)) {
            const reply = (st.plannerResponse?.modifiedResponse || st.plannerResponse?.response || '').trim();
            if (st.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && reply) {
              lastReply = reply;
              yield { kind: 'text', text: reply };
            }
          }
          const output = lastReply || '（Gemini 没有给出文字回复，请在 Antigravity 中查看完整对话）';
          yield { kind: 'done', output, sessionId: conversationId };
          return;
        }
      }
    }
    throw new Error('Antigravity 任务超时（30 分钟）');
  }
}

interface Conversation {
  id?: string;
  state?: { summary?: string; runState?: string; updateTime?: string };
}

interface Step {
  type: string;
  status: string;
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

/** 对话的步骤（即完整记录）：LanguageServerService/GetCascadeTrajectorySteps */
async function stepsOf(conversationId: string): Promise<Step[]> {
  try {
    return (await languageServerCall<{ steps?: Step[] }>('GetCascadeTrajectorySteps', { cascadeId: conversationId })).steps ?? [];
  } catch {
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

/** 读取最新的 daemon/hub_<port>.json，解析出语言服务地址与 CSRF token */
export function discover(): Endpoint | { error: string } {
  const files = existsSync(DAEMON_DIR)
    ? readdirSync(DAEMON_DIR)
        .filter((f) => /^hub_\d+\.json$/.test(f))
        .map((f) => join(DAEMON_DIR, f))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    : [];
  if (!files.length) return { error: '未检测到正在运行的 Antigravity，请先打开 Antigravity.app 后重试' };

  const file = files[0];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { error: `无法解析 ${file}：${String(err)}` };
  }
  const flat = flatten(raw);
  const pick = (re: RegExp): string | undefined => {
    const k = Object.keys(flat).find((key) => re.test(key));
    return k === undefined ? undefined : String(flat[k]);
  };
  const csrfToken = pick(/csrf/i);
  const addr = pick(/(^|\.)(ls_?address|address)$/i);
  const port = pick(/(^|\.)(http_?port|port)$/i) ?? file.match(/hub_(\d+)\.json$/)?.[1];
  const address = addr ? addr.replace(/^https?:\/\//, '') : port ? `127.0.0.1:${port}` : undefined;
  if (!address || !csrfToken) {
    return {
      error: `Antigravity 发现文件格式未识别（${file}，字段：${Object.keys(flat).join(', ')}）。请把这条信息反馈给开发者。`,
    };
  }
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
  signal = AbortSignal.timeout(10000),
): Promise<T> {
  const ep = discover();
  if ('error' in ep) throw new Error(ep.error);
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

async function agentapi(args: string[], ep: Endpoint, signal: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execFileP(AGENTAPI, args, {
      signal,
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

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(new Error('已取消'))), { once: true });
  });
}
