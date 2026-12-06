import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentEventNotification, PermAskParams, PermResolvedNotification, ReplayResult } from './rpc';

export const DEFAULT_PERM_TIMEOUT_MS = 15 * 60 * 1000; // 15 分钟
export const DEFAULT_MAX_EVENTS_PER_RUN = 20_000;
export const DEFAULT_RETENTION_MS = 60 * 60 * 1000; // 1 小时

export interface BufferedRunState {
  runKey: string;
  seq: number;
  events: Array<{ seq: number; event: AgentEventNotification['event'] }>;
  running: boolean;
  finished?: { ok: boolean; output?: string; sessionId?: string; error?: string };
  abort: AbortController;
  startedAt: number;
  finishedAt?: number;
  lockKey?: string;
  lockOwner?: string;
  /** 拥有该任务的客户端 ID（用于路由 perm.ask，review-w3 #8） */
  ownerClientId?: string;
}

export interface PendingPermEntry {
  params: PermAskParams;
  resolve: (allow: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  createdAt: number;
}

interface LockEntry {
  ownerId: string;
  refs: number;
  lockFile?: string;
}

interface FileLockMeta {
  ownerId: string;
  pid: number;
  version: string;
  createdAt: number;
}

export function canonicalHostPath(root: string): string {
  let real: string;
  try {
    real = realpathSync.native ? realpathSync.native(root) : realpathSync(root);
  } catch {
    real = resolve(root);
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * daemon 内存态与跨版本文件锁管理（纯逻辑，可直接单元测试）：
 * - 事件编号（seq）与缓存、断线重连后按 afterSeq 补发（events.replay）
 * - 挂起权限请求缓存、15 分钟超时自动拒绝与到期同步通知（review-w3 #8）
 * - 远程工作区写锁（同 ownerId 可重入，多客户端与版本升级期间双 daemon 互斥，review-w3 #9/#10）
 */
export class DaemonState {
  private readonly runs = new Map<string, BufferedRunState>();
  private readonly perms = new Map<string, PendingPermEntry>();
  private readonly locks = new Map<string, LockEntry>();

  constructor(
    private readonly opts: {
      maxEventsPerRun?: number;
      permTimeoutMs?: number;
      retentionMs?: number;
      /** 跨版本文件锁目录（例如 <hostDir>/locks），提供后多版本 daemon 共享工作区写锁 */
      lockDir?: string;
      version?: string;
      onPermResolved?: (info: PermResolvedNotification) => void;
    } = {},
  ) {}

  get activeRunCount(): number {
    let n = 0;
    for (const r of this.runs.values()) {
      if (r.running) n++;
    }
    return n;
  }

  activeRunKeys(): string[] {
    const out: string[] = [];
    for (const r of this.runs.values()) {
      if (r.running) out.push(r.runKey);
    }
    return out;
  }

  getRun(runKey: string): BufferedRunState | undefined {
    return this.runs.get(runKey);
  }

  setRunOwner(runKey: string, clientId: string): void {
    const rec = this.runs.get(runKey);
    if (rec) rec.ownerClientId = clientId;
  }

  private lockFilePath(canonicalKey: string): string | undefined {
    if (!this.opts.lockDir) return undefined;
    const hash = createHash('sha256').update(canonicalKey).digest('hex').slice(0, 32);
    return join(this.opts.lockDir, `${hash}.lock.json`);
  }

  private acquireFileLock(lockFile: string, ownerId: string): void {
    mkdirSync(this.opts.lockDir!, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({
      ownerId,
      pid: process.pid,
      version: this.opts.version ?? '0.1.0',
      createdAt: Date.now(),
    } satisfies FileLockMeta);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lockFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
          writeSync(fd, payload, undefined, 'utf8');
        } finally {
          closeSync(fd);
        }
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        // 检查现有锁文件是否属于同 ownerId 或已退出的僵尸进程
        let existing: FileLockMeta | null = null;
        try {
          existing = JSON.parse(readFileSync(lockFile, 'utf8')) as FileLockMeta;
        } catch {
          existing = null;
        }
        if (existing?.ownerId === ownerId && existing.pid === process.pid) {
          return;
        }
        if (existing && isProcessAlive(existing.pid)) {
          throw new Error('此远程工作区正在被其他任务占用，请等待完成后再试');
        }
        // 锁持有进程已不存在，清理过期锁并重试一次
        try {
          rmSync(lockFile, { force: true });
        } catch {
          // 忽略
        }
      }
    }
    throw new Error('此远程工作区正在被其他任务占用，请等待完成后再试');
  }

  private releaseFileLock(lockFile: string | undefined): void {
    if (!lockFile || !existsSync(lockFile)) return;
    try {
      const existing = JSON.parse(readFileSync(lockFile, 'utf8')) as FileLockMeta;
      if (existing.pid === process.pid) {
        rmSync(lockFile, { force: true });
      }
    } catch {
      // 忽略
    }
  }

  /** 工作区写锁：同 ownerId 可重入，不同 ownerId / 跨版本 daemon 互斥 */
  acquireLock(workspaceRoot: string, ownerId: string): string {
    const key = canonicalHostPath(workspaceRoot);
    const existing = this.locks.get(key);
    if (existing && existing.ownerId !== ownerId) {
      throw new Error('此远程工作区正在被其他任务占用，请等待完成后再试');
    }
    if (existing) {
      existing.refs++;
    } else {
      const lockFile = this.lockFilePath(key);
      if (lockFile) {
        this.acquireFileLock(lockFile, ownerId);
      }
      this.locks.set(key, { ownerId, refs: 1, lockFile });
    }
    return key;
  }

  releaseLock(lockKey: string | undefined, ownerId: string | undefined): void {
    if (!lockKey || !ownerId) return;
    const existing = this.locks.get(lockKey);
    if (!existing || existing.ownerId !== ownerId) return;
    existing.refs--;
    if (existing.refs <= 0) {
      this.locks.delete(lockKey);
      this.releaseFileLock(existing.lockFile);
    }
  }

  releaseLockByRoot(workspaceRoot: string, ownerId: string): void {
    this.releaseLock(canonicalHostPath(workspaceRoot), ownerId);
  }

  startRun(
    runKey: string,
    lock?: { workspaceRoot: string; ownerId: string },
    ownerClientId?: string,
  ): BufferedRunState {
    const existing = this.runs.get(runKey);
    if (existing?.running) {
      throw new Error(`任务 ${runKey} 已在运行中`);
    }
    let lockKey: string | undefined;
    if (lock) {
      lockKey = this.acquireLock(lock.workspaceRoot, lock.ownerId);
    }
    const rec: BufferedRunState = {
      runKey,
      seq: 0,
      events: [],
      running: true,
      abort: new AbortController(),
      startedAt: Date.now(),
      lockKey,
      lockOwner: lock?.ownerId,
      ownerClientId,
    };
    this.runs.set(runKey, rec);
    this.pruneExpired();
    return rec;
  }

  appendEvent(runKey: string, event: AgentEventNotification['event']): AgentEventNotification {
    const rec = this.runs.get(runKey);
    if (!rec) {
      throw new Error(`未知远程任务：${runKey}`);
    }
    const seq = ++rec.seq;
    rec.events.push({ seq, event });
    const limit = this.opts.maxEventsPerRun ?? DEFAULT_MAX_EVENTS_PER_RUN;
    if (rec.events.length > limit) {
      rec.events.splice(0, rec.events.length - limit);
    }
    return { runKey, seq, event };
  }

  finishRun(
    runKey: string,
    result: { ok: boolean; output?: string; sessionId?: string; error?: string },
  ): AgentEventNotification | undefined {
    const rec = this.runs.get(runKey);
    if (!rec || !rec.running) return undefined;
    rec.running = false;
    rec.finished = result;
    rec.finishedAt = Date.now();
    this.releaseLock(rec.lockKey, rec.lockOwner);
    rec.lockKey = undefined;
    // 拒绝该任务所有尚未解决的挂起权限请求并通知客户端关闭提示
    for (const [reqId, entry] of [...this.perms]) {
      if (entry.params.runKey === runKey) {
        this.resolvePermission(reqId, false, true);
      }
    }
    return this.appendEvent(runKey, { kind: 'end', ...result });
  }

  cancelRun(runKey: string): boolean {
    const rec = this.runs.get(runKey);
    if (!rec || !rec.running) return false;
    rec.abort.abort();
    for (const [reqId, entry] of [...this.perms]) {
      if (entry.params.runKey === runKey) {
        this.resolvePermission(reqId, false, true);
      }
    }
    return true;
  }

  /** 注册挂起的权限请求；超时（默认 15 分钟）自动拒绝并触发 onPermResolved 同步给客户端 */
  createPermission(
    runKey: string,
    tool: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): { params: PermAskParams; promise: Promise<boolean> } {
    const requestId = randomUUID();
    const timeoutMs = this.opts.permTimeoutMs ?? DEFAULT_PERM_TIMEOUT_MS;
    const now = Date.now();
    const params: PermAskParams = { requestId, runKey, tool, input, expiresAt: now + timeoutMs };

    const promise = new Promise<boolean>((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const onAbort = (): void => {
        this.resolvePermission(requestId, false, true);
      };
      const timer = setTimeout(() => {
        this.resolvePermission(requestId, false, true);
      }, timeoutMs);
      timer.unref?.();

      const wrappedResolve = (allow: boolean): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(allow);
      };

      this.perms.set(requestId, {
        params,
        resolve: wrappedResolve,
        timer,
        createdAt: now,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    return { params, promise };
  }

  resolvePermission(requestId: string, allow: boolean, expired = false): boolean {
    const entry = this.perms.get(requestId);
    if (!entry) return false;
    this.perms.delete(requestId);
    entry.resolve(allow);
    this.opts.onPermResolved?.({
      requestId,
      runKey: entry.params.runKey,
      allow,
      ...(expired ? { expired: true } : {}),
    });
    return true;
  }

  pendingPermissions(runKey?: string): PermAskParams[] {
    const out: PermAskParams[] = [];
    for (const entry of this.perms.values()) {
      if (!runKey || entry.params.runKey === runKey) {
        out.push(entry.params);
      }
    }
    return out;
  }

  replay(runKey: string, afterSeq: number): ReplayResult {
    const rec = this.runs.get(runKey);
    if (!rec) {
      return { found: false, events: [], running: false, pendingPerms: [] };
    }
    const safeAfter = Number.isFinite(afterSeq) ? afterSeq : 0;
    return {
      found: true,
      events: rec.events.filter((e) => e.seq > safeAfter),
      running: rec.running,
      ...(rec.finished ? { finished: rec.finished } : {}),
      pendingPerms: this.pendingPermissions(runKey),
    };
  }

  pruneExpired(now = Date.now()): void {
    const retention = this.opts.retentionMs ?? DEFAULT_RETENTION_MS;
    for (const [k, rec] of this.runs) {
      if (!rec.running && rec.finishedAt && now - rec.finishedAt > retention) {
        this.runs.delete(k);
      }
    }
  }

  disposeAll(): void {
    for (const rec of this.runs.values()) {
      if (rec.running) rec.abort.abort();
    }
    for (const reqId of [...this.perms.keys()]) {
      this.resolvePermission(reqId, false, true);
    }
    for (const [, lock] of this.locks) {
      this.releaseFileLock(lock.lockFile);
    }
    this.locks.clear();
  }
}
