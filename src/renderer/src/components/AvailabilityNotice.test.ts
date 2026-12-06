import { describe, expect, it } from 'vitest';
import type { AgentAvailability, AgentId, Availability, AvailabilityMap, RoleSettings } from '@shared/types';
import { computeGate, describeIssues } from './AvailabilityNotice';

const map = (states: Partial<Record<AgentId, Availability>>): AvailabilityMap => {
  const one = (agent: AgentId): AgentAvailability => ({ agent, state: states[agent] ?? 'ready', canLaunch: states[agent] === 'not-running' });
  return { claude: one('claude'), codex: one('codex'), antigravity: one('antigravity') };
};
const manual: RoleSettings = { mode: 'manual', manual: { frontend: 'claude', backend: 'codex', review: 'antigravity' } };

describe('computeGate', () => {
  it('可用性未知或全部就绪时不提示', () => {
    expect(computeGate(null, manual).issues).toEqual([]);
    expect(computeGate(map({}), manual).issues).toEqual([]);
  });

  it('没有可用成员时禁止发送', () => {
    const g = computeGate(map({ claude: 'not-logged-in', codex: 'not-logged-in', antigravity: 'not-installed' }), manual);
    expect(g.blocked).toContain('没有可用成员');
  });

  it('自动分工时不提示（由后端重新分工）', () => {
    expect(computeGate(map({ antigravity: 'not-running' }), { ...manual, mode: 'auto' }).issues).toEqual([]);
  });

  it('手动分工中有不可用成员：给出替代，审查不交给后端实现者', () => {
    const g = computeGate(map({ antigravity: 'not-running' }), manual);
    expect(g.issues.map((i) => i.role)).toEqual(['review']);
    expect(g.swap).toEqual({ frontend: 'claude', backend: 'codex', review: 'claude' });
    expect(g.swapLabel).toBe('Claude');
    expect(describeIssues(g.issues)).toBe('你指定的审查与文案负责人 Gemini 未运行');
  });

  it('后端负责人不可用：避免与前端同一人', () => {
    const g = computeGate(map({ codex: 'quota-exhausted' }), manual);
    // 只剩 Claude 与 Gemini：前端是 Claude，审查是 Gemini，后端只能二选一，优先不冲突者——都冲突时取第一位可用成员
    expect(g.swap?.backend).toBeDefined();
    expect(g.swap?.backend).not.toBe('codex');
    expect(g.signature).toBe('backend:codex:quota-exhausted');
  });
});

describe('computeGate：临时分工与统筹', () => {
  it('override 只包含被替换的职责（随这条消息发送，不改设置）', () => {
    const g = computeGate(map({ antigravity: 'not-running' }), manual);
    expect(g.override).toEqual({ review: 'claude' });
  });

  it('Claude 与 Codex 都不可用时无法开始（没有统筹）', () => {
    const g = computeGate(map({ claude: 'not-logged-in', codex: 'quota-exhausted' }), manual);
    expect(g.blocked).toContain('统筹');
  });

  it('Claude 不可用但 Codex 可用时不阻止发送', () => {
    expect(computeGate(map({ claude: 'not-logged-in' }), { ...manual, mode: 'auto' }).blocked).toBeNull();
  });
});
