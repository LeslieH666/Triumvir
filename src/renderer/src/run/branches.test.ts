import { describe, expect, it } from 'vitest';
import type { RunSummary } from '@shared/types';
import { branchFamily, branchName, buildBranchForest, descendants, flattenForest, groupProjectTree, sameFamily } from './branches';

const run = (id: string, p: Partial<RunSummary> = {}): RunSummary => ({
  id,
  kind: 'chat',
  title: id,
  workflowName: '对话',
  status: 'done',
  startedAt: 0,
  updatedAt: 0,
  agents: ['claude'],
  workspace: '/ws',
  ...p,
});

// 按更新时间倒序：分支 b2 最近活跃，排在父对话前面
const runs = [
  run('b2', { parentRunId: 'a', startedAt: 30, branchLabel: '分支 3' }),
  run('x', { startedAt: 5 }),
  run('a', { startedAt: 10 }),
  run('b1', { parentRunId: 'a', startedAt: 20, branchLabel: '分支 2' }),
  run('c', { parentRunId: 'b1', startedAt: 40 }),
];

describe('分支树', () => {
  it('分支缩进在父对话下，同一父对话下按创建时间排列', () => {
    const flat = flattenForest(buildBranchForest(runs)).map((n) => `${'  '.repeat(n.depth)}${n.run.id}`);
    expect(flat).toEqual(['x', 'a', '  b1', '    c', '  b2']);
  });

  it('父对话不在列表中（已删除或被搜索过滤）时分支作为根', () => {
    const flat = flattenForest(buildBranchForest(runs.filter((r) => r.id !== 'a')));
    expect(flat.filter((n) => n.depth === 0).map((n) => n.run.id)).toEqual(['b2', 'x', 'b1']);
  });

  it('parentRunId 成环时也不会丢失对话', () => {
    const loop = [run('p', { parentRunId: 'q' }), run('q', { parentRunId: 'p' })];
    expect(flattenForest(buildBranchForest(loop)).map((n) => n.run.id).sort()).toEqual(['p', 'q']);
  });

  it('branchFamily 返回同一根对话的全部分支（先序），用于 ‹ 2 / 4 ›', () => {
    expect(branchFamily(runs, 'c').map((r) => r.id)).toEqual(['a', 'b1', 'c', 'b2']);
    expect(branchFamily(runs, 'x').map((r) => r.id)).toEqual(['x']);
    expect(sameFamily(runs, 'b2', 'c')).toBe(true);
    expect(sameFamily(runs, 'x', 'a')).toBe(false);
  });

  it('分支名：优先 branchLabel，根为“主线”', () => {
    const fam = branchFamily(runs, 'a');
    expect(fam.map((r) => branchName(fam, r))).toEqual(['主线', '分支 2', '分支 3', '分支 3']);
  });

  it('descendants 列出全部后代（删除时询问）', () => {
    expect(descendants(runs, 'a').map((r) => r.id).sort()).toEqual(['b1', 'b2', 'c']);
    expect(descendants(runs, 'c')).toEqual([]);
  });
});

describe('侧栏生命周期分组', () => {
  it('闲置 / 归档的树折叠到“较早”，任一分支仍活跃则整棵留在上面', () => {
    const list = [
      run('new'),
      run('old', { lifecycle: 'idle' }),
      run('arch', { lifecycle: 'archived' }),
      run('oldParent', { lifecycle: 'archived' }),
      run('liveKid', { parentRunId: 'oldParent', lifecycle: 'active' }),
      run('gone', { lifecycle: 'missing' }),
    ];
    const g = groupProjectTree(list);
    expect(g.recent.map((t) => t.run.id)).toEqual(['new', 'oldParent', 'gone']);
    expect(g.older.map((t) => t.run.id)).toEqual(['old', 'arch']);
    expect(g.missing).toBe(1);
  });

  it('正在查看的对话所在的树不折叠；运行中的也不折叠', () => {
    const list = [run('old', { lifecycle: 'idle' }), run('busy', { lifecycle: 'idle', status: 'running' })];
    expect(groupProjectTree(list, 'old').older).toEqual([]);
    expect(groupProjectTree(list).older.map((t) => t.run.id)).toEqual(['old']);
  });
});
