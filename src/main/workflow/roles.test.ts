import { describe, expect, it } from 'vitest';
import { DEFAULT_ROLES, type AgentId, type Availability, type AvailabilityMap } from '@shared/types';
import { deriveAvailability } from '../agents/availability';
import { bestAssignment, remapRoles } from './roles';
import { leadSystemPrompt } from './lead';

function makeAvail(states: Record<AgentId, Availability>): AvailabilityMap {
  return {
    claude: { agent: 'claude', state: states.claude },
    codex: { agent: 'codex', state: states.codex },
    antigravity: { agent: 'antigravity', state: states.antigravity },
  };
}

describe('分工重映射矩阵（3 / 2 / 1 / 0 人及 Claude 不可用）', () => {
  it('3 人全部可用：保持原分工不变，Claude 担任统筹', () => {
    const avail = makeAvail({ claude: 'ready', codex: 'ready', antigravity: 'ready' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.roles).toEqual(DEFAULT_ROLES);
      expect(res.source).toBe('default');
      expect(res.lead).toBe('claude');
      expect(res.unavailable).toEqual({});
    }
  });

  it('2 人可用（Antigravity 未运行）：Claude 前端、Codex 后端、Claude 审查（审查≠后端）', () => {
    const avail = makeAvail({ claude: 'ready', codex: 'ready', antigravity: 'not-running' });
    const res = remapRoles(DEFAULT_ROLES, 'project', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('fallback');
      expect(res.lead).toBe('claude');
      expect(res.roles).toEqual({ frontend: 'claude', backend: 'codex', review: 'claude' });
      expect(res.roles.review).not.toBe(res.roles.backend);
      expect(res.unavailable).toEqual({ antigravity: 'not-running' });
      expect(res.note).toContain('Gemini');
    }
  });

  it('2 人可用（Codex 未登录）：Claude 前端+审查、Gemini 后端', () => {
    const avail = makeAvail({ claude: 'ready', codex: 'not-logged-in', antigravity: 'ready' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('fallback');
      expect(res.lead).toBe('claude');
      expect(res.roles).toEqual({ frontend: 'claude', backend: 'antigravity', review: 'claude' });
      expect(res.roles.review).not.toBe(res.roles.backend);
    }
  });

  it('2 人可用且 Claude 不可用：Codex 担任统筹并做后端，Gemini 做前端与审查', () => {
    const avail = makeAvail({ claude: 'not-logged-in', codex: 'ready', antigravity: 'ready' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('fallback');
      expect(res.lead).toBe('codex');
      expect(res.roles).toEqual({ frontend: 'antigravity', backend: 'codex', review: 'antigravity' });
      expect(res.roles.review).not.toBe(res.roles.backend);
      expect(res.unavailable).toEqual({ claude: 'not-logged-in' });
      expect(res.note).toContain('担任统筹');
      expect(res.note).not.toContain('总负责人');
    }
  });

  it('1 人可用（仅 Claude）：全包并标记 soloClaude（审查用独立只读会话）', () => {
    const avail = makeAvail({ claude: 'ready', codex: 'quota-exhausted', antigravity: 'not-running' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('fallback');
      expect(res.lead).toBe('claude');
      expect(res.soloClaude).toBe(true);
      expect(res.roles).toEqual({ frontend: 'claude', backend: 'claude', review: 'claude' });
    }
  });

  it('1 人可用（仅 Codex，Claude 不可用）：Codex 担任统筹并承担全部职责', () => {
    const avail = makeAvail({ claude: 'quota-exhausted', codex: 'ready', antigravity: 'not-installed' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('fallback');
      expect(res.lead).toBe('codex');
      expect(res.roles).toEqual({ frontend: 'codex', backend: 'codex', review: 'codex' });
      expect(res.note).toContain('担任统筹');
      expect(res.note).not.toContain('总负责人');
    }
  });

  it('1 人可用（仅 Antigravity，Claude 与 Codex 均不可用）：返回错误', () => {
    const avail = makeAvail({ claude: 'not-logged-in', codex: 'not-logged-in', antigravity: 'ready' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('Claude');
      expect(res.error).toContain('Codex');
      expect(res.error).toContain('担任统筹');
      expect(res.error).not.toContain('总负责人');
    }
  });

  it('0 人可用：返回错误并列出原因', () => {
    const avail = makeAvail({ claude: 'not-logged-in', codex: 'quota-exhausted', antigravity: 'not-installed' });
    const res = remapRoles(DEFAULT_ROLES, 'default', avail);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('没有可用成员');
    }
  });

  it('手动分工不重映射 roles，仅在 Claude 不可用且 Codex 可用时切换 lead', () => {
    const manual = { frontend: 'antigravity', backend: 'claude', review: 'codex' } as const;
    const avail = makeAvail({ claude: 'not-logged-in', codex: 'ready', antigravity: 'ready' });
    const res = remapRoles({ ...manual }, 'manual', avail);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.source).toBe('manual');
      expect(res.roles).toEqual(manual);
      expect(res.lead).toBe('codex');
      expect(res.note).toContain('担任统筹');
      expect(res.note).not.toContain('总负责人');
    }
  });

  it('leadSystemPrompt 明确统筹身份与用户最终决策权', () => {
    const prompt = leadSystemPrompt({
      workspace: '/tmp/ws',
      roles: DEFAULT_ROLES,
      source: 'default',
      canReview: true,
    });
    expect(prompt).toContain('你是团队的统筹（总负责人）');
    expect(prompt).toContain('用户是需求方和最终决策者，重要取舍交给用户决定');
  });
});

describe('bestAssignment 与 deriveAvailability', () => {
  it('2 人评审时选总分最高组合，且审查=前端≠后端', () => {
    const assigned = bestAssignment(
      {
        claude: { frontend: 9, backend: 6, reviews: 1 },
        codex: { frontend: 7, backend: 9.5, reviews: 1 },
      },
      ['claude', 'codex'],
    );
    expect(assigned).toEqual({ frontend: 'claude', backend: 'codex', review: 'claude' });
    expect(assigned.review).not.toBe(assigned.backend);
  });

  it('deriveAvailability 正确推导五级状态', () => {
    expect(deriveAvailability({ id: 'antigravity', installed: false, loggedIn: false }).state).toBe('not-installed');
    const notRunning = deriveAvailability({ id: 'antigravity', installed: true, loggedIn: false });
    expect(notRunning.state).toBe('not-running');
    expect(notRunning.canLaunch).toBe(true);
    expect(deriveAvailability({ id: 'codex', installed: true, loggedIn: false }).state).toBe('not-logged-in');
    const exhausted = deriveAvailability(
      { id: 'claude', installed: true, loggedIn: true },
      { agent: 'claude', ok: true, fiveHour: { usedPercent: 100, resetsAt: 1700000000000 }, fetchedAt: Date.now() },
    );
    expect(exhausted.state).toBe('quota-exhausted');
    expect(exhausted.resetsAt).toBe(1700000000000);
    expect(deriveAvailability({ id: 'claude', installed: true, loggedIn: true }).state).toBe('ready');
  });
});
