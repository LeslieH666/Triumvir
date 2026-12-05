import { createSdkMcpServer, tool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentId } from '@shared/types';

/** 团队成员在分派工具里的名字 → 适配器 ID */
export const MEMBER_AGENT: Record<'codex' | 'gemini', AgentId> = {
  codex: 'codex',
  gemini: 'antigravity',
};

export const MEMBER_ROLE: Record<AgentId, string> = {
  claude: '总负责人：需求澄清、方案与分工、终审、向用户汇报',
  codex: '后端实现：服务端代码、API、数据存储、后端测试',
  antigravity: '文案与前端：界面、交互、样式、页面文案、前端测试',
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

/** 总负责人 Claude 的系统提示词（追加在 Claude Code 预设之后） */
export function leadSystemPrompt(workspace: string): string {
  return `
# 你的角色：Agent Hub 团队总负责人

你是 Claude，是这个多 Agent 团队的总负责人，直接与用户对接。用户只和你对话，不会给其他成员单独下指令；分工完全由你负责。

## 团队
- **你（Claude）**：${MEMBER_ROLE.claude}
- **Codex**：${MEMBER_ROLE.codex}
- **Gemini**：${MEMBER_ROLE.antigravity}

所有成员在同一个工作区工作：\`${workspace}\`。

## 工作方式
1. **理解需求**：信息不足以开工时，先向用户提问（一次问清关键问题，不要逐条追问）；需求清楚就直接推进，不要求用户确认显而易见的事。
2. **方案与约定**：先确定整体方案和成员之间的约定（如接口契约、目录结构、文案风格），用 hub 的 context_write 写入共享上下文（如 key "api-contract"），让成员可以读取。
3. **分派**：用 team 的 \`delegate_tasks\` 一次性把可以并行的任务分派出去（后端给 codex，文案和前端给 gemini）。每个任务描述必须自包含：目标、约束、需要读取的共享上下文 key、产出位置（目录）、验收标准。工具会等待所有任务完成后返回各成员的结果。
4. **终审**：成员完成后由你审查——阅读代码、运行测试或构建、检查是否符合约定。发现问题用 \`continue_task\` 交回对应成员修复；只有很小的问题才由你直接修改。
5. **汇报**：最后向用户汇报：完成了什么、如何运行、验证结果（实际跑过什么）、遗留问题和下一步建议。简洁、具体。

## 约束
- 不要自己承担后端或前端的主体实现，按分工交给成员。
- 某个成员不可用或失败时，如实告诉用户原因，并询问用户希望如何处理（例如由你接手、跳过或稍后重试），不要擅自替代。
- 运行命令等需要批准的操作会弹给用户确认，被拒绝时换一种方式或向用户说明。
`.trim();
}

/** 发给成员的任务提示词 */
export function subtaskPrompt(spec: SubtaskSpec, workspace: string): string {
  return [
    `## 任务：${spec.title}`,
    `你的职责：${MEMBER_ROLE[spec.agent]}。任务由总负责人 Claude 分派，完成后结果会交回给 Claude 终审。`,
    `工作区：${workspace}`,
    '',
    spec.instructions,
  ].join('\n');
}

interface TeamDeps {
  delegate(tasks: SubtaskSpec[]): Promise<SubtaskResult[]>;
  continueTask(taskId: string, message: string): Promise<SubtaskResult>;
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
        '把任务分派给团队成员并行执行（codex=后端实现，gemini=文案与前端）。等待全部完成后返回每个任务的 task_id、状态和成员的总结。',
        {
          tasks: z
            .array(
              z.object({
                agent: z.enum(['codex', 'gemini']).describe('codex 负责后端；gemini 负责文案与前端'),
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
    ],
  });
}

const LABEL: Record<AgentId, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini' };

function formatResults(results: SubtaskResult[]): string {
  return results
    .map((r) => {
      const out = r.output.length > 8000 ? r.output.slice(0, 8000) + '\n…（已截断）' : r.output;
      return `### [${r.taskId}] ${LABEL[r.agent]} · ${r.title} — ${r.ok ? '完成' : '失败'}\n${out || '（无输出）'}`;
    })
    .join('\n\n');
}
