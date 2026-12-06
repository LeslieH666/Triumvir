import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { FileChange } from '@shared/types';
import type { Workspace } from '../workspace/types';

/**
 * 工作区快照：每轮开始和结束各拍一次，比较得出本轮新增 / 修改 / 删除的文件。
 * 不依赖 git（工作区不一定是仓库），跳过依赖目录与版本库目录。
 */
export type Snapshot = Map<string, { size: number; mtime: number }>;

export const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.cache', '.DS_Store', '.triumvir']);
const MAX_FILES = 20000;
const MAX_LINE_COUNT_BYTES = 2 * 1024 * 1024;

export function snapshot(root: string): Snapshot {
  const snap: Snapshot = new Map();
  const walk = (dir: string): void => {
    if (snap.size >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          const st = statSync(p);
          snap.set(relative(root, p), { size: st.size, mtime: st.mtimeMs });
        } catch {
          // 文件在遍历中被删除
        }
        if (snap.size >= MAX_FILES) return;
      }
    }
  };
  walk(root);
  return snap;
}

export function diffSnapshots(root: string, before: Snapshot, after: Snapshot): FileChange[] {
  const changes: FileChange[] = [];
  for (const [path, cur] of after) {
    const prev = before.get(path);
    if (prev && prev.size === cur.size && prev.mtime === cur.mtime) continue;
    changes.push({ path, status: prev ? 'modified' : 'added', lines: countLines(join(root, path), cur.size) });
  }
  for (const path of before.keys()) if (!after.has(path)) changes.push({ path, status: 'deleted' });
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function countLinesFromBuffer(buf: Buffer): number | undefined {
  // 含 NUL 视为二进制
  if (buf.subarray(0, 8000).includes(0)) return undefined;
  let n = 0;
  for (const b of buf) if (b === 10) n++;
  return buf.length && buf[buf.length - 1] !== 10 ? n + 1 : n;
}

function countLines(file: string, size: number): number | undefined {
  if (size > MAX_LINE_COUNT_BYTES) return undefined;
  try {
    return countLinesFromBuffer(readFileSync(file));
  } catch {
    return undefined;
  }
}

/** 经 Workspace 抽象计算前后快照差异（本机与远程统一） */
export async function diffSnapshotsWs(ws: Workspace, before: Snapshot, after: Snapshot): Promise<FileChange[]> {
  if (ws.host === 'local') {
    return diffSnapshots(ws.rootPath, before, after);
  }
  const changes: FileChange[] = [];
  for (const [p, cur] of after) {
    const prev = before.get(p);
    if (prev && prev.size === cur.size && prev.mtime === cur.mtime) continue;
    let lines: number | undefined;
    if (cur.size <= MAX_LINE_COUNT_BYTES) {
      try {
        lines = countLinesFromBuffer(await ws.readFile(p));
      } catch {
        lines = undefined;
      }
    }
    changes.push({ path: p, status: prev ? 'modified' : 'added', lines });
  }
  for (const p of before.keys()) if (!after.has(p)) changes.push({ path: p, status: 'deleted' });
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}
