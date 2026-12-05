import {
  AGENT_LABELS,
  DEFAULT_ROLES,
  ROLE_DESCRIPTIONS,
  type AgentId,
  type Role,
  type RoleAssignment,
  type RoleScores,
} from '@shared/types';

/**
 * 方案评审：用“谁的方案最好”作为分工依据。
 *
 * 相比“各写一份计划、互相投票、通过率最高者负责”，这里做了几处改进：
 * 1. 一份方案同时覆盖前端与后端两部分，出方案、评审各只需一轮（两轮内部都并行），共 6 次调用；
 * 2. 盲评：方案以 A/B/C 呈现，且不评自己的方案，避免自评偏高或认出“自家”方案；
 * 3. 打分（0–10）代替通过 / 不通过，前端、后端分开打分，区分度更高；
 * 4. 分配时整体最优：枚举三人三职的全部排列，取「前端得分 + 后端得分」最大者，
 *    同一个 Agent 不会同时包揽前后端，剩下的一位负责审查与文案；平分时倾向默认分工；
 * 5. 胜出的方案不浪费：写入共享上下文（plan-frontend / plan-backend），由方案作者按自己的方案实现；
 * 6. 出方案和评审都在只读模式下进行，不会改动工作区。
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

/** 枚举全部排列，取前端 + 后端得分最高的分工；平分时与默认分工越接近越好 */
export function bestAssignment(scores: RoleScores): RoleAssignment {
  let best: RoleAssignment = { ...DEFAULT_ROLES };
  let bestKey = -Infinity;
  for (const perm of permutations(AGENTS)) {
    const r = Object.fromEntries(ROLES.map((role, i) => [role, perm[i]])) as RoleAssignment;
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
