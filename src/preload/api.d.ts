import type { AgentHealth, ContextEntry, RunDetail, RunEvent, RunSummary, Workflow } from '../shared/types';

export interface HubApi {
  agentsHealth(): Promise<AgentHealth[]>;
  contextList(): Promise<ContextEntry[]>;
  contextSet(key: string, value: string): Promise<ContextEntry>;
  contextDelete(key: string): Promise<void>;
  onContextChanged(cb: (list: ContextEntry[]) => void): () => void;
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
  pickDirectory(): Promise<string | null>;
  appInfo(): Promise<{ mcpUrl: string; defaultWorkspace: string }>;
}

declare global {
  interface Window {
    hub: HubApi;
  }
}
