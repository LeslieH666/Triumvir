import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentEvent, AgentHealth, TaskSpec } from '@shared/types';
import { collaborationPreamble, type AgentAdapter, type RunContext } from './types';

const execFileP = promisify(execFile);
const AGENTAPI = join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi');
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const POLL_MS = 3000;
const TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Antigravity：通过随 Antigravity.app 安装的 agentapi 命令驱动。
 *   agentapi new-conversation [--model=..] [--title=..] <prompt>
 *   agentapi send-message <conversation_id> <content>
 *   agentapi get-conversation-metadata <conversation_id>
 *
 * ⚠️ 待验证：agentapi 的输出格式尚未确认。下面的解析是尽力而为——
 * 从输出里提取会话 ID，再轮询 metadata 判断是否完成。第一次真实运行后请按实际输出调整。
 * 需要 Antigravity.app 处于运行状态。
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity' as const;

  async health(): Promise<AgentHealth> {
    const installed = existsSync(AGENTAPI);
    return {
      id: this.id,
      installed,
      loggedIn: installed, // 登录状态由 Antigravity.app 管理，这里无法单独判断
      detail: installed ? `agentapi: ${AGENTAPI}` : '未找到 agentapi，请确认已安装 Antigravity.app',
    };
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    const prompt =
      collaborationPreamble(this.id) +
      `工作目录：${task.cwd}\n` +
      task.prompt;

    let conversationId = task.resumeSessionId;
    if (conversationId) {
      await this.exec(['send-message', conversationId, prompt], ctx.signal);
    } else {
      const out = await this.exec(['new-conversation', '--title=AgentHub task', prompt], ctx.signal);
      conversationId = out.match(UUID_RE)?.[0];
      if (!conversationId) {
        // 无法解析出会话 ID：把原始输出当作结果返回
        yield { kind: 'done', output: out.trim() };
        return;
      }
    }
    yield { kind: 'session', sessionId: conversationId };
    yield { kind: 'status', text: '已提交给 Antigravity，等待完成…' };

    const started = Date.now();
    let lastSnapshot = '';
    while (Date.now() - started < TIMEOUT_MS) {
      if (ctx.signal.aborted) throw new Error('已取消');
      await sleep(POLL_MS, ctx.signal);
      const meta = await this.exec(['get-conversation-metadata', conversationId], ctx.signal);
      if (meta !== lastSnapshot) {
        lastSnapshot = meta;
        yield { kind: 'status', text: meta.trim().slice(0, 300) };
      }
      if (looksFinished(meta)) {
        yield { kind: 'done', output: meta.trim(), sessionId: conversationId };
        return;
      }
    }
    throw new Error('Antigravity 任务超时');
  }

  private async exec(args: string[], signal: AbortSignal): Promise<string> {
    const { stdout } = await execFileP(AGENTAPI, args, { signal, maxBuffer: 10 * 1024 * 1024 });
    return stdout;
  }
}

function looksFinished(meta: string): boolean {
  try {
    const obj = JSON.parse(meta) as Record<string, unknown>;
    const status = String(obj.status ?? obj.state ?? '').toLowerCase();
    return /idle|done|complete|finished|succeeded/.test(status);
  } catch {
    return /\b(idle|done|completed|finished)\b/i.test(meta);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(new Error('已取消'))), { once: true });
  });
}
