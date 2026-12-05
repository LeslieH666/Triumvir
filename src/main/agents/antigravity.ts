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
 * ⚠️ 待验证：发现文件的字段名尚未亲眼确认（二进制中出现 httpPort / csrfToken / address），
 * 下面做了宽松解析；解析失败时错误信息会列出文件中的字段，便于修正。
 * 已知限制：ConversationService 不提供读取对话正文的方法，节点产出取自 state.summary。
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

    const prompt = collaborationPreamble(this.id) + `工作目录：${task.cwd}\n` + task.prompt;

    let conversationId = task.resumeSessionId;
    if (conversationId) {
      // ConversationService 没有发送消息的方法；追问走 agentapi send-message，并注入连接信息
      await agentapi(['send-message', conversationId, prompt], ep, ctx.signal);
    } else if (task.model) {
      // ConversationService 的 model 字段取值未确认；指定模型时改用文档明确的 agentapi new-conversation --model
      const out = await agentapi(['new-conversation', `--model=${task.model}`, '--title=AgentHub task', prompt], ep, ctx.signal);
      conversationId = parseConversationId(out);
      if (!conversationId) throw new Error(`agentapi 未返回会话 ID：${out.slice(0, 300)}`);
    } else {
      const res = await call<{ conversation?: { id?: string } }>(ep, 'CreateConversation', {
        title: 'AgentHub task',
        tags: ['agenthub'],
        prompt: [{ text: prompt }],
      }, ctx.signal);
      conversationId = res.conversation?.id;
      if (!conversationId) throw new Error(`Antigravity 未返回会话 ID：${JSON.stringify(res).slice(0, 300)}`);
    }
    yield { kind: 'session', sessionId: conversationId };
    yield { kind: 'status', text: '已提交给 Antigravity，等待完成…' };

    const started = Date.now();
    let lastState = '';
    let sawRunning = false;
    let idlePolls = 0;
    while (Date.now() - started < TIMEOUT_MS) {
      await sleep(POLL_MS, ctx.signal);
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
          const summary = conv.state?.summary?.trim() || '（Antigravity 未提供摘要，请在 Antigravity 中查看完整对话）';
          yield { kind: 'text', text: summary };
          yield { kind: 'done', output: summary, sessionId: conversationId };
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

const STATE_LABEL: Record<string, string> = {
  RUN_STATE_IDLE: '空闲',
  RUN_STATE_RUNNING: '运行中',
  RUN_STATE_CANCELLING: '取消中',
};

/** 读取最新的 daemon/hub_<port>.json，解析出语言服务地址与 CSRF token */
function discover(): Endpoint | { error: string } {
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
