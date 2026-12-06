import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueuedMessage, RunEvent } from '@shared/types';
import { RunStore } from '../runs/store';
import { removeRunAttachments, sanitizeFilename, saveAttachments } from './attachments';
import { classifyTaskFailure, mergeQueuedMessages } from './engine';
import { formatResults } from './lead';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'triumvir-queue-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('排队消息合并与辅助逻辑', () => {
  it('按时间顺序合并 supplement 与 correction，标注【纠正】并保留最后一条的 roleOverride', () => {
    const items: QueuedMessage[] = [
      {
        id: 'q1',
        text: '顺便把 README 也更新一下',
        intent: 'supplement',
        roleOverride: { backend: 'claude' },
        ts: 1000,
      },
      {
        id: 'q2',
        text: '接口不要用 REST，改成 GraphQL',
        intent: 'correction',
        attachments: [{ name: 'schema.png', path: '.triumvir/attachments/r1/1-schema.png', mime: 'image/png', size: 512 }],
        roleOverride: { backend: 'antigravity' },
        ts: 2000,
      },
      {
        id: 'q3',
        text: '补充单元测试',
        intent: 'supplement',
        attachments: [{ name: 'schema.png', path: '.triumvir/attachments/r1/1-schema.png', mime: 'image/png', size: 512 }],
        ts: 3000,
      },
    ];

    const merged = mergeQueuedMessages(items);
    expect(merged.text).toBe(
      [
        '【执行期间用户补充了以下内容（按时间顺序）】',
        '1. 顺便把 README 也更新一下',
        '2. 【纠正】接口不要用 REST，改成 GraphQL',
        '3. 补充单元测试',
      ].join('\n'),
    );
    expect(merged.attachments).toHaveLength(1);
    expect(merged.attachments[0].name).toBe('schema.png');
    expect(merged.roleOverride).toEqual({ backend: 'antigravity' });
  });

  it('formatResults 超 8000 字保留首 5000 字与尾 3000 字', () => {
    const head = 'A'.repeat(5000);
    const middle = 'M'.repeat(4000);
    const tail = 'Z'.repeat(3000);
    const formatted = formatResults([
      { taskId: 'task-1', agent: 'codex', title: '后端实现', ok: true, output: head + middle + tail },
    ]);
    expect(formatted).toContain(head);
    expect(formatted).toContain(tail);
    expect(formatted).not.toContain('MMMMM');
    expect(formatted).toContain('已截断');
  });

  it('classifyTaskFailure 识别 quota / unavailable / cancelled / error', () => {
    expect(classifyTaskFailure('anything', { cancelled: true, agent: 'codex' })).toEqual({ reason: 'cancelled' });
    expect(
      classifyTaskFailure('HTTP 429 rate limit exceeded', {
        agent: 'claude',
        quota: {
          claude: { agent: 'claude', ok: true, fiveHour: { usedPercent: 100, resetsAt: 999 }, fetchedAt: 1 },
          codex: { agent: 'codex', ok: false, fetchedAt: 1 },
          antigravity: { agent: 'antigravity', ok: false, fetchedAt: 1 },
        },
      }),
    ).toEqual({ reason: 'quota', resetsAt: 999 });
    expect(classifyTaskFailure('未检测到正在运行的 Antigravity', { agent: 'antigravity' })).toEqual({
      reason: 'unavailable',
    });
    expect(classifyTaskFailure('syntax error', { agent: 'codex' })).toEqual({ reason: 'error' });
  });

  it('saveAttachments 校验边界、去执行位、支持退回附件重发、失败回滚本批（评审 #5）', () => {
    const ws = makeDir();
    const src = join(ws, 'script.sh');
    writeFileSync(src, '#!/bin/sh\necho hi', 'utf8');
    if (process.platform !== 'win32') chmodSync(src, 0o755);

    const saved = saveAttachments(ws, 'run-42', [
      { name: '../evil/script.sh', mime: 'text/plain', size: 17, sourcePath: src },
      { name: 'clip.png', mime: 'image/png', size: 4, dataBase64: Buffer.from('PNG!').toString('base64') },
    ]);
    expect(saved).toHaveLength(2);
    expect(saved[0].path).toContain('1-script.sh');
    expect(saved[1].path).toContain('2-clip.png');
    expect(readFileSync(join(ws, '.triumvir', '.gitignore'), 'utf8')).toContain('*');
    if (process.platform !== 'win32') {
      expect(statSync(join(ws, saved[0].path)).mode & 0o111).toBe(0);
    }

    // 退回附件（sourcePath 位于 .triumvir/attachments 内且为普通文件）可重发为新编号
    const resent = saveAttachments(ws, 'run-42', [
      { name: 'script.sh', mime: 'text/plain', size: 17, sourcePath: join(ws, saved[0].path) },
    ]);
    expect(resent).toHaveLength(1);
    expect(resent[0].path).toContain('3-script.sh');
    expect(readFileSync(join(ws, resent[0].path), 'utf8')).toBe('#!/bin/sh\necho hi');

    // 截断后去除末尾点与空格
    const longWithDot = `${'a'.repeat(118)}. . .txt`;
    expect(sanitizeFilename(longWithDot).endsWith('.')).toBe(false);
    expect(sanitizeFilename(longWithDot).endsWith(' ')).toBe(false);

    // 拒绝符号链接，且同批次前面已创建的文件会被回滚
    const linkPath = join(ws, 'sym.txt');
    symlinkSync(src, linkPath);
    const beforeFiles = readdirSync(join(ws, '.triumvir', 'attachments', 'run-42'));
    expect(() =>
      saveAttachments(ws, 'run-42', [
        { name: 'good.txt', mime: 'text/plain', size: 3, dataBase64: Buffer.from('abc').toString('base64') },
        { name: 'sym.txt', mime: 'text/plain', size: 17, sourcePath: linkPath },
      ]),
    ).toThrow(/符号链接/);
    expect(readdirSync(join(ws, '.triumvir', 'attachments', 'run-42'))).toEqual(beforeFiles);

    // 拒绝 .triumvir 符号链接逃逸工作区
    const ws2 = makeDir();
    const outside = makeDir();
    symlinkSync(outside, join(ws2, '.triumvir'));
    expect(() =>
      saveAttachments(ws2, 'run-x', [
        { name: 'a.txt', mime: 'text/plain', size: 1, dataBase64: Buffer.from('a').toString('base64') },
      ]),
    ).toThrow(/符号链接/);

    // 拒绝目录作为源文件
    const subDir = join(ws, 'folder');
    mkdirSync(subDir);
    expect(() => saveAttachments(ws, 'run-42', [{ name: 'folder', mime: '', size: 0, sourcePath: subDir }])).toThrow(
      /文件夹/,
    );

    removeRunAttachments(ws, 'run-42');
    expect(existsSync(join(ws, '.triumvir', 'attachments', 'run-42'))).toBe(false);
  });

  it('RunStore 重启时退回 pending 队列并清空，同时为未决权限补写 expired=true（评审 #6）', () => {
    const dir = makeDir();
    const store1 = new RunStore(dir);
    const runId = 'run-restart';
    const base = { runId, ts: Date.now() };
    const emit = (ev: RunEvent) => store1.record(ev);

    emit({
      ...base,
      type: 'run-started',
      title: '测试对话',
      kind: 'chat',
      workflow: { id: 'chat', name: '对话任务', workspace: dir, nodes: [], edges: [] },
    });
    emit({
      ...base,
      type: 'queue-added',
      item: { id: 'q1', text: '排队中的补充', intent: 'supplement', ts: Date.now() },
    });
    emit({
      ...base,
      type: 'permission-request',
      nodeId: 'lead',
      requestId: 'req-1',
      tool: 'Bash',
      detail: 'rm -rf tmp',
    });

    // 模拟重启重新加载 RunStore：残留 pending 应写 queue-restored 并清空
    const store2 = new RunStore(dir);
    expect(store2.chatInfo(runId)?.pending).toEqual([]);
    expect(store2.list()[0].queued).toBeUndefined();
    const detail = store2.get(runId)!;
    const restored = detail.events.find((e) => e.type === 'queue-restored');
    expect(restored).toBeDefined();
    if (restored?.type === 'queue-restored') {
      expect(restored.reason).toBe('App 重启，排队内容已退回输入框');
      expect(restored.items).toHaveLength(1);
      expect(restored.items[0].id).toBe('q1');
    }
    const expired = detail.events.find((e) => e.type === 'permission-result' && e.requestId === 'req-1');
    expect(expired).toBeDefined();
    if (expired?.type === 'permission-result') {
      expect(expired.allow).toBe(false);
      expect(expired.expired).toBe(true);
    }

    // 再次重启不会重复写 queue-restored
    const store3 = new RunStore(dir);
    expect(store3.get(runId)!.events.filter((e) => e.type === 'queue-restored')).toHaveLength(1);
  });
});
