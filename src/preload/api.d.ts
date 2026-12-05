import type { AgentHealth, AgentId, AgentModels, ContextEntry, ModelChoice, ModelSettings, RunDetail, RunEvent, RunSummary, ThemeMode, Workflow } from '../shared/types';

export interface HubApi {
  agentsHealth(): Promise<AgentHealth[]>;
  /** 各 Agent 的头像（本机应用图标的 data URL） */
  agentIcons(): Promise<Partial<Record<AgentId, string>>>;
  agentModels(refresh?: boolean): Promise<AgentModels>;
  modelSettings(): Promise<ModelSettings>;
  setModel(agent: AgentId, choice: ModelChoice): Promise<ModelSettings>;
  themeMode(): Promise<ThemeMode>;
  setThemeMode(mode: ThemeMode): Promise<ThemeMode>;
  /** scope：对话任务的 runId；省略为全局 */
  contextList(scope?: string): Promise<ContextEntry[]>;
  contextSet(key: string, value: string): Promise<ContextEntry>;
  contextDelete(key: string): Promise<void>;
  onContextChanged(cb: (e: { scope: string; list: ContextEntry[] }) => void): () => void;
  workflowList(): Promise<Workflow[]>;
  workflowSave(wf: Workflow): Promise<void>;
  workflowRun(wf: Workflow): Promise<string>;
  workflowCancel(runId: string): Promise<void>;
  workflowApprove(runId: string, nodeId: string, ok: boolean): Promise<void>;
  onRunEvent(cb: (ev: RunEvent) => void): () => void;
  runsList(): Promise<RunSummary[]>;
  runsGet(runId: string): Promise<RunDetail | null>;
  runsRename(runId: string, title: string): Promise<void>;
  runsDelete(runId: string): Promise<void>;
  runsFollowUp(runId: string, nodeId: string, text: string): Promise<void>;
  onRunsChanged(cb: (list: RunSummary[]) => void): () => void;
  chatStart(workspace: string, text: string): Promise<string>;
  chatSend(runId: string, text: string): Promise<void>;
  respondPermission(requestId: string, allow: boolean): Promise<void>;
  pickDirectory(): Promise<string | null>;
  appInfo(): Promise<{ mcpUrl: string; defaultWorkspace: string }>;
}

declare global {
  interface Window {
    hub: HubApi;
  }
}
