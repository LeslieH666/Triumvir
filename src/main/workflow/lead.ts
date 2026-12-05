import { createSdkMcpServer, tool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  AGENT_LABELS,
  ROLE_DESCRIPTIONS,
  type AgentId,
  type ArtifactReport,
  type Role,
  type RoleAssignment,
} from '@shared/types';
import { describeRoles } from './roles';

/** 团队成员在分派工具里的名字 → 适配器 ID */
export const MEMBER_AGENT: Record<'claude' | 'codex' | 'gemini', AgentId> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'antigravity',
};

export interface SubtaskSpec {
  agent: AgentId;
  title: string;
  instructions: string;
}

export interface SubtaskResult {
  taskId: string;
  agent: AgentId;
  title: string;
  ok: boolean;
  output: string;
}

/** 分工的来历，写进提示词，便于总负责人向用户解释 */
export type RoleSource = 'default' | 'manual' | 'review' | 'project';
const SOURCE_TEXT: Record<RoleSource, string> = {
  default: '这是默认分工（暂无评审依据）。',
  manual: '这是用户手动指定的分工，请严格遵守，不要调整，也不要调用 select_roles。',
  review: '这是方案评审得出的分工：各成员的方案已写入共享上下文 plan-frontend / plan-backend，实现时以此为准。',
  project: '这是本项目之前方案评审得出的分工，沿用即可（共享上下文中可能有之前的 plan-frontend / plan-backend）。',
};

/** 某个 Agent 承担的职责描述 */
export function rolesOf(agent: AgentId, roles: RoleAssignment): string {
  const mine = (Object.keys(roles) as Role[]).filter((r) => roles[r] === agent);
  return mine.length ? mine.map((r) => ROLE_DESCRIPTIONS[r]).join('；') : '协助完成总负责人分派的任务';
}

/** 总负责人 Claude 的系统提示词（追加在 Claude Code 预设之后） */
export function leadSystemPrompt(
  workspace: string,
  roles: RoleAssignment,
  source: RoleSource,
  canReview: boolean,
): string {
  const member = (a: AgentId): string => (a === 'antigravity' ? 'gemini' : a);
  return `
# 你的角色：Agent Hub 团队总负责人

你是 Claude，是这个多 Agent 团队的总负责人，直接与用户对接。用户只和你对话，不会给其他成员单独下指令；分工和协调由你负责。

## 当前分工
- **总负责人（你）**：需求澄清、方案与约定、分派、终审、向用户汇报
${describeRoles(roles)}

${SOURCE_TEXT[source]}
${
  canReview
    ? `
### 分工可以调整
默认分工只是没有依据时的起点。对于**同时包含前端和后端、规模不小**的新需求，在分派之前先调用 team 的 \`select_roles\`：
三位成员各写一份方案并互相盲评，按得分重新分工。小改动、纯前端或纯后端、问答类请求不要调用（成本较高）。
`
    : ''
}
所有成员在同一个工作区工作：\`${workspace}\`。

## 工作方式
1. **理解需求**：信息不足以开工时，先向用户提问（一次问清关键问题）；需求清楚就直接推进。
2. **方案与约定**：确定整体方案和成员之间的约定（接口契约、目录结构、文案风格），用 hub 的 context_write 写入共享上下文（如 key "api-contract"）。
3. **分派**：用 team 的 \`delegate_tasks\` 一次性把可以并行的实现任务分派出去：前端给 ${member(roles.frontend)}，后端给 ${member(roles.backend)}。
   你自己（claude）也可以作为成员被分派——会启动一个独立的 Claude 会话去实现，与其他成员并行。
   每个任务描述必须自包含：目标、约束、需要读取的共享上下文 key、产出位置、验收标准。
4. **审查**：实现完成后，把后端代码审查和页面文案打磨分派给 ${member(roles.review)}（审查与文案）。
5. **终审**：你亲自验收——阅读关键代码、运行测试或构建、启动服务实测。发现问题用 \`continue_task\` 交回对应成员；只有很小的问题才由你直接修改。
6. **产物汇报**：交付前调用 team 的 \`report_artifacts\`，申报产物文件、启动方式（命令与访问地址）、可分发的软件包；平台会在对话末尾生成产物卡片。
7. **汇报**：最后向用户汇报：完成了什么、验证结果（实际跑过什么）、遗留问题和下一步建议。启动方式和产物已在卡片中，正文简要提及即可。

## 约束
- 实现工作按分工交给对应成员，不要自己在主会话里承担主体实现（需要你实现的部分，用 delegate_tasks 分派给 claude）。
- 某个成员不可用或失败时，如实告诉用户原因，并询问希望如何处理（换人、由你接手、跳过或稍后重试），不要擅自替代。
- 运行命令等需要批准的操作可能会弹给用户确认，被拒绝时换一种方式或向用户说明。
`.trim();
}

/** 发给成员的任务提示词 */
export function subtaskPrompt(spec: SubtaskSpec, workspace: string, roles: RoleAssignment): string {
  return [
    `## 任务：${spec.title}`,
    `你的职责：${rolesOf(spec.agent, roles)}。任务由总负责人 Claude 分派，完成后结果会交回给 Claude 终审。`,
    `工作区：${workspace}`,
    '',
    spec.instructions,
  ].join('\n');
}

interface TeamDeps {
  delegate(tasks: SubtaskSpec[]): Promise<SubtaskResult[]>;
  continueTask(taskId: string, message: string): Promise<SubtaskResult>;
  /** 方案评审重新分工；未提供表示手动分工，不允许调整 */
  selectRoles?(requirement: string): Promise<string>;
  reportArtifacts(report: ArtifactReport): void;
}

/** 总负责人专用的进程内 MCP 服务：分派任务、让成员返工 */
export function createTeamServer(deps: TeamDeps): McpServerConfig {
  return createSdkMcpServer({
    name: 'team',
    version: '0.1.0',
    alwaysLoad: true,
    tools: [
      tool(
        'delegate_tasks',
        '把任务分派给团队成员并行执行（按当前分工：见系统提示词）。claude 表示启动一个独立的 Claude 会话作为成员。等待全部完成后返回每个任务的 task_id、状态和成员的总结。',
        {
          tasks: z
            .array(
              z.object({
                agent: z.enum(['claude', 'codex', 'gemini']).describe('执行该任务的成员，按当前分工选择'),
                title: z.string().describe('简短任务名，如“后端 API 实现”'),
                instructions: z.string().describe('自包含的任务说明：目标、约束、要读取的共享上下文 key、产出目录、验收标准'),
              }),
            )
            .min(1),
        },
        async ({ tasks }) => {
          const results = await deps.delegate(
            tasks.map((t) => ({ agent: MEMBER_AGENT[t.agent], title: t.title, instructions: t.instructions })),
          );
          return { content: [{ type: 'text', text: formatResults(results) }] };
        },
      ),
      tool(
        'continue_task',
        '在某个已分派任务的成员会话上继续（例如终审发现问题后让其修复），等待完成后返回结果。',
        {
          task_id: z.string().describe('delegate_tasks 返回的 task_id，如 task-1'),
          message: z.string().describe('给该成员的具体修改要求'),
        },
        async ({ task_id, message }) => {
          const r = await deps.continueTask(task_id, message);
          return { content: [{ type: 'text', text: formatResults([r]) }], isError: !r.ok };
        },
      ),
      ...(deps.selectRoles
        ? [
            tool(
              'select_roles',
              '方案评审：三位成员（Claude、Codex、Gemini）各自为需求写一份前端+后端方案，再互相盲评打分，按得分重新分配前端、后端、审查与文案。耗时数分钟，只用于规模较大、前后端兼有的新需求。返回新分工、各方案得分，胜出方案写入共享上下文 plan-frontend / plan-backend。',
              {
                requirement: z
                  .string()
                  .describe('完整、自包含的需求描述（含你和用户已确认的约束），成员只能看到这段文字'),
              },
              async ({ requirement }) => ({ content: [{ type: 'text', text: await deps.selectRoles!(requirement) }] }),
            ),
          ]
        : []),
      tool(
        'report_artifacts',
        '交付前申报本次的产物，平台会在对话末尾显示产物卡片（文件、启动方式、软件包），并自动附上检测到的文件变更。路径一律相对工作区。',
        {
          summary: z.string().optional().describe('一句话说明交付了什么'),
          files: z
            .array(z.object({ path: z.string(), description: z.string().optional() }))
            .default([])
            .describe('关键产物文件（入口、主要模块、测试），不必列出全部变更'),
          run: z
            .array(
              z.object({
                label: z.string().describe('如“启动服务”“运行测试”'),
                command: z.string().optional().describe('在工作区执行的命令'),
                url: z.string().optional().describe('启动后的访问地址，如 http://localhost:3000'),
                cwd: z.string().optional().describe('命令执行目录（相对工作区），默认工作区根目录'),
              }),
            )
            .default([]),
          packages: z
            .array(z.object({ path: z.string(), label: z.string().optional() }))
            .default([])
            .describe('可分发的安装包、压缩包、构建产物目录'),
        },
        async (report) => {
          deps.reportArtifacts(report);
          return { content: [{ type: 'text', text: '已记录产物，将在对话末尾展示给用户。' }] };
        },
      ),
    ],
  });
}

function formatResults(results: SubtaskResult[]): string {
  return results
    .map((r) => {
      const out = r.output.length > 8000 ? r.output.slice(0, 8000) + '\n…（已截断）' : r.output;
      return `### [${r.taskId}] ${AGENT_LABELS[r.agent]} · ${r.title} — ${r.ok ? '完成' : '失败'}\n${out || '（无输出）'}`;
    })
    .join('\n\n');
}
