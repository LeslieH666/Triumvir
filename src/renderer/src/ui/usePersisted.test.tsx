import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { readPersisted, sameShape, usePersisted } from './usePersisted';

beforeEach(() => localStorage.clear());

describe('usePersisted 形状校验', () => {
  it.each<[string, unknown, unknown, boolean]>([
    ['字符串数组', ['a', 'b'], [], true],
    ['数组里混入非字符串', ['a', 1], [], false],
    ['对象冒充数组', {}, [], false],
    ['null 冒充数组', null, [], false],
    ['null 冒充字符串', null, '', false],
    ['对象冒充字符串', { a: 1 }, '', false],
    ['数组冒充字符串', ['x'], '', false],
    ['数字', 320, 0, true],
    ['NaN 不算数字', Number.NaN, 0, false],
    ['字符串冒充数字', '320', 0, false],
    ['布尔', true, false, true],
    ['字符串冒充布尔', 'true', false, false],
  ])('%s', (_name, v, initial, ok) => {
    expect(sameShape(v, initial as string)).toBe(ok);
  });

  it('projects 存成 null / {} / 损坏的 JSON 时回退到默认值', () => {
    for (const raw of ['null', '{}', '{"0":"/a"}', 'not json', '"str"']) {
      localStorage.setItem('projects', raw);
      expect(readPersisted<string[]>('projects', [])).toEqual([]);
    }
    localStorage.setItem('projects', '["/a","/b"]');
    expect(readPersisted<string[]>('projects', [])).toEqual(['/a', '/b']);
  });

  it('validate 拒绝的取值回退到默认值（如旧版存下的 settings 视图）', () => {
    localStorage.setItem('mainView', '"settings"');
    const isWork = (v: string): boolean => v === 'chat' || v === 'canvas';
    expect(readPersisted('mainView', 'chat', isWork)).toBe('chat');
    localStorage.setItem('mainView', '"canvas"');
    expect(readPersisted('mainView', 'chat', isWork)).toBe('canvas');
  });

  it('写入后更新状态并持久化', () => {
    const { result } = renderHook(() => usePersisted<number>('w', 300));
    act(() => result.current[1](420));
    expect(result.current[0]).toBe(420);
    expect(localStorage.getItem('w')).toBe('420');
  });
});
