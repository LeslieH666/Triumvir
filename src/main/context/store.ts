import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { estimateTokens } from '@shared/context';
import type { ContextEntry, ContextWriteResult } from '@shared/types';
import { readJsonSafe, writeJsonAtomic } from '../util/fsAtomic';

const MAX_HISTORY = 5;

/** 常见密钥/凭据正则（§7.6） */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
];

/** 检测并打码共享上下文中的疑似密钥 */
export function redactSecrets(value: string): { value: string; redacted: boolean } {
  let out = value;
  let redacted = false;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    const next = out.replace(re, () => {
      redacted = true;
      return '[REDACTED]';
    });
    out = next;
  }
  return { value: out, redacted };
}

export interface ContextSetOptions {
  expectedVersion?: number;
  taskId?: string;
}

/**
 * 共享上下文“黑板”：所有 Agent（经 MCP）、工作流节点和用户都读写这里。
 * 支持版本号、乐观锁冲突检测、最近 5 个历史版本、疑似密钥自动打码与原子持久化。
 */
export class ContextStore extends EventEmitter {
  private entries = new Map<string, ContextEntry>();

  constructor(private readonly file: string) {
    super();
    const list = readJsonSafe<ContextEntry[]>(file, []);
    if (Array.isArray(list)) {
      for (const e of list) {
        if (!e || typeof e.key !== 'string') continue;
        this.entries.set(e.key, {
          ...e,
          version: typeof e.version === 'number' && e.version >= 1 ? e.version : 1,
        });
      }
    }
  }

  list(): ContextEntry[] {
    return [...this.entries.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(key: string): ContextEntry | undefined {
    return this.entries.get(key);
  }

  /** 预估写入该条目后整个 store 的 token 占用，用于写入前校验项目层 16k 上限 */
  wouldExceedBudget(key: string, value: string, budget: number): { exceeded: boolean; tokens: number; budget: number } {
    const { value: safeValue } = redactSecrets(value);
    let tokens = estimateTokens(key) + estimateTokens(safeValue);
    for (const e of this.entries.values()) {
      if (e.key === key) continue;
      tokens += estimateTokens(e.key) + estimateTokens(e.value);
    }
    return { exceeded: tokens > budget, tokens, budget };
  }

  set(key: string, value: string, author: string, opts?: ContextSetOptions): ContextWriteResult {
    const existing = this.entries.get(key);
    if (opts?.expectedVersion !== undefined) {
      const currentVersion = existing?.version ?? 0;
      if (currentVersion !== opts.expectedVersion) {
        return {
          ok: false,
          conflict: existing ?? { key, value: '', author: '', updatedAt: 0, version: 0 },
        };
      }
    }

    const { value: safeValue, redacted } = redactSecrets(value);
    const history = existing
      ? [
          {
            value: existing.value,
            author: existing.author,
            updatedAt: existing.updatedAt,
            version: existing.version,
          },
          ...(existing.history ?? []),
        ].slice(0, MAX_HISTORY)
      : undefined;

    const entry: ContextEntry = {
      key,
      value: safeValue,
      author,
      updatedAt: Date.now(),
      version: (existing?.version ?? 0) + 1,
      ...(opts?.taskId ? { taskId: opts.taskId } : {}),
      ...(history?.length ? { history } : {}),
      ...(redacted ? { redacted: true } : {}),
    };
    this.entries.set(key, entry);
    this.persist();
    this.emit('change', this.list());
    return { ok: true, entry };
  }

  /** 将某个历史版本的内容作为新版本恢复 */
  restore(key: string, version: number, author = 'user'): ContextEntry {
    const existing = this.entries.get(key);
    if (!existing) throw new Error(`找不到共享上下文条目：${key}`);
    if (existing.version === version) return existing;
    const target = existing.history?.find((h) => h.version === version);
    if (!target) throw new Error(`找不到 ${key} 的历史版本 v${version}`);
    const res = this.set(key, target.value, author);
    if (!res.ok) throw new Error(`恢复 ${key} 失败`);
    return res.entry;
  }

  delete(key: string): void {
    if (this.entries.delete(key)) {
      this.persist();
      this.emit('change', this.list());
    }
  }

  /** 整体替换所有条目（用于分支上下文回退、闲置压缩等），保留版本号与历史记录 */
  replaceAll(entries: ContextEntry[]): void {
    this.entries.clear();
    for (const e of entries) {
      if (!e || typeof e.key !== 'string') continue;
      this.entries.set(e.key, {
        ...e,
        version: typeof e.version === 'number' && e.version >= 1 ? e.version : 1,
      });
    }
    this.persist();
    this.emit('change', this.list());
  }

  private persist(): void {
    writeJsonAtomic(this.file, this.list());
  }
}

export const GLOBAL_SCOPE = 'global';
export const PROJECT_SCOPE_PREFIX = 'project-';

export function isProjectScope(scope: string): boolean {
  return scope.startsWith(PROJECT_SCOPE_PREFIX) && scope.length > PROJECT_SCOPE_PREFIX.length;
}

export function isValidScopeId(id: string): boolean {
  return /^[\w-]+$/.test(id);
}

/**
 * 按作用域隔离的共享上下文：
 * - 全局（global）：工作流共用
 * - 对话层（<runId>）：每次对话独立
 * - 项目层（project-<projectId>）：同一工作区所有对话共享，存于 context/projects/<projectId>.json
 * 非法 scope 直接抛错，不静默回落全局；启动时自动清理残留的 *-ro-*.json。
 */
export class ContextHub extends EventEmitter {
  private stores = new Map<string, ContextStore>();

  constructor(
    private readonly globalFile: string,
    private readonly dir: string,
  ) {
    super();
    this.cleanupReadOnlyLeftovers();
  }

  private cleanupReadOnlyLeftovers(): void {
    if (!existsSync(this.dir)) return;
    try {
      for (const name of readdirSync(this.dir)) {
        if (/-ro-/.test(name) && /\.json(?:\.bak|\.tmp\..+)?$/.test(name)) {
          rmSync(join(this.dir, name), { force: true });
        }
      }
    } catch {
      // 忽略清理失败
    }
  }

  private fileFor(key: string): string {
    if (key === GLOBAL_SCOPE) return this.globalFile;
    if (isProjectScope(key)) {
      const projectId = key.slice(PROJECT_SCOPE_PREFIX.length);
      return join(this.dir, 'projects', `${projectId}.json`);
    }
    return join(this.dir, `${key}.json`);
  }

  scope(id?: string): ContextStore {
    const key = id === undefined || id === '' ? GLOBAL_SCOPE : id;
    if (!isValidScopeId(key)) {
      throw new Error(`非法的共享上下文作用域：${key}`);
    }
    let store = this.stores.get(key);
    if (!store) {
      store = new ContextStore(this.fileFor(key));
      store.on('change', (list: ContextEntry[]) => this.emit('change', key, list));
      this.stores.set(key, store);
    }
    return store;
  }

  drop(id: string): void {
    if (id === GLOBAL_SCOPE || !isValidScopeId(id)) return;
    this.stores.delete(id);
    const file = this.fileFor(id);
    rmSync(file, { force: true });
    rmSync(`${file}.bak`, { force: true });
  }

  /** 返回某作用域在磁盘上的 JSON 文件路径（供回收站移动与恢复使用） */
  filePathOf(id: string): string {
    if (!isValidScopeId(id)) throw new Error(`非法的共享上下文作用域：${id}`);
    return this.fileFor(id);
  }

  /** 卸载内存中的作用域缓存（不删除磁盘文件，供回收站移走或恢复前刷新使用） */
  unload(id: string): void {
    this.stores.delete(id);
  }

  /** 返回 context 目录路径（用于 archive/ 子目录存储） */
  contextDir(): string {
    return this.dir;
  }
}
