import { useSyncExternalStore } from 'react';
import type { AgentId, AgentModels, ModelSettings } from '@shared/types';

/** 头像、可选模型、模型选择：全局共享，首次使用时从主进程加载 */
interface State {
  icons: Partial<Record<AgentId, string>>;
  models: AgentModels | null;
  settings: ModelSettings;
}

let state: State = { icons: {}, models: null, settings: {} };
const listeners = new Set<() => void>();
let loaded = false;

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function load(): void {
  if (loaded) return;
  loaded = true;
  void window.hub.agentIcons().then((icons) => set({ icons }));
  void window.hub.modelSettings().then((settings) => set({ settings }));
  void window.hub.agentModels().then((models) => set({ models }));
}

function subscribe(l: () => void): () => void {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useAgentStore(): State {
  return useSyncExternalStore(subscribe, () => state);
}

export async function setAgentModel(agent: AgentId, model: string): Promise<void> {
  set({ settings: await window.hub.setModel(agent, model) });
}

export async function refreshModels(): Promise<void> {
  set({ models: await window.hub.agentModels(true) });
}

/** 当前选择的模型的显示名（未选择时显示“默认”） */
export function modelLabel(s: State, agent: AgentId): string {
  const v = s.settings[agent] ?? '';
  return s.models?.[agent].find((m) => m.value === v)?.label ?? (v || '默认');
}
