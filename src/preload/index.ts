import { contextBridge, ipcRenderer } from 'electron';
import type { ContextEntry, RunEvent } from '@shared/types';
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
  pickDirectory: () => ipcRenderer.invoke('app:pickDirectory'),
  appInfo: () => ipcRenderer.invoke('app:info'),
};

contextBridge.exposeInMainWorld('hub', api);
