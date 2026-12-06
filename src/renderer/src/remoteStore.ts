import { useSyncExternalStore } from 'react';
import type { RemoteConnState, RemoteHost, RemoteStatus } from '@shared/types';
import type { Tone } from './ui';
import { LOCAL_HOST } from './workspaceUri';

/**
 * 远程设备（§9）：设备列表、各设备连接状态、当前运行位置。全局共享，首次使用时加载，
 * 之后跟随 onRemoteStatus 推送。可用性与额度存储读取 location，远程时改用该设备的数据。
 */
interface State {
  hosts: RemoteHost[];
  statuses: Record<string, RemoteStatus>;
  /** 当前运行位置：'local' 或设备 id（查看中的对话所在设备，或新对话选择的设备） */
  location: string;
}

let state: State = { hosts: [], statuses: {}, location: LOCAL_HOST };
const listeners = new Set<() => void>();
let loaded = false;

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

const api = (): Partial<Window['hub']> => (typeof window !== 'undefined' ? window.hub ?? {} : {});

export function applyStatus(s: RemoteStatus): void {
  set({ statuses: { ...state.statuses, [s.hostId]: s } });
}

function load(): void {
  if (loaded) return;
  loaded = true;
  const hub = api();
  // 测试环境或旧版主进程没有远程接口时，保持“只有此计算机”
  if (typeof hub.remoteHosts !== 'function') return;
  hub.onRemoteStatus?.(applyStatus);
  void refreshHosts();
  void refreshStatuses();
}

function subscribe(l: () => void): () => void {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useRemote(): State {
  return useSyncExternalStore(subscribe, () => state);
}

export function getRemoteState(): State {
  return state;
}

export async function refreshHosts(): Promise<void> {
  try {
    const hosts = await api().remoteHosts?.();
    if (hosts) set({ hosts });
  } catch {
    // 保留旧列表
  }
}

/** 重新读取所有设备的连接状态（编辑地址、卸载后） */
export async function refreshStatuses(): Promise<void> {
  try {
    const list = await api().remoteStatus?.();
    if (list) set({ statuses: Object.fromEntries(list.map((s) => [s.hostId, s])) });
  } catch {
    // 保留旧状态
  }
}

/** 设备列表、运行位置菜单只显示未隐藏的设备 */
export const visibleHosts = (hosts: RemoteHost[]): RemoteHost[] => hosts.filter((h) => !h.hidden);

export function setLocation(location: string): void {
  if (state.location !== location) set({ location: location || LOCAL_HOST });
}

/** 测试用：重置为初始状态 */
export function resetRemoteStore(patch: Partial<State> = {}): void {
  loaded = false;
  state = { hosts: [], statuses: {}, location: LOCAL_HOST, ...patch };
  listeners.forEach((l) => l());
}

export function hostLabel(hosts: RemoteHost[], id: string | undefined): string {
  if (!id || id === LOCAL_HOST) return '此计算机';
  return hosts.find((h) => h.id === id)?.label ?? id;
}

export const CONN_LABELS: Record<RemoteConnState, string> = {
  disconnected: '未连接',
  connecting: '连接中',
  'needs-trust': '待核对指纹',
  deploying: '部署中',
  connected: '已连接',
  reconnecting: '重连中',
  error: '连接失败',
};

export const CONN_TONES: Record<RemoteConnState, Tone> = {
  disconnected: 'neutral',
  connecting: 'accent',
  'needs-trust': 'warn',
  deploying: 'accent',
  connected: 'ok',
  reconnecting: 'warn',
  error: 'danger',
};

export const connState = (s: RemoteStatus | undefined): RemoteConnState => s?.state ?? 'disconnected';
export const isConnected = (s: RemoteStatus | undefined): boolean => s?.state === 'connected';
