import { useMemo, useSyncExternalStore } from 'react';
import { applyStatus, getRemoteState, useRemote } from './remoteStore';
import { LOCAL_HOST } from './workspaceUri';
import { AGENT_LABELS, AVAILABILITY_LABELS, type AgentAvailability, type AgentId, type AvailabilityMap } from '@shared/types';

/** 三家 Agent 的可用性：全局共享，首次使用时从主进程加载，之后跟随 availability:changed 推送 */
interface State {
  map: AvailabilityMap | null;
  /** 正在启动的 Agent */
  launching: AgentId | null;
}

let state: State = { map: null, launching: null };
const listeners = new Set<() => void>();
let loaded = false;

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function load(): void {
  if (loaded) return;
  loaded = true;
  window.hub.onAvailabilityChanged((map) => set({ map }));
  void window.hub
    .agentsAvailability()
    .then((map) => set({ map }))
    .catch(() => undefined);
}

function subscribe(l: () => void): () => void {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * 当前运行位置的可用性：本机为本机检测结果；远程设备取 RemoteStatus.availability
 * （未连接时为 null，即“未知”）。
 */
export function useAvailability(): State {
  const local = useSyncExternalStore(subscribe, () => state);
  const { location, statuses } = useRemote();
  const remoteMap = location === LOCAL_HOST ? undefined : (statuses[location]?.availability ?? null);
  return useMemo(() => (remoteMap === undefined ? local : { map: remoteMap, launching: null }), [local, remoteMap]);
}

/** 只看本机（不随运行位置变化） */
export function useLocalAvailability(): State {
  return useSyncExternalStore(subscribe, () => state);
}

export async function refreshAvailability(): Promise<void> {
  const { location } = getRemoteState();
  if (location !== LOCAL_HOST) {
    // 远程：重新读取该设备的状态（可用性随状态推送）
    try {
      (await window.hub.remoteStatus(location)).forEach(applyStatus);
    } catch {
      // 保留旧数据
    }
    return;
  }
  try {
    set({ map: await window.hub.agentsAvailability(true) });
  } catch {
    // 保留旧数据
  }
}

/** 启动未运行的 Agent（目前仅 Antigravity）；失败时抛出，由调用方提示 */
export async function launchAgent(agent: AgentId): Promise<void> {
  set({ launching: agent });
  try {
    set({ map: await window.hub.agentLaunch(agent) });
  } finally {
    set({ launching: null });
  }
}

/**
 * 按可用性推断下一轮的统筹：Claude 优先，Claude 不可用时由 Codex 接任；
 * 都不可用时为 null（无法开始对话）。可用性未知时按 Claude。
 */
export function expectedLead(map: AvailabilityMap | null): AgentId | null {
  if (!map) return 'claude';
  if (isReady(map.claude)) return 'claude';
  if (isReady(map.codex)) return 'codex';
  return null;
}

export const isReady = (a?: AgentAvailability): boolean => !a || a.state === 'ready';

/** 给用户看的不可用原因，如“Gemini 未运行” */
export function availabilityReason(a: AgentAvailability): string {
  const fallback = `${AGENT_LABELS[a.agent]} ${AVAILABILITY_LABELS[a.state]}`;
  // 检测详情由 Agent 卡片展示，这里只显示简短状态。
  if (a.state === 'not-installed') return fallback;
  return a.detail || fallback;
}

/** 简短状态文字（就绪时为空）：如“未运行”“额度已用完 · 14:30 重置” */
export function availabilityShort(a?: AgentAvailability): string {
  if (!a || a.state === 'ready') return '';
  const base = AVAILABILITY_LABELS[a.state];
  if (a.state === 'quota-exhausted' && a.resetsAt)
    return `${base} · ${new Date(a.resetsAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 重置`;
  return base;
}
