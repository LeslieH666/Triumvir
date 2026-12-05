import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ContextEntry } from '@shared/types';

/**
 * 共享上下文“黑板”：所有 Agent（经 MCP）、工作流节点和用户都读写这里。
 * MVP 用 JSON 文件持久化；数据量变大后可换成 SQLite。
 */
export class ContextStore extends EventEmitter {
  private entries = new Map<string, ContextEntry>();

  constructor(private readonly file: string) {
    super();
    if (existsSync(file)) {
      const list = JSON.parse(readFileSync(file, 'utf8')) as ContextEntry[];
      for (const e of list) this.entries.set(e.key, e);
    }
  }

  list(): ContextEntry[] {
    return [...this.entries.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(key: string): ContextEntry | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: string, author: string): ContextEntry {
    const entry: ContextEntry = { key, value, author, updatedAt: Date.now() };
    this.entries.set(key, entry);
    this.persist();
    this.emit('change', this.list());
    return entry;
  }

  delete(key: string): void {
    if (this.entries.delete(key)) {
      this.persist();
      this.emit('change', this.list());
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.list(), null, 2));
  }
}

export const GLOBAL_SCOPE = 'global';

/**
 * 按作用域隔离的共享上下文：每个对话任务一份（scope = runId），工作流沿用全局一份。
 * 避免新任务读到旧任务的约定和产出。
 */
export class ContextHub extends EventEmitter {
  private stores = new Map<string, ContextStore>();

  constructor(
    private readonly globalFile: string,
    private readonly dir: string,
  ) {
    super();
  }

  scope(id: string = GLOBAL_SCOPE): ContextStore {
    const key = /^[\w-]+$/.test(id) ? id : GLOBAL_SCOPE;
    let store = this.stores.get(key);
    if (!store) {
      store = new ContextStore(key === GLOBAL_SCOPE ? this.globalFile : join(this.dir, `${key}.json`));
      store.on('change', (list: ContextEntry[]) => this.emit('change', key, list));
      this.stores.set(key, store);
    }
    return store;
  }

  drop(id: string): void {
    if (id === GLOBAL_SCOPE || !/^[\w-]+$/.test(id)) return;
    this.stores.delete(id);
    rmSync(join(this.dir, `${id}.json`), { force: true });
  }
}
