import type { Readable, Writable } from 'node:stream';
import type { AgentEvent, AgentId, PermissionMode, RemoteDirEntry, RemotePlatform, TaskSpec } from '@shared/types';

export const MAX_RPC_FRAME_BYTES = 64 * 1024 * 1024; // 64 MB

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: RpcErrorObject;
}

export interface RpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export type RpcMessage = RpcRequest | RpcResponse | RpcNotification;

export function isRpcRequest(m: RpcMessage): m is RpcRequest {
  return 'method' in m && 'id' in m && m.id !== undefined;
}

export function isRpcNotification(m: RpcMessage): m is RpcNotification {
  return 'method' in m && !('id' in m && m.id !== undefined);
}

export function isRpcResponse(m: RpcMessage): m is RpcResponse {
  return !('method' in m) && 'id' in m && m.id !== undefined;
}

/** 将 JSON-RPC 2.0 消息编码为 4 字节大端长度前缀 + UTF-8 JSON 帧 */
export function encodeFrame(msg: RpcMessage): Buffer {
  const payload = Buffer.from(JSON.stringify(msg), 'utf8');
  if (payload.length === 0 || payload.length > MAX_RPC_FRAME_BYTES) {
    throw new Error(`RPC 帧大小超出限制：${payload.length} bytes`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/** 增量解码 4 字节长度前缀帧（正确处理半包、粘包与非法帧长） */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RpcMessage[] {
    if (!chunk.length) return [];
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const messages: RpcMessage[] = [];

    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len === 0 || len > MAX_RPC_FRAME_BYTES) {
        this.buf = Buffer.alloc(0);
        throw new Error(`非法 RPC 帧长度：${len}`);
      }
      if (this.buf.length < 4 + len) break;
      const body = this.buf.subarray(4, 4 + len).toString('utf8');
      this.buf = this.buf.subarray(4 + len);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        throw new Error(`RPC JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
      }
      if (!parsed || typeof parsed !== 'object' || (parsed as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
        throw new Error('非法 JSON-RPC 2.0 消息');
      }
      messages.push(parsed as RpcMessage);
    }

    return messages;
  }

  get bufferedBytes(): number {
    return this.buf.length;
  }

  reset(): void {
    this.buf = Buffer.alloc(0);
  }
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * 双向长度前缀 JSON-RPC 2.0 通道（适用于 stdio、Unix socket、Windows 命名管道）：
 * - 支持双向 request/response（含 host -> client 的 perm.ask）与 notification（agent.event）
 * - 连接关闭时自动拒绝所有挂起的出站请求
 */
export class RpcChannel {
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number | string, PendingCall>();
  private readonly requestHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
  private readonly notificationHandlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly closeListeners = new Set<(err?: Error) => void>();
  private nextId = 1;
  private closed = false;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
  ) {
    this.input.on('data', this.onData);
    this.input.on('end', this.onEnd);
    this.input.on('close', this.onEnd);
    this.input.on('error', this.onError);
    this.output.on('error', this.onError);
  }

  private onData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let msgs: RpcMessage[];
    try {
      msgs = this.decoder.push(buf);
    } catch (err) {
      this.handleClose(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    for (const msg of msgs) {
      this.dispatch(msg);
    }
  };

  private onEnd = (): void => {
    this.handleClose();
  };

  private onError = (err: Error): void => {
    this.handleClose(err);
  };

  private handleClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off('data', this.onData);
    this.input.off('end', this.onEnd);
    this.input.off('close', this.onEnd);
    this.input.off('error', this.onError);
    this.output.off('error', this.onError);

    const reason = err ?? new Error('RPC 连接已关闭');
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pending.clear();

    for (const cb of this.closeListeners) {
      try {
        cb(err);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  private write(msg: RpcMessage): void {
    if (this.closed || this.output.destroyed || this.output.writableEnded) {
      throw new Error('RPC 连接已关闭');
    }
    this.output.write(encodeFrame(msg));
  }

  private dispatch(msg: RpcMessage): void {
    if (isRpcResponse(msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (isRpcRequest(msg)) {
      const handler = this.requestHandlers.get(msg.method);
      if (!handler) {
        try {
          this.write({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          });
        } catch {
          // 忽略写回错误
        }
        return;
      }
      Promise.resolve()
        .then(() => handler(msg.params))
        .then((result) => {
          if (this.closed) return;
          try {
            this.write({ jsonrpc: '2.0', id: msg.id, result: result ?? null });
          } catch {
            // 忽略写回错误
          }
        })
        .catch((err: unknown) => {
          if (this.closed) return;
          const code = err instanceof RpcError ? err.code : -32000;
          const message = err instanceof Error ? err.message : String(err);
          const data = err instanceof RpcError ? err.data : undefined;
          try {
            this.write({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code, message, ...(data !== undefined ? { data } : {}) },
            });
          } catch {
            // 忽略写回错误
          }
        });
      return;
    }

    if (isRpcNotification(msg)) {
      const listeners = this.notificationHandlers.get(msg.method);
      if (!listeners) return;
      for (const cb of listeners) {
        try {
          cb(msg.params);
        } catch {
          // 忽略单个监听异常
        }
      }
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('RPC 连接已关闭'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: PendingCall = {
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`RPC 请求超时（${method}，${timeoutMs}ms）`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (err) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try {
      this.write({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    } catch {
      // 通知写失败由关闭事件处理
    }
  }

  onRequest<P = unknown, R = unknown>(method: string, handler: (params: P) => Promise<R> | R): void {
    this.requestHandlers.set(method, handler as (params: unknown) => Promise<unknown> | unknown);
  }

  onNotification<P = unknown>(method: string, handler: (params: P) => void): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    const fn = handler as (params: unknown) => void;
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  onClose(cb: (err?: Error) => void): () => void {
    this.closeListeners.add(cb);
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** 移除底层流监听但不关闭底层 socket（用于 attach 完成 auth/hello 握手后切换为裸流透传） */
  detach(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off('data', this.onData);
    this.input.off('end', this.onEnd);
    this.input.off('close', this.onEnd);
    this.input.off('error', this.onError);
    this.output.off('error', this.onError);
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
    }
    this.pending.clear();
    this.closeListeners.clear();
  }

  close(): void {
    this.handleClose();
  }
}

// ---------- triumvir-host RPC 负载类型 ----------

export interface HelloResult {
  version: string;
  platform: RemotePlatform;
  arch: string;
  hostname: string;
  home: string;
  nativeHome: string;
  pid: number;
  hostDir: string;
  endpoint: string;
  /** daemon 侧固定 MCP 回环代理端口（重连换 -R 端口时保持 Agent 侧 URL 稳定，review-w3 #5） */
  mcpProxyPort: number;
  retired?: boolean;
  activeRuns: string[];
}

export interface RemoteRunContextParams {
  mcpUrl: string;
  teamMcpUrl?: string;
  permissionMode?: PermissionMode;
  systemPromptAppend?: string;
  skipPreamble?: boolean;
  hasPermissionHandler?: boolean;
}

export interface AgentRunParams {
  runKey: string;
  agent: AgentId;
  task: TaskSpec;
  ctx: RemoteRunContextParams;
  /** 锁归属者（通常为 runId），同一次对话的总负责人与子任务可重入同一工作区写锁 */
  lockOwner?: string;
  workspaceRoot?: string;
}

export interface AgentEventNotification {
  runKey: string;
  seq: number;
  event: AgentEvent | { kind: 'end'; ok: boolean; output?: string; sessionId?: string; error?: string };
}

export interface PermAskParams {
  requestId: string;
  runKey: string;
  tool: string;
  input: Record<string, unknown>;
  /** 远程 15 分钟自动拒绝截止时间戳（毫秒，review-w3 #8） */
  expiresAt?: number;
}

export interface PermAskResult {
  allow: boolean;
}

export interface PermResolvedNotification {
  requestId: string;
  runKey: string;
  allow: boolean;
  expired?: boolean;
}

export interface McpSetUpstreamResult {
  ok: boolean;
  proxyPort: number;
  upstreamPort: number;
}

export interface ReplayResult {
  found: boolean;
  events: Array<{
    seq: number;
    event: AgentEventNotification['event'];
  }>;
  running: boolean;
  finished?: { ok: boolean; output?: string; sessionId?: string; error?: string };
  pendingPerms: PermAskParams[];
}

export interface FsHomeResult {
  path: string;
  nativePath: string;
  platform: RemotePlatform;
}

export interface WsListResult {
  path: string;
  entries: RemoteDirEntry[];
}
