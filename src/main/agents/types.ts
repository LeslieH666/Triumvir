import type { AgentEvent, AgentHealth, AgentId, TaskSpec } from '@shared/types';

export interface RunContext {
  /** 平台本地 MCP 服务地址，Agent 通过它读写共享上下文 */
  mcpUrl: string;
  signal: AbortSignal;
}

export interface AgentAdapter {
  readonly id: AgentId;
  health(): Promise<AgentHealth>;
  /** 执行一个任务，流式产出统一事件；最后一个事件应为 done（或抛错） */
  run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent>;
}

/** 给所有 Agent 的统一协作说明，附加在提示词前 */
export function collaborationPreamble(agent: AgentId): string {
  return [
    `你是 Agent 协同平台中的 ${agent}，与其他 Agent 分工完成同一个项目。`,
    '平台提供名为 "hub" 的 MCP 服务：',
    '- 开始前用 context_list / context_read 了解已有的需求、决策和其他 Agent 的产出；',
    '- 做出重要决策或完成产出时，用 context_write 记录（key 简短明确，如 "api-contract"）。',
    '完成后用简洁的总结作为最终回复，便于下游节点使用。',
    '',
  ].join('\n');
}
