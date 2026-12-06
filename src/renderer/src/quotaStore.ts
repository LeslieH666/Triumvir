import { useMemo, useSyncExternalStore } from 'react';
import { applyStatus, getRemoteState, useRemote } from './remoteStore';
import { LOCAL_HOST } from './workspaceUri';
import type { QuotaMap } from '@shared/types';

/** 三家 Agent 的剩余额度：全局共享，首次使用时从主进程加载，之后跟随主进程推送更新 */
interface State {
  quota: QuotaMap | null;
  /** 手动刷新进行中 */
  refreshing: boolean;
}

let state: State = { quota: null, refreshing: false };
const listeners = new Set<() => void>();
let loaded = false;

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function load(): void {
  if (loaded) return;
  loaded = true;
  // 主进程每次刷新后都会推送，订阅一次即可，不随组件卸载取消
  window.hub.onQuotaChanged((quota) => set({ quota }));
  void window.hub
    .agentQuota()
    .then((quota) => set({ quota }))
    .catch(() => undefined);
}

function subscribe(l: () => void): () => void {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

/** 当前运行位置的额度：远程设备取 RemoteStatus.quota（远程可能是另一个账号） */
export function useQuotaStore(): State {
  const local = useSyncExternalStore(subscribe, () => state);
  const { location, statuses } = useRemote();
  const remote = location === LOCAL_HOST ? undefined : (statuses[location]?.quota ?? null);
  return useMemo(() => (remote === undefined ? local : { quota: remote, refreshing: false }), [local, remote]);
}

/** 强制重新查询三家额度（跳过主进程的缓存） */
export async function refreshQuota(): Promise<void> {
  const { location } = getRemoteState();
  if (location !== LOCAL_HOST) {
    const list = await window.hub.remoteStatus(location).catch(() => []);
    list.forEach(applyStatus);
    return;
  }
  if (state.refreshing) return;
  set({ refreshing: true });
  try {
    set({ quota: await window.hub.agentQuota(true) });
  } catch {
    // 查询失败时保留旧数据，具体原因由各家的 error 字段说明
  } finally {
    set({ refreshing: false });
  }
}
