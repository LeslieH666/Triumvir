/** 使用本机 CLI 的成员（Gemini 走 Antigravity 应用，不在此列）；约定见共享上下文 cli-slim-contract */
export type CliAgent = 'claude' | 'codex';
export const isCliAgent = (id: string): id is CliAgent => id === 'claude' || id === 'codex';
