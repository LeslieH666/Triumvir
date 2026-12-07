import { describe, expect, it } from 'vitest';
import { applyPatch, DesignPatchError, invertPatch, rebasePatch } from './patch';
import type { Patch } from './types';

describe('设计补丁', () => {
  it('不可变地执行补丁并按实际数组位置逆转', () => {
    const doc = { rows: [{ value: 1 }, { value: 2 }], 'a~/': '保留', extra: true };
    const patch: Patch = [
      { op: 'remove', path: '/rows/0' }, { op: 'add', path: '/rows/-', value: { value: 3 } },
      { op: 'add', path: '/a~0~1', value: '覆盖' }, { op: 'remove', path: '/extra' },
      { op: 'replace', path: '/rows/1/value', value: 4 },
    ];
    const result = applyPatch(doc, patch);
    expect(result).toEqual({ rows: [{ value: 2 }, { value: 4 }], 'a~/': '覆盖' });
    expect(doc.rows).toEqual([{ value: 1 }, { value: 2 }]);
    expect(applyPatch(result, invertPatch(doc, patch))).toEqual(doc);
  });

  it.each(['/rows/2', '/rows/-', '/rows/00', '/rows/-1', '/rows/0/nested', '/a~2', '/__proto__/value'])(
    '拒绝无效或越界路径 %s', (path) => {
      expect(() => applyPatch({ rows: [1] }, [{ op: 'replace', path, value: 0 }])).toThrow(DesignPatchError);
    },
  );

  it('拒绝超出数组末尾插入', () => {
    expect(() => applyPatch([1], [{ op: 'add', path: '/2', value: 2 }])).toThrow(DesignPatchError);
  });

  it('保留转义并支持相对片段根路径', () => {
    const value = { 'a/b': { title: '旧' } };
    const result = rebasePatch('/a~1b', [{ op: 'replace', path: '', value: { title: '新' } }]);
    expect(result).toEqual([{ op: 'replace', path: '/a~1b', value: { title: '新' } }]);
    expect(applyPatch(value, result)).toEqual({ 'a/b': { title: '新' } });
    expect(rebasePatch('', [{ op: 'remove', path: '/a~1b/title' }])).toEqual([{ op: 'remove', path: '/a~1b/title' }]);
    expect(() => rebasePatch('/a~1b', [{ op: 'remove', path: '../title' }])).toThrow(DesignPatchError);
  });
});
