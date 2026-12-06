import {
  AGENT_LABELS,
  AVAILABILITY_LABELS,
  DEFAULT_ROLES,
  ROLE_DESCRIPTIONS,
  type AgentId,
  type Availability,
  type AvailabilityMap,
  type Role,
  type RoleAssignment,
  type RoleScores,
} from '@shared/types';

/**
 * 方案评审：用“谁的方案最好”作为分工依据。
 * 支持根据当前可用成员（3 人或 2 人）进行盲评与整体最优分工，并在部分成员不可用时按规则重映射。
 */

export const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const ROLES: Role[] = ['frontend', 'backend', 'review'];

export function planPrompt(requirement: string, workspace: string): string {
  return `## 任务：为下面的需求写一份实施方案（方案评审，只读）

团队会比较几份方案，用评审结果决定谁负责前端、谁负责后端。请认真写出你自己的方案。

### 需求
${requirement}

### 工作区
${workspace}（可以阅读已有文件了解现状）

### 要求
- **只输出方案，不要创建或修改任何文件，不要运行命令。**
- 严格按下面两个二级标题组织，每部分 300–600 字：
  - \`## 前端\`：页面与组件结构、交互与状态、样式方案、与后端的接口调用、前端测试方式
  - \`## 后端\`：技术选型、接口设计（方法、路径、请求与响应）、数据存储、错误处理、后端测试方式
- 具体、可执行，写出关键取舍的理由；不要寒暄。`;
}

export function reviewPrompt(requirement: string, plans: { label: string; text: string }[]): string {
  return `## 任务：评审几份实施方案（只读）

下面是同一需求的几份方案（作者匿名）。请分别给每份方案的「前端」和「后端」部分打分（0–10 分，可以有小数），
标准：是否满足需求、设计是否合理可行、接口与边界是否清楚、测试与风险考虑是否到位。不要修改任何文件，不要运行命令。

### 需求
${requirement}

${plans.map((p) => `### 方案 ${p.label}\n${p.text}`).join('\n\n')}

### 输出格式
先用几句话说明理由，最后输出一个 JSON 代码块（只包含上面出现的方案）：
\`\`\`json
{ ${plans.map((p) => `"${p.label}": { "frontend": 0, "backend": 0 }`).join(', ')} }
\`\`\``;
}

/** 从评审回复中取出各方案的分数 */
export function parseScores(text: string, labels: string[]): Record<string, { frontend: number; backend: number }> {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates = blocks.length ? blocks.reverse() : [text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)];
  for (const c of candidates) {
    try {
      const data = JSON.parse(c) as Record<string, { frontend?: unknown; backend?: unknown }>;
      const out: Record<string, { frontend: number; backend: number }> = {};
      for (const l of labels) {
        const v = data[l];
        if (!v) continue;
        const clamp = (x: unknown): number => Math.max(0, Math.min(10, Number(x) || 0));
        out[l] = { frontend: clamp(v.frontend), backend: clamp(v.backend) };
      }
      if (Object.keys(out).length) return out;
    } catch {
      // 尝试下一个代码块
    }
  }
  return {};
}

/** 汇总同行评分 → 平均分 */
export function averageScores(
  received: Partial<Record<AgentId, { frontend: number; backend: number }[]>>,
): RoleScores {
  const scores: RoleScores = {};
  for (const a of AGENTS) {
    const list = received[a] ?? [];
    if (!list.length) continue;
    const avg = (k: 'frontend' | 'backend'): number =>
      Math.round((list.reduce((n, s) => n + s[k], 0) / list.length) * 10) / 10;
    scores[a] = { frontend: avg('frontend'), backend: avg('backend'), reviews: list.length };
  }
  return scores;
}

/**
 * 枚举可用成员的合法分工，取前端 + 后端得分最高者；平分时与默认分工越接近越好。
 * - 3 人可用：三人三职全排列（互不重复）
 * - 2 人可用：允许前端负责人兼审查与文案，但审查 ≠ 后端实现者
 * - 1 人可用：由唯一可用成员承担三职
 */
export function bestAssignment(scores: RoleScores, available: AgentId[] = AGENTS): RoleAssignment {
  const pool = [...new Set(available)];
  if (pool.length === 0) return { ...DEFAULT_ROLES };
  if (pool.length === 1) return { frontend: pool[0], backend: pool[0], review: pool[0] };

  const candidates: RoleAssignment[] = [];
  if (pool.length >= 3) {
    for (const perm of permutations(pool)) {
      candidates.push({ frontend: perm[0], backend: perm[1], review: perm[2] });
    }
  } else {
    // 2 人：A 前端 + 审查，B 后端；或 B 前端 + 审查，A 后端（保证审查 ≠ 后端）
    const [a, b] = pool;
    candidates.push({ frontend: a, backend: b, review: a });
    candidates.push({ frontend: b, backend: a, review: b });
  }

  let best = candidates[0];
  let bestKey = -Infinity;
  for (const r of candidates) {
    const total = (scores[r.frontend]?.frontend ?? 0) + (scores[r.backend]?.backend ?? 0);
    const sameAsDefault = ROLES.filter((role) => r[role] === DEFAULT_ROLES[role]).length;
    const key = total * 10 + sameAsDefault * 0.01;
    if (key > bestKey) {
      bestKey = key;
      best = r;
    }
  }
  return best;
}

export type RemapResult =
  | {
      ok: true;
      roles: RoleAssignment;
      source: 'default' | 'manual' | 'review' | 'project' | 'fallback';
      lead: AgentId;
      unavailable: Partial<Record<AgentId, Availability>>;
      note?: string;
      /** 仅 Claude 一人可用，审查任务使用独立只读会话 */
      soloClaude?: boolean;
    }
  | {
      ok: false;
      error: string;
      unavailable: Partial<Record<AgentId, Availability>>;
    };

/**
 * 按当前可用成员重映射分工（docs/edge-cases.md §8.3 & contract-w1 第 5 条）：
 * - 0 人可用：返回错误，说明各成员原因
 * - Claude 不可用且 Codex 可用：Codex 担任统筹（lead = 'codex'）
 * - Claude 与 Codex 均不可用（仅 Gemini 可用）：无法担任对话统筹，返回错误
 * - 手动分工：不重映射 roles（界面发送前提示），仅在需要时切换 lead
 * - 3 人可用：原样保留
 * - 2 人可用（A、B）：A 前端，B 后端，审查交给 A（优先沿用原分工中仍可用的职责，其次按评审分数）
 * - 1 人可用：仅 Claude 时全包 + soloClaude；仅 Codex 时 Codex 担任统筹并全包
 */
export function remapRoles(
  baseRoles: RoleAssignment,
  baseSource: 'default' | 'manual' | 'review' | 'project',
  availability: AvailabilityMap,
  scores?: RoleScores,
): RemapResult {
  const available = AGENTS.filter((a) => availability[a].state === 'ready');
  const unavailable: Partial<Record<AgentId, Availability>> = {};
  for (const a of AGENTS) {
    if (availability[a].state !== 'ready') unavailable[a] = availability[a].state;
  }

  const unavailableSummary = (): string =>
    (Object.entries(unavailable) as [AgentId, Availability][])
      .map(([a, st]) => `${AGENT_LABELS[a]}（${AVAILABILITY_LABELS[st]}）`)
      .join('、');

  if (available.length === 0) {
    return {
      ok: false,
      unavailable,
      error: `当前没有可用成员（${unavailableSummary()}），请先登录、启动应用或等待额度重置后再试。`,
    };
  }

  const lead: AgentId | null = available.includes('claude')
    ? 'claude'
    : available.includes('codex')
      ? 'codex'
      : null;

  if (!lead) {
    return {
      ok: false,
      unavailable,
      error: `对话模式需要 Claude 或 Codex 担任统筹（当前不可用：${unavailableSummary()}）。请先登录 Claude/Codex，或改用工作流模式。`,
    };
  }

  if (baseSource === 'manual') {
    const soloClaude = available.length === 1 && available[0] === 'claude';
    const leadNote =
      lead !== 'claude'
        ? `Claude ${AVAILABILITY_LABELS[availability.claude.state]}，本轮改由 ${AGENT_LABELS[lead]} 担任统筹`
        : undefined;
    return {
      ok: true,
      roles: { ...baseRoles },
      source: 'manual',
      lead,
      unavailable,
      ...(leadNote ? { note: leadNote } : {}),
      ...(soloClaude ? { soloClaude: true } : {}),
    };
  }

  if (available.length === 3) {
    return {
      ok: true,
      roles: { ...baseRoles },
      source: baseSource,
      lead: 'claude',
      unavailable: {},
    };
  }

  if (available.length === 2) {
    const [a, b] = available;
    let frontend: AgentId;
    let backend: AgentId;

    const feOk = available.includes(baseRoles.frontend);
    const beOk = available.includes(baseRoles.backend);
    if (feOk && beOk && baseRoles.frontend !== baseRoles.backend) {
      frontend = baseRoles.frontend;
      backend = baseRoles.backend;
    } else if (feOk && !beOk) {
      frontend = baseRoles.frontend;
      backend = frontend === a ? b : a;
    } else if (!feOk && beOk) {
      backend = baseRoles.backend;
      frontend = backend === a ? b : a;
    } else if (scores) {
      const assigned = bestAssignment(scores, available);
      frontend = assigned.frontend;
      backend = assigned.backend;
    } else {
      // 回退：优先接近默认分工
      const assigned = bestAssignment({}, available);
      frontend = assigned.frontend;
      backend = assigned.backend;
    }

    const roles: RoleAssignment = { frontend, backend, review: frontend };
    const leadPart = lead !== 'claude' ? `由 ${AGENT_LABELS[lead]} 担任统筹，` : '';
    const note = `${unavailableSummary()}，${leadPart}本轮调整为 ${AGENT_LABELS[frontend]} 负责前端与审查、${AGENT_LABELS[backend]} 负责后端`;
    return {
      ok: true,
      roles,
      source: 'fallback',
      lead,
      unavailable,
      note,
    };
  }

  // 仅 1 人可用（必为 claude 或 codex，因为仅 antigravity 已在上面返回错误）
  const solo = available[0];
  const roles: RoleAssignment = { frontend: solo, backend: solo, review: solo };
  const soloClaude = solo === 'claude';
  const note = soloClaude
    ? `${unavailableSummary()}，本轮仅 Claude 可用，承担前后端并以独立只读会话进行审查`
    : `${unavailableSummary()}，本轮由 Codex 担任统筹并承担全部职责`;

  return {
    ok: true,
    roles,
    source: 'fallback',
    lead,
    unavailable,
    note,
    ...(soloClaude ? { soloClaude: true } : {}),
  };
}

/** 从方案中取出某一部分（## 前端 / ## 后端），取不到时返回全文 */
export function planSection(plan: string, role: 'frontend' | 'backend'): string {
  const title = role === 'frontend' ? '前端' : '后端';
  const m = plan.match(new RegExp(`^#{1,3}\\s*${title}[^\\n]*\\n([\\s\\S]*?)(?=^#{1,2}\\s|$(?![\\s\\S]))`, 'm'));
  return (m?.[1] ?? plan).trim();
}

export function describeRoles(roles: RoleAssignment): string {
  return ROLES.map((r) => `- **${AGENT_LABELS[roles[r]]}**：${ROLE_DESCRIPTIONS[r]}`).join('\n');
}

function permutations<T>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((p) => [x, ...p]));
}
