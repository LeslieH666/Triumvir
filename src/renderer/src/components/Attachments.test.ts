import { describe, expect, it } from 'vitest';
import { ATTACHMENT_LIMITS } from '@shared/types';
import { addDrafts, formatBytes, joinWorkspace, type DraftItem } from './Attachments';

const d = (name: string, size = 100, sourcePath?: string): DraftItem => ({
  id: name,
  draft: { name, mime: 'text/plain', size, sourcePath: sourcePath ?? `/tmp/${name}` },
});

describe('addDrafts', () => {
  it('拒绝超过大小上限的文件', () => {
    const r = addDrafts([], [d('big.zip', ATTACHMENT_LIMITS.maxFileBytes + 1), d('ok.txt')]);
    expect(r.list.map((x) => x.draft.name)).toEqual(['ok.txt']);
    expect(r.errors[0]).toContain('big.zip');
  });

  it('超过数量上限时忽略多余的文件', () => {
    const many = Array.from({ length: ATTACHMENT_LIMITS.maxFiles + 2 }, (_, i) => d(`f${i}.txt`));
    const r = addDrafts([], many);
    expect(r.list.length).toBe(ATTACHMENT_LIMITS.maxFiles);
    expect(r.errors[0]).toContain('已忽略 2 个');
  });

  it('同一路径不重复添加；疑似密钥文件给出提醒', () => {
    const r = addDrafts([d('a.txt')], [d('a.txt'), d('.env')]);
    expect(r.list.map((x) => x.draft.name)).toEqual(['a.txt', '.env']);
    expect(r.warnings[0]).toContain('.env');
  });
});

describe('工具函数', () => {
  it('formatBytes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });
  it('joinWorkspace 按工作区的分隔符拼接', () => {
    expect(joinWorkspace('/Users/me/proj/', '.triumvir/attachments/r1/1-a.png')).toBe('/Users/me/proj/.triumvir/attachments/r1/1-a.png');
    expect(joinWorkspace('D:\\proj', '.triumvir/attachments/r1/1-a.png')).toBe('D:\\proj\\.triumvir\\attachments\\r1\\1-a.png');
  });
});
