import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
