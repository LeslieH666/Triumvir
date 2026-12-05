import { contextBridge, ipcRenderer } from 'electron';
import type { ContextEntry, RunEvent, RunSummary } from '@shared/types';
import type { HubApi } from './api';

const on =
  <T>(channel: string) =>
  (cb: (payload: T) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };

const api: HubApi = {
  agentsHealth: () => ipcRenderer.invoke('agents:health'),
  contextList: () => ipcRenderer.invoke('context:list'),
  contextSet: (key, value) => ipcRenderer.invoke('context:set', key, value),
  contextDelete: (key) => ipcRenderer.invoke('context:delete', key),
  onContextChanged: on<ContextEntry[]>('context:changed'),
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
  pickDirectory: () => ipcRenderer.invoke('app:pickDirectory'),
  appInfo: () => ipcRenderer.invoke('app:info'),
};

contextBridge.exposeInMainWorld('hub', api);
