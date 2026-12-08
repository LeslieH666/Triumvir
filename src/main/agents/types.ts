import type { AgentEvent, AgentHealth, AgentId, PermissionMode, TaskSpec } from '@shared/types';

export function omitEnvironmentKeys(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const excluded = new Set(names.map((name) => name.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([key]) => !excluded.has(key.toUpperCase())));
}

export interface RunContext {
  /** 平台本地 MCP 服务地址，Agent 通过它读写共享上下文 */
  mcpUrl: string;
  /** 统筹模式下的 HTTP team MCP 地址（/mcp/<token>/<runId>/team） */
  teamMcpUrl?: string;
  signal: AbortSignal;
  /** 需要批准的工具调用交给界面上的用户决定；未提供时一律拒绝 */
  requestPermission?(
    tool: string,
    input: Record<string, unknown>,
    meta?: { requestId: string; expiresAt?: number },
  ): Promise<boolean>;
  /** 权限审批模式；决定各家原生的沙箱 / 放行级别（逐条审批仍走 requestPermission） */
  permissionMode?: PermissionMode;
  /** 统筹附加的系统提示词（Claude 走 systemPrompt.append；Codex 拼入提示词前部） */
  systemPromptAppend?: string;
  /** 不在提示词前附加通用协作说明（已在系统提示词中说明） */
  skipPreamble?: boolean;
  /** 设计规格生成专用：使用独立的纯文本会话，不挂载平台 MCP。 */
  textOnly?: boolean;
  /** 独立设计生图会话；仅允许订阅内置生图能力。 */
  designImage?: { referencePaths: string[] };
  /** 远程执行专用：任务唯一键、工作区锁归属者、已落盘序号回调、权限远端同步与任务结束通知 */
  remoteRunKey?: string;
  remoteLockOwner?: string;
  onRemoteProgress?: (runKey: string, seq: number) => void;
  onRemoteRunDone?: (runKey: string) => void;
  onRemotePermissionResolved?: (requestId: string, allow: boolean, expired: boolean) => void;
}

export interface AgentAdapter {
  readonly id: AgentId;
  health(): Promise<AgentHealth>;
  /** 执行一个任务，流式产出统一事件；最后一个事件应为 done（或抛错） */
  run(task: TaskSpec, ctx: RunContext): AsyncIterable<AgentEvent>;
}

/** 结构化原生会话失效错误：仅在明确确认目标会话/线程不存在且尚未接受任务时抛出（评审 #10） */
export class SessionNotFoundError extends Error {
  readonly code = 'SESSION_NOT_FOUND' as const;
  constructor(
    readonly agent: AgentId,
    readonly sessionId: string,
    detail: string,
  ) {
    super(detail);
    this.name = 'SessionNotFoundError';
  }
}

/** 给所有 Agent 的统一协作说明，附加在提示词前 */
export function collaborationPreamble(agent: AgentId, readOnly?: boolean): string {
  // 只读任务（方案评审）：评审需要盲评，不能借共享上下文留下署名，也不需要读取别人的产出
  if (readOnly) {
    return `你是 Agent 协同平台中的 ${agent}。这是一个只读任务：只阅读与分析，不要创建或修改文件，不要运行命令，不要调用 hub 的 context_write。直接在最终回复中给出结果。\n\n`;
  }
  return [
    `你是 Agent 协同平台中的 ${agent}，与其他 Agent 分工完成同一个项目。`,
    '平台提供名为 "hub" 的 MCP 服务：',
    '- 开始前用 context_list / context_read 了解已有的需求、决策和其他 Agent 的产出；',
    '- 做出重要决策或完成产出时，用 context_write 记录（key 简短明确，如 "api-contract"）。',
    '完成后用简洁的总结作为最终回复，便于下游节点使用。',
    '',
  ].join('\n');
}
