/**
 * 分支树（§4）：按 RunSummary.parentRunId 建树。纯函数，供侧栏缩进与 BranchSwitcher 使用。
 */
import type { RunLifecycle, RunSummary } from '@shared/types';

export interface BranchNode {
  run: RunSummary;
  depth: number;
  children: BranchNode[];
}

/**
 * 把一组对话建成森林：父对话不在列表里（被删除或被搜索过滤）时，分支作为根显示。
 * 根保持传入顺序（通常按更新时间倒序）；同一父对话下的分支按创建时间正序（分支 1、分支 2…）。
 */
export function buildBranchForest(runs: RunSummary[]): BranchNode[] {
  const ids = new Set(runs.map((r) => r.id));
  const kids = new Map<string, RunSummary[]>();
  const roots: RunSummary[] = [];
  for (const r of runs) {
    if (r.parentRunId && r.parentRunId !== r.id && ids.has(r.parentRunId)) {
      kids.set(r.parentRunId, [...(kids.get(r.parentRunId) ?? []), r]);
    } else roots.push(r);
  }
  const seen = new Set<string>();
  const make = (run: RunSummary, depth: number): BranchNode => {
    seen.add(run.id);
    const children = (kids.get(run.id) ?? [])
      .filter((c) => !seen.has(c.id))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((c) => make(c, depth + 1));
    return { run, depth, children };
  };
  const forest = roots.map((r) => make(r, 0));
  // 环（数据异常）中的对话不会从任何根到达：作为根补上，避免从侧栏消失
  for (const r of runs) if (!seen.has(r.id)) forest.push(make(r, 0));
  return forest;
}

/** 先序遍历（父在前，分支紧随其后） */
export function flattenForest(forest: BranchNode[]): BranchNode[] {
  const out: BranchNode[] = [];
  const walk = (n: BranchNode): void => {
    out.push(n);
    n.children.forEach(walk);
  };
  forest.forEach(walk);
  return out;
}

/** 某对话所在分支族的根（沿 parentRunId 向上，父对话不存在时停止） */
export function rootOf(runs: RunSummary[], runId: string): RunSummary | undefined {
  const byId = new Map(runs.map((r) => [r.id, r]));
  let cur = byId.get(runId);
  const seen = new Set<string>();
  while (cur?.parentRunId && byId.has(cur.parentRunId) && !seen.has(cur.id)) {
    seen.add(cur.id);
    cur = byId.get(cur.parentRunId);
  }
  return cur;
}

/** 同一根对话的全部分支（含根本身），先序排列；BranchSwitcher 用它显示 ‹ 2 / 3 › */
export function branchFamily(runs: RunSummary[], runId: string): RunSummary[] {
  const root = rootOf(runs, runId);
  if (!root) return [];
  const [tree] = buildBranchForest(familyMembers(runs, root.id));
  return tree ? flattenForest([tree]).map((n) => n.run) : [root];
}

function familyMembers(runs: RunSummary[], rootId: string): RunSummary[] {
  const out = runs.filter((r) => r.id === rootId);
  const ids = new Set([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of runs) {
      if (!ids.has(r.id) && r.parentRunId && ids.has(r.parentRunId)) {
        ids.add(r.id);
        out.push(r);
        grew = true;
      }
    }
  }
  return out;
}

/** 两个对话是否属于同一分支族 */
export const sameFamily = (runs: RunSummary[], a: string, b: string): boolean => {
  const ra = rootOf(runs, a);
  return !!ra && ra.id === rootOf(runs, b)?.id;
};

/** 分支名：summary 的 branchLabel，缺省时根为“主线”，其余按族内序号 */
export function branchName(family: RunSummary[], run: RunSummary): string {
  if (run.branchLabel) return run.branchLabel;
  const i = family.findIndex((r) => r.id === run.id);
  return i <= 0 ? '主线' : `分支 ${i + 1}`;
}

/** 某对话的全部后代（删除时询问是否一起删除） */
export function descendants(runs: RunSummary[], runId: string): RunSummary[] {
  return familyMembers(runs, runId).filter((r) => r.id !== runId);
}

// ---------- 侧栏的生命周期分组（§6） ----------

export const lifecycleOf = (r: RunSummary): RunLifecycle => r.lifecycle ?? 'active';

/** 一棵树是否“较早”：根与所有分支都已闲置或归档（任一分支仍活跃则整棵留在上面） */
function isOlder(n: BranchNode): boolean {
  const l = lifecycleOf(n.run);
  return (l === 'idle' || l === 'archived') && n.run.status !== 'running' && n.children.every(isOlder);
}

export interface ProjectTree {
  /** 活跃（含失效）的树，按传入顺序 */
  recent: BranchNode[];
  /** 闲置 / 归档的树，折叠在“较早”里 */
  older: BranchNode[];
  /** 该项目中工作区已失效的对话数 */
  missing: number;
}

export function groupProjectTree(runs: RunSummary[], activeId?: string | null): ProjectTree {
  const forest = buildBranchForest(runs);
  const recent: BranchNode[] = [];
  const older: BranchNode[] = [];
  for (const t of forest) {
    // 正在查看的对话所在的树不折叠，避免选中项被藏起来
    const holdsActive = !!activeId && flattenForest([t]).some((n) => n.run.id === activeId);
    (isOlder(t) && !holdsActive ? older : recent).push(t);
  }
  return { recent, older, missing: runs.filter((r) => lifecycleOf(r) === 'missing').length };
}
