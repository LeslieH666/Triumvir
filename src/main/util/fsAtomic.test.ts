import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonSafe, writeJsonAtomic } from './fsAtomic';

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'triumvir-fs-atomic-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('fsAtomic', () => {
  it('原子写入后无临时文件残留，并创建 .bak 备份上一版本', () => {
    const dir = makeDir();
    const file = join(dir, 'nested', 'state.json');

    writeJsonAtomic(file, { step: 1, name: 'v1' });
    expect(readJsonSafe<{ step: number; name: string }>(file)).toEqual({ step: 1, name: 'v1' });
    expect(readdirSync(join(dir, 'nested')).filter((f) => f.includes('.tmp.'))).toEqual([]);

    writeJsonAtomic(file, { step: 2, name: 'v2' });
    expect(readJsonSafe<{ step: number; name: string }>(file)).toEqual({ step: 2, name: 'v2' });
    expect(readdirSync(join(dir, 'nested')).sort()).toEqual(['state.json', 'state.json.bak']);
  });

  it('主文件 JSON 损坏时自动回退到 .bak', () => {
    const dir = makeDir();
    const file = join(dir, 'data.json');

    writeJsonAtomic(file, { ok: true, version: 1 });
    writeJsonAtomic(file, { ok: true, version: 2 });
    // 模拟写入中途损坏主文件
    writeFileSync(file, '{ broken json ...', 'utf8');

    expect(readJsonSafe<{ ok: boolean; version: number }>(file)).toEqual({ ok: true, version: 1 });
  });

  it('主文件已损坏时再次写入不会用坏主文件覆盖完好的 .bak（评审 #11）', () => {
    const dir = makeDir();
    const file = join(dir, 'preserve-bak.json');

    writeJsonAtomic(file, { version: 1 });
    writeJsonAtomic(file, { version: 2 });
    // 主文件损坏，.bak 仍是合法的 version=1
    writeFileSync(file, '{ truncated', 'utf8');

    // 从 .bak 恢复后写回新版本：不应把损坏的主文件写进 .bak
    writeJsonAtomic(file, { version: 3 });
    expect(JSON.parse(readFileSync(`${file}.bak`, 'utf8'))).toEqual({ version: 1 });
    expect(readJsonSafe<{ version: number }>(file)).toEqual({ version: 3 });
    expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([]);
  });

  it('主文件缺失但 .bak 完好时自动回退', () => {
    const dir = makeDir();
    const file = join(dir, 'missing.json');

    writeJsonAtomic(file, { recovered: 'yes' });
    writeJsonAtomic(file, { recovered: 'v2' });
    rmSync(file);

    expect(readJsonSafe<{ recovered: string }>(file)).toEqual({ recovered: 'yes' });
  });

  it('主文件与 .bak 均损坏或不存在时返回 fallback', () => {
    const dir = makeDir();
    const file = join(dir, 'bad.json');

    expect(readJsonSafe(file, { empty: true })).toEqual({ empty: true });

    writeFileSync(file, 'not json', 'utf8');
    writeFileSync(`${file}.bak`, 'also not json', 'utf8');
    expect(readJsonSafe(file, { empty: true })).toEqual({ empty: true });
  });
});
