import type { AgentHealth, AgentId, AgentModels, ContextEntry, ModelChoice, ModelSettings, PermissionMode, QuotaMap, RoleAssignment, RoleScores, RoleSettings, RunDetail, RunEvent, RunSummary, ThemeMode, Workflow } from '../shared/types';

/** 与 NodeJS.Platform 相同的取值；renderer 的 tsconfig 不含 node 类型，故在此展开 */
export type HubPlatform =
  | 'aix' | 'android' | 'darwin' | 'freebsd' | 'haiku' | 'linux' | 'openbsd' | 'sunos' | 'win32' | 'cygwin' | 'netbsd';

export interface HubApi {
  /** 当前操作系统（process.platform），同步只读 */
  readonly platform: HubPlatform;
  agentsHealth(): Promise<AgentHealth[]>;
  /** 各 Agent 的头像（本机应用图标的 data URL） */
  agentIcons(): Promise<Partial<Record<AgentId, string>>>;
  agentModels(refresh?: boolean): Promise<AgentModels>;
  agentQuota(refresh?: boolean): Promise<QuotaMap>;
  onQuotaChanged(cb: (q: QuotaMap) => void): () => void;
  modelSettings(): Promise<ModelSettings>;
  setModel(agent: AgentId, choice: ModelChoice): Promise<ModelSettings>;
  themeMode(): Promise<ThemeMode>;
  setThemeMode(mode: ThemeMode): Promise<ThemeMode>;
  permissionMode(): Promise<PermissionMode>;
  setPermissionMode(mode: PermissionMode): Promise<PermissionMode>;
  roleSettings(): Promise<RoleSettings>;
  setRoleSettings(r: RoleSettings): Promise<RoleSettings>;
  /** 某个项目最近一次方案评审得出的分工 */
  projectRoles(workspace: string): Promise<{ roles: RoleAssignment; scores?: RoleScores; at: number } | null>;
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
  /** 产物操作：路径相对工作区，只允许工作区内 */
  openPath(workspace: string, path: string): Promise<void>;
  revealPath(workspace: string, path: string): Promise<void>;
  openUrl(url: string): Promise<void>;
}

declare global {
  interface Window {
    hub: HubApi;
  }
}
