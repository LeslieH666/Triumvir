import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextHub, ContextStore, redactSecrets } from './store';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'triumvir-ctx-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ContextStore 版本控制、冲突与打码', () => {
  it('版本号递增、保留最近 5 个历史版本，并支持按版本恢复', () => {
    const dir = makeDir();
    const store = new ContextStore(join(dir, 'ctx.json'));

    for (let i = 1; i <= 7; i++) {
      const res = store.set('api', `v${i}-body`, 'codex', { taskId: `task-${i}` });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.entry.version).toBe(i);
        expect(res.entry.taskId).toBe(`task-${i}`);
      }
    }

    const latest = store.get('api')!;
    expect(latest.version).toBe(7);
    expect(latest.value).toBe('v7-body');
    expect(latest.history).toHaveLength(5);
    expect(latest.history!.map((h) => h.version)).toEqual([6, 5, 4, 3, 2]);

    const restored = store.restore('api', 4, 'user');
    expect(restored.version).toBe(8);
    expect(restored.value).toBe('v4-body');
    expect(restored.author).toBe('user');
  });

  it('expectedVersion 不一致时拒绝写入并返回当前条目作为冲突', () => {
    const dir = makeDir();
    const store = new ContextStore(join(dir, 'ctx.json'));

    const r1 = store.set('contract', 'initial', 'claude');
    expect(r1.ok).toBe(true);

    // 两个并行成员同时基于 v1 写入
    const r2 = store.set('contract', 'from-codex', 'codex', { expectedVersion: 1, taskId: 'task-1' });
    expect(r2.ok).toBe(true);

    const r3 = store.set('contract', 'from-gemini', 'antigravity', { expectedVersion: 1, taskId: 'task-2' });
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.conflict.version).toBe(2);
      expect(r3.conflict.value).toBe('from-codex');
      expect(r3.conflict.author).toBe('codex');
    }

    // 原值未被覆盖
    expect(store.get('contract')?.value).toBe('from-codex');

    // 使用最新版本号重试成功
    const r4 = store.set('contract', 'merged', 'antigravity', { expectedVersion: 2, taskId: 'task-2' });
    expect(r4.ok).toBe(true);
    if (r4.ok) expect(r4.entry.version).toBe(3);
  });

  it('检测到疑似密钥时自动打码并标记 redacted=true', () => {
    const dir = makeDir();
    const store = new ContextStore(join(dir, 'ctx.json'));

    const sample = [
      'OPENAI=sk-proj-1234567890abcdefghij',
      'AWS=AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const res = store.set('secrets', sample, 'codex');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.entry.redacted).toBe(true);
      expect(res.entry.value).not.toContain('sk-proj-1234567890abcdefghij');
      expect(res.entry.value).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(res.entry.value).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(res.entry.value).toContain('[REDACTED]');
    }

    const clean = redactSecrets('普通架构说明：REST API 使用 JSON');
    expect(clean.redacted).toBe(false);
    expect(clean.value).toBe('普通架构说明：REST API 使用 JSON');
  });

  it('ContextHub 支持项目层路径并在启动时清理残留 *-ro-*.json', () => {
    const dir = makeDir();
    const ctxDir = join(dir, 'context');
    const roFile = join(ctxDir, 'run-1-ro-review-1.json');
    const keepFile = join(ctxDir, 'run-1.json');

    // 预先创建残留的只读文件和正常对话文件
    const preStore = new ContextStore(roFile);
    preStore.set('temp', 'ro', 'claude');
    writeFileSync(keepFile, '[]', 'utf8');
    expect(existsSync(roFile)).toBe(true);

    const hub = new ContextHub(join(dir, 'context.json'), ctxDir);
    expect(existsSync(roFile)).toBe(false);
    expect(existsSync(keepFile)).toBe(true);

    const proj = hub.scope('project-abc123');
    proj.set('arch', 'Electron + React', 'claude');
    expect(existsSync(join(ctxDir, 'projects', 'abc123.json'))).toBe(true);
  });
});
