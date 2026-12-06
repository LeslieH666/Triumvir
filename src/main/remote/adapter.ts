import { randomUUID } from 'node:crypto';
import type { AgentRunParams } from '../../host/rpc';
import type { AgentEvent, AgentHealth, AgentId, TaskSpec } from '@shared/types';
import type { AgentAdapter, RunContext } from '../agents/types';
import { parseWorkspaceUri } from '../workspace/uri';
import type { RemoteConnection } from './connection';

/**
 * 远程 Agent 适配器（contract-w3 #5 / review-w3 #5/#6/#7/#8）：
 * - 实现与本机完全相同的 AgentAdapter 接口
 * - 把 mcpUrl / teamMcpUrl 改写为远程 daemon 固定回环代理端口（重连换 -R 端口不断流）
 * - 仅在事件产出给上层落盘后再提交 lastSeq 游标，杜绝落盘前推进游标
 * - 通过 perm.ask 与 perm.resolved 双向同步审批与 15 分钟超时到期
 * - 远程 Codex 与本机 CodexAdapter 一致：使用 SDK sandboxMode（approvalPolicy=never），不走逐条 perm.ask
 */
export class RemoteAdapter implements AgentAdapter {
  constructor(
    readonly id: AgentId,
    private readonly conn: RemoteConnection,
  ) {}

  async health(): Promise<AgentHealth> {
    if (this.id === 'antigravity') {
      return {
        id: 'antigravity',
        installed: false,
        loggedIn: false,
        label: '不支持',
        detail: '远程设备不支持 Antigravity',
      };
    }
    const list = await this.conn.rpc<AgentHealth[]>('health');
    return (
      list.find((h) => h.id === this.id) ?? {
        id: this.id,
        installed: false,
        loggedIn: false,
        detail: '远程主机未返回该 Agent 的健康状态',
      }
    );
  }

  async *run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent> {
    if (this.id === 'antigravity') {
      throw new Error('远程设备不支持 Antigravity');
    }
    if (ctx.signal.aborted) {
      throw new Error('已取消');
    }

    const parsedCwd = parseWorkspaceUri(task.cwd, this.conn.platform);
    const remoteTask: TaskSpec = {
      ...task,
      cwd: parsedCwd.nativePath,
    };

    const mcpUrl = this.conn.rewriteMcpUrl(ctx.mcpUrl);
    const teamMcpUrl = ctx.teamMcpUrl ? this.conn.rewriteMcpUrl(ctx.teamMcpUrl) : undefined;
    const runKey = ctx.remoteRunKey ?? randomUUID();

    // 异步队列携带 seq，以便在 yield 后（消费方落盘后）再推进远程续接游标（review-w3 #7）
    const queue: Array<{ seq: number; event: AgentEvent }> = [];
    let ended = false;
    let fatalError: Error | null = null;
    let notifyWaiter: (() => void) | null = null;

    const wake = (): void => {
      const fn = notifyWaiter;
      notifyWaiter = null;
      fn?.();
    };

    const unsub = this.conn.subscribeRun({
      runKey,
      lastSeq: 0,
      onEvent: (note) => {
        if (note.event.kind === 'end') {
          if (!note.event.ok) {
            fatalError = new Error(note.event.error || '远程 Agent 执行失败');
          }
          ended = true;
          wake();
          return;
        }
        queue.push({ seq: note.seq, event: note.event });
        wake();
      },
      onPermission: ctx.requestPermission
        ? (tool, input, meta) => ctx.requestPermission!(tool, input, meta)
        : undefined,
      onPermissionResolved: (info) => {
        ctx.onRemotePermissionResolved?.(info.requestId, info.allow, !!info.expired);
      },
      onFatalDisconnect: (err) => {
        fatalError = err;
        ended = true;
        wake();
      },
    });

    const onAbort = (): void => {
      this.conn.cancelRun(runKey);
      fatalError = new Error('已取消');
      ended = true;
      wake();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const params: AgentRunParams = {
        runKey,
        agent: this.id,
        task: remoteTask,
        ctx: {
          mcpUrl,
          ...(teamMcpUrl ? { teamMcpUrl } : {}),
          permissionMode: ctx.permissionMode,
          systemPromptAppend: ctx.systemPromptAppend,
          skipPreamble: ctx.skipPreamble,
          hasPermissionHandler: !!ctx.requestPermission,
        },
        ...(ctx.remoteLockOwner ? { lockOwner: ctx.remoteLockOwner } : {}),
        workspaceRoot: parsedCwd.nativePath,
      };

      await this.conn.rpc('agent.run', params as unknown as Record<string, unknown>, 30_000);
      ctx.onRemoteProgress?.(runKey, 0);

      while (true) {
        while (queue.length > 0) {
          const item = queue.shift()!;
          yield item.event;
          // 事件已被调用方处理并落盘后再更新已提交序号（review-w3 #7）
          ctx.onRemoteProgress?.(runKey, item.seq);
        }
        if (ended) {
          if (fatalError) throw fatalError;
          return;
        }
        await new Promise<void>((resolve) => {
          notifyWaiter = resolve;
        });
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      unsub();
      ctx.onRemoteRunDone?.(runKey);
    }
  }
}
