import { contextBridge, ipcRenderer } from 'electron';
import type { ContextEntry, QuotaMap, RunEvent, RunSummary } from '@shared/types';
import type { HubApi } from './api';

const on =
  <T>(channel: string) =>
  (cb: (payload: T) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };

const api: HubApi = {
  platform: process.platform,
  agentsHealth: () => ipcRenderer.invoke('agents:health'),
  agentIcons: () => ipcRenderer.invoke('agents:icons'),
  agentModels: (refresh) => ipcRenderer.invoke('agents:models', refresh),
  agentQuota: (refresh) => ipcRenderer.invoke('quota:get', refresh),
  onQuotaChanged: on<QuotaMap>('quota:changed'),
  modelSettings: () => ipcRenderer.invoke('settings:models'),
  setModel: (agent, choice) => ipcRenderer.invoke('settings:setModel', agent, choice),
  themeMode: () => ipcRenderer.invoke('settings:theme'),
  setThemeMode: (mode) => ipcRenderer.invoke('settings:setTheme', mode),
  permissionMode: () => ipcRenderer.invoke('settings:permission'),
  setPermissionMode: (mode) => ipcRenderer.invoke('settings:setPermission', mode),
  roleSettings: () => ipcRenderer.invoke('settings:roles'),
  setRoleSettings: (r) => ipcRenderer.invoke('settings:setRoles', r),
  projectRoles: (ws) => ipcRenderer.invoke('settings:projectRoles', ws),
  contextList: (scope) => ipcRenderer.invoke('context:list', scope),
  contextSet: (key, value) => ipcRenderer.invoke('context:set', key, value),
  contextDelete: (key) => ipcRenderer.invoke('context:delete', key),
  onContextChanged: on<{ scope: string; list: ContextEntry[] }>('context:changed'),
  workflowList: () => ipcRenderer.invoke('workflow:list'),
  workflowSave: (wf) => ipcRenderer.invoke('workflow:save', wf),
  workflowRun: (wf) => ipcRenderer.invoke('workflow:run', wf),
  workflowCancel: (runId) => ipcRenderer.invoke('workflow:cancel', runId),
  workflowApprove: (runId, nodeId, ok) => ipcRenderer.invoke('workflow:approve', runId, nodeId, ok),
  onRunEvent: on<RunEvent>('run:event'),
  runsList: () => ipcRenderer.invoke('runs:list'),
  runsGet: (runId) => ipcRenderer.invoke('runs:get', runId),
  runsRename: (runId, title) => ipcRenderer.invoke('runs:rename', runId, title),
  runsDelete: (runId) => ipcRenderer.invoke('runs:delete', runId),
  runsFollowUp: (runId, nodeId, text) => ipcRenderer.invoke('runs:followUp', runId, nodeId, text),
  onRunsChanged: on<RunSummary[]>('runs:changed'),
  chatStart: (workspace, text) => ipcRenderer.invoke('chat:start', workspace, text),
  chatSend: (runId, text) => ipcRenderer.invoke('chat:send', runId, text),
  respondPermission: (requestId, allow) => ipcRenderer.invoke('run:permission', requestId, allow),
  pickDirectory: () => ipcRenderer.invoke('app:pickDirectory'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  openPath: (ws, p) => ipcRenderer.invoke('app:openPath', ws, p),
  revealPath: (ws, p) => ipcRenderer.invoke('app:revealPath', ws, p),
  openUrl: (url) => ipcRenderer.invoke('app:openUrl', url),
};

contextBridge.exposeInMainWorld('hub', api);
