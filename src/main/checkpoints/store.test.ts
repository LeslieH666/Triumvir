import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContextEntry, RunEvent } from '@shared/types';
import {
  canonicalPathKey,
  CheckpointStore,
  computeContextChanges,
  detectIrreversible,
  rollbackContextEntries,
  validateSafeRelPath,
} from './index';

const dirs: string[] = [];
function makeDir(prefix = 'triumvir-cp-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('CheckpointStore 内容寻址增量快照与恢复', () => {
  it('增量快照复用未改动文件的哈希，跳过 SKIP 与 .triumvir，manifest 路径统一为 posix /', () => {
    const root = makeDir();
    const ws = makeDir();
    mkdirSync(join(ws, 'src', 'api'), { recursive: true });
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(ws, '.triumvir', 'attachments'), { recursive: true });
    writeFileSync(join(ws, 'src', 'api', 'index.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(ws, 'README.md'), '# demo\n', 'utf8');
    writeFileSync(join(ws, 'node_modules', 'pkg', 'a.js'), 'ignored', 'utf8');
    writeFileSync(join(ws, '.triumvir', 'attachments', '1-a.txt'), 'ignored', 'utf8');

    const store = new CheckpointStore(join(root, 'checkpoints'));
    const snap1 = store.createSnapshot(ws);
    expect(snap1.state).toBe('ok');
    expect(snap1.manifestId).toBeDefined();

    const m1 = store.getManifest(snap1.manifestId!)!;
    expect(Object.keys(m1.files).sort()).toEqual(['README.md', 'src/api/index.ts']);
    expect(existsSync(store.blobPath(m1.files['src/api/index.ts']))).toBe(true);

    // 修改 README.md，src/api/index.ts 未变 -> 增量复用其 sha
    writeFileSync(join(ws, 'README.md'), '# demo v2\n', 'utf8');
    const snap2 = store.createSnapshot(ws, snap1.manifestId);
    expect(snap2.state).toBe('ok');
    const m2 = store.getManifest(snap2.manifestId!)!;
    expect(m2.files['src/api/index.ts']).toBe(m1.files['src/api/index.ts']);
    expect(m2.files['README.md']).not.toBe(m1.files['README.md']);
  });

  it('单文件超上限记入 skipped (state=partial)；项目总容量超上限返回 state=none', () => {
    const root = makeDir();
    const ws = makeDir();
    writeFileSync(join(ws, 'small.txt'), 'hello', 'utf8');
    writeFileSync(join(ws, 'big.bin'), Buffer.alloc(1024, 0x41));

    const storePartial = new CheckpointStore(join(root, 'cp1'), { maxFileBytes: 512 });
    const res1 = storePartial.createSnapshot(ws);
    expect(res1.state).toBe('partial');
    expect(res1.skipped).toEqual(['big.bin']);
    expect(Object.keys(storePartial.getManifest(res1.manifestId!)!.files)).toEqual(['small.txt']);

    // 项目总量上限 100 字节 -> 写入 200 字节文件应返回 state=none
    const ws2 = makeDir();
    writeFileSync(join(ws2, 'data.bin'), Buffer.alloc(200, 0x42));
    const storeCap = new CheckpointStore(join(root, 'cp2'), { maxProjectBytes: 100 });
    const res2 = storeCap.createSnapshot(ws2);
    expect(res2.state).toBe('none');
    expect(res2.reason).toContain('上限');
  });

  it('恢复时跳过外部修改冲突，删除其他分支创建过的已知路径，但绝不删除检查点从未见过的文件', () => {
    const root = makeDir();
    const ws = makeDir();
    writeFileSync(join(ws, 'app.ts'), 'v1', 'utf8');
    writeFileSync(join(ws, 'config.ts'), 'cfg-v1', 'utf8');

    const store = new CheckpointStore(join(root, 'checkpoints'));
    const snapA = store.createSnapshot(ws);
    expect(snapA.manifestId).toBeDefined();

    // 分支 B 修改了 app.ts / config.ts 并新增了 branch-only.ts
    writeFileSync(join(ws, 'app.ts'), 'v2', 'utf8');
    writeFileSync(join(ws, 'config.ts'), 'cfg-v2', 'utf8');
    writeFileSync(join(ws, 'branch-only.ts'), 'from-branch-b', 'utf8');
    const snapB = store.createSnapshot(ws, snapA.manifestId);
    const lastWriteTs = Date.now() - 10_000;

    // 模拟 app.ts / branch-only.ts 在 lastWriteTs 之前由平台写入
    const earlier = new Date(lastWriteTs - 2000);
    utimesSync(join(ws, 'app.ts'), earlier, earlier);
    utimesSync(join(ws, 'branch-only.ts'), earlier, earlier);

    // 用户在外部编辑器于 lastWriteTs 之后修改了 config.ts -> 应识别为冲突并跳过
    writeFileSync(join(ws, 'config.ts'), 'cfg-user-manual-edit', 'utf8');
    const later = new Date(lastWriteTs + 5000);
    utimesSync(join(ws, 'config.ts'), later, later);

    // 用户还新建了一个从未进入任何检查点的本地文件 -> 绝不可删除
    writeFileSync(join(ws, 'local-notes.md'), 'do not touch me', 'utf8');

    const diff = store.diffWithWorkspace(ws, snapA.manifestId!, {
      lastWriteTs,
      baselineManifestId: snapB.manifestId,
    });
    expect(diff.conflicts).toEqual(['config.ts']);
    expect(diff.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual([
      'deleted:branch-only.ts',
      'modified:app.ts',
      'modified:config.ts',
    ]);

    const restored = store.restore(ws, snapA.manifestId!, {
      lastWriteTs,
      baselineManifestId: snapB.manifestId,
    });
    expect(restored.skipped).toEqual(['config.ts']);
    expect(restored.restored.sort()).toEqual(['app.ts', 'branch-only.ts']);

    expect(readFileSync(join(ws, 'app.ts'), 'utf8')).toBe('v1');
    expect(readFileSync(join(ws, 'config.ts'), 'utf8')).toBe('cfg-user-manual-edit');
    expect(existsSync(join(ws, 'branch-only.ts'))).toBe(false);
    expect(existsSync(join(ws, 'local-notes.md'))).toBe(true);
    expect(readFileSync(join(ws, 'local-notes.md'), 'utf8')).toBe('do not touch me');
  });
});

describe('Rewind Preview 不可撤销操作识别与上下文回退', () => {
  it('detectIrreversible 准确识别 git push / npm publish / curl POST / scp / 远程 rsync / docker push', () => {
    const base = { runId: 'r1', ts: 1 };
    const events: RunEvent[] = [
      { ...base, type: 'node-event', nodeId: 'lead', event: { kind: 'tool', name: 'Bash', detail: '{"command":"git status"}' } },
      { ...base, type: 'node-event', nodeId: 'lead', event: { kind: 'tool', name: 'Bash', detail: '{"command":"git push origin main"}' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'npm publish --access public' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'curl -X POST https://api.example.com/deploy -d "{}"' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'curl https://example.com/health' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'scp dist/app.tar.gz deploy@prod:/opt/' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'rsync -av dist/ deploy@prod:/var/www/' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'rsync -av src/ backup/' } },
      { ...base, type: 'node-event', nodeId: 'task-1', event: { kind: 'tool', name: 'shell', detail: 'docker push ghcr.io/org/app:v1' } },
    ];

    const list = detectIrreversible(events);
    expect(list).toHaveLength(6);
    expect(list).toContain('git push origin main');
    expect(list).toContain('npm publish --access public');
    expect(list.some((x) => x.includes('curl -X POST'))).toBe(true);
    expect(list.some((x) => x.includes('scp dist/app.tar.gz'))).toBe(true);
    expect(list.some((x) => x.includes('rsync -av dist/ deploy@prod'))).toBe(true);
    expect(list).toContain('docker push ghcr.io/org/app:v1');
    expect(list.some((x) => x.includes('git status'))).toBe(false);
    expect(list.some((x) => x.includes('curl https://example.com/health'))).toBe(false);
    expect(list.some((x) => x.includes('rsync -av src/ backup/'))).toBe(false);
  });

  it('computeContextChanges 与 rollbackContextEntries 支持版本还原、删除与 history 不足时保留当前值', () => {
    const entries: ContextEntry[] = [
      {
        key: 'api',
        value: 'v3',
        author: 'codex',
        updatedAt: 300,
        version: 3,
        history: [
          { value: 'v2', author: 'codex', updatedAt: 200, version: 2 },
          { value: 'v1', author: 'claude', updatedAt: 100, version: 1 },
        ],
      },
      {
        key: 'deep-history',
        value: 'v10',
        author: 'codex',
        updatedAt: 1000,
        version: 10,
        history: [{ value: 'v9', author: 'codex', updatedAt: 900, version: 9 }],
      },
      {
        key: 'later-added',
        value: 'new',
        author: 'claude',
        updatedAt: 400,
        version: 1,
      },
    ];

    const targetVersions = { api: 1, 'deep-history': 2 };
    expect(computeContextChanges(entries, targetVersions)).toEqual([
      { key: 'api', change: 'revert' },
      { key: 'deep-history', change: 'revert' },
      { key: 'later-added', change: 'remove' },
    ]);

    const rolled = rollbackContextEntries(entries, targetVersions);
    expect(rolled.map((e) => e.key).sort()).toEqual(['api', 'deep-history']);
    expect(rolled.find((e) => e.key === 'api')?.value).toBe('v1');
    expect(rolled.find((e) => e.key === 'api')?.version).toBe(1);
    // history 不足（找不到 v2）时保留当前值
    expect(rolled.find((e) => e.key === 'deep-history')?.value).toBe('v10');
  });
});

describe('W2 审查回归测试（P0 #1/#2、P1 #3/#4、P2 #15）', () => {
  it('P0-1：祖先目录被替换为符号链接时，预览、覆写与删除均拒绝触碰工作区外文件', () => {
    const root = makeDir();
    const ws = makeDir();
    const outside = makeDir('triumvir-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE-KEEP', 'utf8');
    writeFileSync(join(outside, 'extra.txt'), 'OUTSIDE-DO-NOT-DELETE', 'utf8');

    mkdirSync(join(ws, 'sub'), { recursive: true });
    writeFileSync(join(ws, 'sub', 'secret.txt'), 'inside-v1', 'utf8');
    const store = new CheckpointStore(join(root, 'checkpoints'));
    const snapA = store.createSnapshot(ws);

    // 快照 B 在 sub/ 下新增 extra.txt
    writeFileSync(join(ws, 'sub', 'secret.txt'), 'inside-v2', 'utf8');
    writeFileSync(join(ws, 'sub', 'extra.txt'), 'inside-extra', 'utf8');
    const snapB = store.createSnapshot(ws, snapA.manifestId);

    // 攻击场景：历史普通子目录 sub 被替换为指向工作区外的符号链接
    rmSync(join(ws, 'sub'), { recursive: true, force: true });
    symlinkSync(outside, join(ws, 'sub'));

    const diff = store.diffWithWorkspace(ws, snapA.manifestId!, { baselineManifestId: snapB.manifestId });
    expect(diff.conflicts).toContain('sub/secret.txt');
    expect(diff.conflicts).toContain('sub/extra.txt');

    const res = store.restore(ws, snapA.manifestId!, { baselineManifestId: snapB.manifestId });
    expect(res.skipped).toContain('sub/secret.txt');
    expect(res.skipped).toContain('sub/extra.txt');
    expect(res.restored).toEqual([]);

    // 工作区外的文件必须丝毫未动
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('OUTSIDE-KEEP');
    expect(existsSync(join(outside, 'extra.txt'))).toBe(true);
    expect(readFileSync(join(outside, 'extra.txt'), 'utf8')).toBe('OUTSIDE-DO-NOT-DELETE');
  });

  it('P0-2：拒绝 ../、绝对路径、Windows 盘符/流名/保留设备名、伪造 blob 哈希及跨项目 manifest', () => {
    // 路径规范校验（含 win32 规则模拟）
    for (const bad of [
      '/etc/passwd',
      '../escape.txt',
      'a/../b.txt',
      'C:\\Windows\\win.ini',
      'a\\b.txt',
      'file.txt:ads',
      'CON',
      'dir/NUL.txt',
      '.triumvir/project.json',
      '.git/config',
    ]) {
      expect(() => validateSafeRelPath(bad, 'win32')).toThrow();
    }
    expect(() => validateSafeRelPath('dir/trailing. ', 'win32')).toThrow();
    expect(() => validateSafeRelPath('dir/trailing.', 'win32')).toThrow();
    expect(validateSafeRelPath('src/index.ts', 'win32')).toEqual(['src', 'index.ts']);

    const root = makeDir();
    const ws1 = makeDir();
    const ws2 = makeDir();
    writeFileSync(join(ws1, 'a.txt'), 'hello', 'utf8');
    writeFileSync(join(ws2, 'b.txt'), 'world', 'utf8');

    const store = new CheckpointStore(join(root, 'checkpoints'));
    const snap1 = store.createSnapshot(ws1);
    const snap2 = store.createSnapshot(ws2);

    // 1. 跨项目 manifest 必须被拒绝
    expect(() => store.restore(ws1, snap2.manifestId!)).toThrow(/找不到文件快照/);

    // 2. 篡改 manifest 含 ../ 或非法 SHA 时直接拒绝读取
    const m1Path = store.manifestPath(snap1.manifestId!);
    const origJson = readFileSync(m1Path, 'utf8');
    const tamperedPath = JSON.parse(origJson);
    tamperedPath.files['../evil.txt'] = tamperedPath.files['a.txt'];
    writeFileSync(m1Path, JSON.stringify(tamperedPath), 'utf8');
    expect(store.getManifest(snap1.manifestId!)).toBeNull();

    const tamperedSha = JSON.parse(origJson);
    tamperedSha.files['a.txt'] = '../../not-a-sha';
    writeFileSync(m1Path, JSON.stringify(tamperedSha), 'utf8');
    expect(store.getManifest(snap1.manifestId!)).toBeNull();

    // 3. 恢复 manifest 但篡改磁盘 blob 内容（伪造哈希）：restore 必须校验内容哈希失败并跳过，不写入伪造内容
    writeFileSync(m1Path, origJson, 'utf8');
    const sha = JSON.parse(origJson).files['a.txt'] as string;
    writeFileSync(store.blobPath(sha), 'FORGED-MALICIOUS-CONTENT', 'utf8');
    writeFileSync(join(ws1, 'a.txt'), 'changed', 'utf8');

    const res = store.restore(ws1, snap1.manifestId!, { baselineManifestId: snap1.manifestId });
    expect(res.skipped).toContain('a.txt');
    expect(readFileSync(join(ws1, 'a.txt'), 'utf8')).toBe('changed');
  });

  it('P1-3：部分快照不删除超限遗漏文件；Windows 大小写别名不会误删刚恢复的同一文件', () => {
    const root = makeDir();
    const ws = makeDir();
    writeFileSync(join(ws, 'small.txt'), 's1', 'utf8');
    writeFileSync(join(ws, 'big.bin'), Buffer.alloc(100, 0x41));

    // 快照 1（上限足够）把 big.bin 记入 seenPaths
    const fullStore = new CheckpointStore(join(root, 'cp'));
    const snapFull = fullStore.createSnapshot(ws);

    // 快照 2（单文件上限 50B）使 big.bin 成为 skipped (state=partial)
    const partialStore = new CheckpointStore(join(root, 'cp'), { maxFileBytes: 50 });
    writeFileSync(join(ws, 'small.txt'), 's2', 'utf8');
    const snapPartial = partialStore.createSnapshot(ws, snapFull.manifestId);
    expect(snapPartial.state).toBe('partial');

    // 从 snapFull 恢复到 snapPartial：big.bin 因在 skipped 中，绝不可被删除
    writeFileSync(join(ws, 'small.txt'), 's1', 'utf8');
    const res = partialStore.restore(ws, snapPartial.manifestId!, { baselineManifestId: snapFull.manifestId });
    expect(existsSync(join(ws, 'big.bin'))).toBe(true);
    expect(readFileSync(join(ws, 'small.txt'), 'utf8')).toBe('s2');
    expect(res.restored).toEqual(['small.txt']);

    // 模拟 win32 大小写别名：seenPaths 同时含 Foo.txt 与 foo.txt，恢复 foo.txt 时不会把自身删除
    expect(canonicalPathKey('Src/Foo.ts', 'win32')).toBe(canonicalPathKey('src/foo.ts', 'win32'));
    const wsWin = makeDir();
    const winStore = new CheckpointStore(join(root, 'cp-win'), { platform: 'win32' });
    writeFileSync(join(wsWin, 'Foo.txt'), 'v1', 'utf8');
    const s1 = winStore.createSnapshot(wsWin);
    rmSync(join(wsWin, 'Foo.txt'));
    writeFileSync(join(wsWin, 'foo.txt'), 'v2', 'utf8');
    const s2 = winStore.createSnapshot(wsWin);

    const winRes = winStore.restore(wsWin, s1.manifestId!, { baselineManifestId: s2.manifestId });
    expect(winRes.skipped).toEqual([]);
    expect(existsSync(join(wsWin, 'Foo.txt'))).toBe(true);
    expect(readFileSync(join(wsWin, 'Foo.txt'), 'utf8')).toBe('v1');
  });

  it('P1-4 & P2-15：三方比对识别保留 mtime 的外部修改与外部删除；GC 清理未引用快照并释放配额', () => {
    const root = makeDir();
    const ws = makeDir();
    writeFileSync(join(ws, 'a.txt'), 'v1', 'utf8');
    writeFileSync(join(ws, 'b.txt'), 'b1', 'utf8');
    const store = new CheckpointStore(join(root, 'cp'), { maxProjectBytes: 200 });

    const snap1 = store.createSnapshot(ws);
    writeFileSync(join(ws, 'a.txt'), 'v2', 'utf8');
    writeFileSync(join(ws, 'b.txt'), 'b2', 'utf8');
    const snap2 = store.createSnapshot(ws, snap1.manifestId);

    // 保留旧 mtime 的外部修改（模拟 rsync/git 保留 mtime）-> 仍应被三方内容比对识别为冲突
    const oldTime = new Date(Date.now() - 60_000);
    writeFileSync(join(ws, 'a.txt'), 'user-same-mtime', 'utf8');
    utimesSync(join(ws, 'a.txt'), oldTime, oldTime);

    // 用户外部删除了 b.txt（基线存在、当前缺失）-> 应视为冲突而不静默补回
    rmSync(join(ws, 'b.txt'));

    const diff = store.diffWithWorkspace(ws, snap1.manifestId!, {
      baselineManifestId: snap2.manifestId,
      lastWriteTs: Date.now(),
    });
    expect(diff.conflicts.sort()).toEqual(['a.txt', 'b.txt']);

    const res = store.restore(ws, snap1.manifestId!, {
      baselineManifestId: snap2.manifestId,
      lastWriteTs: Date.now(),
    });
    expect(res.skipped.sort()).toEqual(['a.txt', 'b.txt']);
    expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('user-same-mtime');
    expect(existsSync(join(ws, 'b.txt'))).toBe(false);

    // P2-15：写满 200B 配额后再 GC 释放，即可重新成功拍快照
    writeFileSync(join(ws, 'fill.bin'), Buffer.alloc(198, 0x55));
    expect(store.createSnapshot(ws).state).toBe('none');
    const gcRes = store.gc(new Set());
    expect(gcRes.removedManifests).toBeGreaterThanOrEqual(2);
    expect(gcRes.removedBlobs).toBeGreaterThanOrEqual(2);
    writeFileSync(join(ws, 'fill.bin'), Buffer.alloc(150, 0x66));
    expect(store.createSnapshot(ws).state).toBe('ok');
  });
});
