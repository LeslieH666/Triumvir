import { useSyncExternalStore } from 'react';
import {
  DEFAULT_ROLES,
  type AgentId,
  type AgentModels,
  type ModelChoice,
  type ModelOption,
  type ModelSettings,
  type PermissionMode,
  type RoleSettings,
} from '@shared/types';

/** 头像、可选模型、模型选择：全局共享，首次使用时从主进程加载 */
interface State {
  icons: Partial<Record<AgentId, string>>;
  models: AgentModels | null;
  settings: ModelSettings;
  permission: PermissionMode;
  roles: RoleSettings;
}

let state: State = {
  icons: {},
  models: null,
  settings: {},
  permission: 'auto',
  roles: { mode: 'auto', manual: { ...DEFAULT_ROLES } },
};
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
  void window.hub.permissionMode().then((permission) => set({ permission }));
  void window.hub.roleSettings().then((roles) => set({ roles }));
  // 旧版本「本轮临时换人」留下的记录已不再使用
  localStorage.removeItem('tempRoles');
}

export async function setPermissionMode(mode: PermissionMode): Promise<void> {
  set({ permission: mode });
  set({ permission: await window.hub.setPermissionMode(mode) });
}

export async function setRoleSettings(r: RoleSettings): Promise<void> {
  set({ roles: r });
  set({ roles: await window.hub.setRoleSettings(r) });
}

function subscribe(l: () => void): () => void {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useAgentStore(): State {
  return useSyncExternalStore(subscribe, () => state);
}

export async function setAgentModel(agent: AgentId, choice: ModelChoice): Promise<void> {
  set({ settings: await window.hub.setModel(agent, choice) });
}

export async function refreshModels(): Promise<void> {
  set({ models: await window.hub.agentModels(true) });
}

/** 当前选择的模型选项（未选择时为“默认”项） */
export function currentModel(s: State, agent: AgentId): ModelOption | undefined {
  const v = s.settings[agent]?.model ?? '';
  return s.models?.[agent].find((m) => m.value === v);
}

/** 当前生效的思考强度（未选择时用模型默认值） */
export function currentEffort(s: State, agent: AgentId): string | undefined {
  const opt = currentModel(s, agent);
  if (!opt?.efforts?.length) return undefined;
  const v = s.settings[agent]?.effort;
  return opt.efforts.some((e) => e.value === v) ? v : opt.defaultEffort;
}

/** 输入框中显示的简短名称，如“Opus 5.5 · 高” */
export function modelLabel(s: State, agent: AgentId): string {
  const opt = currentModel(s, agent);
  const name = opt?.label ?? (s.settings[agent]?.model || '默认');
  const eff = currentEffort(s, agent);
  const effLabel = eff ? opt?.efforts?.find((e) => e.value === eff)?.label : undefined;
  return effLabel && s.settings[agent]?.effort ? `${name} · ${effLabel}` : name;
}
