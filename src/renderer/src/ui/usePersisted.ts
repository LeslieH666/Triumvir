import { useCallback, useState } from 'react';

type Persistable = string | number | boolean | string[];

/**
 * 判断读回的值是否与初始值同形：
 * - 数组：必须是数组，且每一项都是字符串（目前只持久化字符串数组）
 * - 数字：必须是有限数
 * - 字符串 / 布尔：typeof 相同
 * null、对象、类型不符都视为不合法
 */
export function sameShape<T extends Persistable>(v: unknown, initial: T): v is T {
  if (Array.isArray(initial)) return Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (v === null || typeof v === 'object') return false;
  if (typeof initial === 'number') return typeof v === 'number' && Number.isFinite(v);
  return typeof v === typeof initial;
}

/** 读取 localStorage 中保存的值；不可用、格式不对或未通过校验时返回初始值 */
export function readPersisted<T extends Persistable>(key: string, initial: T, validate?: (v: T) => boolean): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return initial;
    const v = JSON.parse(raw) as unknown;
    if (!sameShape(v, initial)) return initial;
    return validate && !validate(v) ? initial : v;
  } catch {
    return initial;
  }
}

/**
 * 记在 localStorage 里的界面状态（侧栏折叠、所在页面、区块展开等），只用于本机的界面偏好。
 * validate：在形状校验之外的取值校验（如只接受某几个视图名），不通过时回退到初始值。
 */
export function usePersisted<T extends Persistable>(key: string, initial: T, validate?: (v: T) => boolean): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => readPersisted(key, initial, validate));
  const set = useCallback(
    (nv: T) => {
      try {
        localStorage.setItem(key, JSON.stringify(nv));
      } catch {
        // 存储不可用时只在本次会话内生效
      }
      setV(nv);
    },
    [key],
  );
  return [v, set];
}
