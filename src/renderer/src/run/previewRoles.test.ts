import { describe, expect, it } from 'vitest';
import { DEFAULT_ROLES, type AgentId, type Availability, type AvailabilityMap } from '@shared/types';
import { previewRoles } from './previewRoles';

const avail = (down: Partial<Record<AgentId, Availability>> = {}): AvailabilityMap =>
  Object.fromEntries((['claude', 'codex', 'antigravity'] as AgentId[]).map((a) => [a, { agent: a, state: down[a] ?? 'ready' }])) as AvailabilityMap;

describe('previewRoles（与 main/workflow/roles.ts remapRoles 一致）', () => {
  it('3 人可用：不变；可用性未知时也不变', () => {
    expect(previewRoles(DEFAULT_ROLES, 'default', avail())).toMatchObject({ ok: true, roles: DEFAULT_ROLES, adjusted: false, lead: 'claude' });
    expect(previewRoles(DEFAULT_ROLES, 'default', null)).toMatchObject({ ok: true, roles: DEFAULT_ROLES });
  });

  it('Claude 未登录：保留 Codex 的后端职责，Gemini 接前端兼审查，Codex 担任统筹', () => {
    const p = previewRoles(DEFAULT_ROLES, 'default', avail({ claude: 'not-logged-in' }));
    expect(p).toMatchObject({ ok: true, lead: 'codex', adjusted: true, roles: { frontend: 'antigravity', backend: 'codex', review: 'antigravity' } });
    if (p.ok) expect(p.note).toContain('Claude（未登录）');
  });

  it('Gemini 未运行：原前后端不变，审查交给前端（Claude）', () => {
    const p = previewRoles(DEFAULT_ROLES, 'default', avail({ antigravity: 'not-running' }));
    expect(p).toMatchObject({ ok: true, lead: 'claude', roles: { frontend: 'claude', backend: 'codex', review: 'claude' } });
  });

  it('Codex 额度用完：保留 Claude 前端，Gemini 接后端', () => {
    const p = previewRoles(DEFAULT_ROLES, 'project', avail({ codex: 'quota-exhausted' }));
    expect(p).toMatchObject({ ok: true, roles: { frontend: 'claude', backend: 'antigravity', review: 'claude' } });
  });

  it('原前后端都不可用时按评审分数，无分数时接近默认分工', () => {
    const base = { frontend: 'codex', backend: 'claude', review: 'antigravity' } as const;
    // 只剩 claude 与 antigravity？——此处原前端 codex 不可用、原后端 claude 可用 → 保留 claude 后端
    expect(previewRoles(base, 'review', avail({ codex: 'not-installed' }))).toMatchObject({ roles: { frontend: 'antigravity', backend: 'claude' } });
    const base2 = { frontend: 'antigravity', backend: 'antigravity', review: 'antigravity' } as const;
    const scores = { claude: { frontend: 3, backend: 9, reviews: 1 }, codex: { frontend: 9, backend: 2, reviews: 1 } };
    expect(previewRoles(base2, 'review', avail({ antigravity: 'not-running' }), scores)).toMatchObject({
      roles: { frontend: 'codex', backend: 'claude', review: 'codex' },
    });
    expect(previewRoles(base2, 'review', avail({ antigravity: 'not-running' }))).toMatchObject({
      roles: { frontend: 'claude', backend: 'codex', review: 'claude' },
    });
  });

  it('只剩 Claude：包揽全部；只剩 Codex：担任统筹并包揽', () => {
    expect(previewRoles(DEFAULT_ROLES, 'default', avail({ codex: 'not-installed', antigravity: 'not-running' }))).toMatchObject({
      ok: true,
      lead: 'claude',
      roles: { frontend: 'claude', backend: 'claude', review: 'claude' },
    });
    expect(previewRoles(DEFAULT_ROLES, 'default', avail({ claude: 'not-logged-in', antigravity: 'not-running' }))).toMatchObject({
      ok: true,
      lead: 'codex',
      roles: { frontend: 'codex', backend: 'codex', review: 'codex' },
    });
  });

  it('手动分工不替换，只在 Claude 不可用时换统筹；没有 Claude / Codex 时无法开始', () => {
    const manual = { frontend: 'antigravity', backend: 'codex', review: 'claude' } as const;
    expect(previewRoles(manual, 'manual', avail({ claude: 'not-logged-in' }))).toMatchObject({ ok: true, lead: 'codex', roles: manual, adjusted: false });
    expect(previewRoles(DEFAULT_ROLES, 'default', avail({ claude: 'not-logged-in', codex: 'not-installed' }))).toMatchObject({ ok: false });
    expect(previewRoles(DEFAULT_ROLES, 'default', avail({ claude: 'not-logged-in', codex: 'not-installed', antigravity: 'not-running' }))).toMatchObject({ ok: false });
  });
});

import { remapRoles } from '../../../main/workflow/roles';

describe('previewRoles 与 remapRoles 全组合一致', () => {
  it('所有可用性组合 × 分工来源 × 若干基础分工', () => {
    const states: Availability[] = ['ready', 'not-logged-in'];
    const bases = [
      DEFAULT_ROLES,
      { frontend: 'codex', backend: 'claude', review: 'antigravity' },
      { frontend: 'antigravity', backend: 'codex', review: 'claude' },
      { frontend: 'claude', backend: 'claude', review: 'codex' },
    ] as const;
    const scores = { antigravity: { frontend: 9, backend: 1, reviews: 1 }, claude: { frontend: 2, backend: 8, reviews: 1 } };
    for (const c of states) for (const x of states) for (const g of states) {
      const map = avail({ claude: c, codex: x, antigravity: g });
      for (const base of bases) for (const source of ['default', 'manual', 'review', 'project'] as const) for (const sc of [undefined, scores]) {
        const real = remapRoles({ ...base }, source, map, sc);
        const mine = previewRoles({ ...base }, source, map, sc);
        expect(mine.ok).toBe(real.ok);
        if (real.ok && mine.ok) {
          expect(mine.roles).toEqual(real.roles);
          expect(mine.lead).toBe(real.lead);
        }
      }
    }
  });
});
