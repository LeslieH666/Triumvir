import type { Patch, PatchOp } from './types';

export class DesignPatchError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`补丁路径「${path || '根节点'}」无效：${reason}`);
    this.name = 'DesignPatchError';
  }
}

function parsePointer(path: string): string[] {
  if (path === '') return [];
  if (typeof path !== 'string' || !path.startsWith('/') || /~(?![01])/.test(path)) {
    throw new DesignPatchError(path, '应使用 JSON Pointer');
  }
  const tokens = path.slice(1).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (tokens.some((key) => ['__proto__', 'prototype', 'constructor'].includes(key))) {
    throw new DesignPatchError(path, '包含保留属性');
  }
  return tokens;
}

function arrayIndex(array: unknown[], key: string, path: string, adding = false): number {
  if (adding && key === '-') return array.length;
  const index = Number(key);
  if (!/^(0|[1-9][0-9]*)$/.test(key) || !Number.isSafeInteger(index) || index > array.length || (!adding && index === array.length)) {
    throw new DesignPatchError(path, '数组索引越界');
  }
  return index;
}

function child(node: unknown, key: string, path: string): unknown {
  if (Array.isArray(node)) return node[arrayIndex(node, key, path)];
  if (node && typeof node === 'object' && Object.hasOwn(node, key)) return (node as Record<string, unknown>)[key];
  throw new DesignPatchError(path, '目标不存在');
}

export function readPointer(doc: unknown, path: string): unknown {
  return parsePointer(path).reduce((node, key) => child(node, key, path), doc);
}

function runPatch(doc: unknown, patch: Patch, inverse?: Patch): unknown {
  if (!Array.isArray(patch)) throw new DesignPatchError('', '应提供补丁数组');
  let next = structuredClone(doc);
  for (const op of patch) {
    if (!op || !['add', 'remove', 'replace'].includes(op.op) || (op.op !== 'remove' && !Object.hasOwn(op, 'value'))) {
      throw new DesignPatchError(op?.path ?? '', '不支持的补丁操作或缺少值');
    }
    const { path } = op;
    const tokens = parsePointer(path);
    const key = tokens.pop();
    if (key === undefined) {
      if (op.op === 'remove') throw new DesignPatchError(path, '不能删除整个文档');
      inverse?.unshift({ op: 'replace', path, value: structuredClone(next) });
      next = structuredClone(op.value);
      continue;
    }
    const parent = tokens.reduce((node, token) => child(node, token, path), next);
    let undo: PatchOp;
    if (Array.isArray(parent)) {
      const index = arrayIndex(parent, key, path, op.op === 'add');
      if (op.op === 'add') {
        const undoPath = key === '-' ? path.slice(0, -1) + index : path;
        parent.splice(index, 0, structuredClone(op.value));
        undo = { op: 'remove', path: undoPath };
      } else {
        const value = inverse && structuredClone(parent[index]);
        undo = { op: op.op === 'remove' ? 'add' : 'replace', path, value };
        if (op.op === 'remove') parent.splice(index, 1);
        else parent[index] = structuredClone(op.value);
      }
    } else {
      if (!parent || typeof parent !== 'object') throw new DesignPatchError(path, '父节点不是对象或数组');
      const obj = parent as Record<string, unknown>;
      const exists = Object.hasOwn(obj, key);
      if (!exists && op.op !== 'add') throw new DesignPatchError(path, '目标不存在');
      undo = exists
        ? { op: op.op === 'remove' ? 'add' : 'replace', path, value: inverse && structuredClone(obj[key]) }
        : { op: 'remove', path };
      if (op.op === 'remove') delete obj[key];
      else obj[key] = structuredClone(op.value);
    }
    inverse?.unshift(undo);
  }
  return next;
}

export function applyPatch<T>(doc: T, patch: Patch): T {
  return runPatch(doc, patch) as T;
}

export function invertPatch(doc: unknown, patch: Patch): Patch {
  const inverse: Patch = [];
  runPatch(doc, patch, inverse);
  return inverse;
}

export function rebasePatch(fragmentPath: string, patch: Patch): Patch {
  parsePointer(fragmentPath);
  if (!Array.isArray(patch)) throw new DesignPatchError(fragmentPath, '应提供补丁数组');
  return patch.map((op) => {
    parsePointer(op.path);
    return { ...op, path: fragmentPath + op.path };
  });
}
