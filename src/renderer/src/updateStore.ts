import { useSyncExternalStore } from 'react';
import type { UpdateSettings, UpdateStatus } from '@shared/types';

/**
 * 应用内更新：全局共享的状态与设置。首次使用时从主进程加载，之后跟随 update:status 推送。
 * 主进程（或旧版 preload）没有提供 update* 接口时保持 null，界面按“不支持”处理。
 */
export type UpdateAction = 'check' | 'download' | 'install' | 'settings';

interface State {
  status: UpdateStatus | null;
  settings: UpdateSettings | null;
  /** 进行中的操作（按钮置灰） */
  busy: UpdateAction | null;
  /** 最近一次操作失败的原因（与 status.error 分开：调用本身失败，如 IPC 未注册） */
  error: string | null;
}

let state: State = { status: null, settings: null, busy: null, error: null };
const listeners = new Set<() => void>();
let loaded = false;

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

const hub = (): Partial<Window['hub']> => (typeof window === 'undefined' ? {} : (window.hub ?? {}));
const supported = (): boolean => typeof hub().updateStatus === 'function';

/** IPC 错误去掉 Electron 前缀 */
export function updateErrText(e: unknown): string {
  return String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function load(): void {
  if (loaded) return;
  loaded = true;
  if (!supported()) return;
  const h = hub();
  h.onUpdateStatus?.((status) => set({ status }));
  void h
    .updateStatus?.()
    .then((status) => set({ status }))
    .catch(() => undefined);
  void h
    .updateSettings?.()
    .then((settings) => set({ settings }))
    .catch(() => undefined);
}

function subscribe(l: () => void): () => void {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useUpdate(): State {
  return useSyncExternalStore(subscribe, () => state);
}

export function getUpdateState(): State {
  return state;
}

async function run<T>(action: UpdateAction, fn: () => Promise<T> | undefined): Promise<T | undefined> {
  if (state.busy === action) return undefined;
  set({ busy: action, error: null });
  try {
    const r = await fn();
    return r;
  } catch (e) {
    set({ error: updateErrText(e) });
    return undefined;
  } finally {
    set({ busy: null });
  }
}

export async function checkUpdate(): Promise<void> {
  const s = await run('check', () => hub().updateCheck?.());
  if (s) set({ status: s });
}

export async function downloadUpdate(): Promise<void> {
  const s = await run('download', () => hub().updateDownload?.());
  if (s) set({ status: s });
}

/** 退出并安装；有运行中任务时主进程会弹确认，用户取消则什么也不发生 */
export async function installUpdate(): Promise<void> {
  await run('install', () => hub().updateInstall?.());
}

/** 保存设置；返回主进程实际保存的设置（失败时为 undefined，error 中有原因） */
export async function saveUpdateSettings(next: UpdateSettings): Promise<UpdateSettings | undefined> {
  const s = await run('settings', () => hub().setUpdateSettings?.(next));
  if (s) set({ settings: s });
  return s;
}

/** 测试用：重置模块状态 */
export function resetUpdateStore(patch: Partial<State> = {}): void {
  loaded = false;
  state = { status: null, settings: null, busy: null, error: null, ...patch };
  listeners.forEach((l) => l());
}

// ---------- 纯函数：给界面用 ----------

export function formatBytes(n?: number): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** 官方默认更新源（UpdateSettings.source 为空时生效） */
export const DEFAULT_GITHUB_REPO = 'LeslieH666/Triumvir';
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_URL_RE = /^https:\/\/github\.com\//i;
export const SOURCE_ERROR = '更新来源必须是 github:owner/repo、http(s):// 地址或本机绝对路径';

/**
 * 解析 GitHub 来源，返回 owner/repo；空字符串视为官方默认源；不是 GitHub 形式（或格式不对）时返回 null。
 * 接受 `github:owner/repo` 与 `https://github.com/owner/repo`（可带末尾 / 或 .git）。
 */
export function githubRepoOf(src: string | undefined): string | null {
  const s = (src ?? '').trim();
  if (!s) return DEFAULT_GITHUB_REPO;
  let repo: string;
  if (/^github:/i.test(s)) repo = s.slice('github:'.length).trim();
  else if (GITHUB_URL_RE.test(s)) repo = s.replace(GITHUB_URL_RE, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  else return null;
  return REPO_RE.test(repo) ? repo : null;
}

export const githubReleasesUrl = (repo: string): string => `https://github.com/${repo}/releases`;

/** 更新来源校验：空 / github:owner/repo / https://github.com/owner/repo / 其他 http(s) 地址 / 本机绝对路径 */
export function validateSource(src: string): string | null {
  const s = src.trim();
  if (!s) return null;
  if (/^github:/i.test(s) || GITHUB_URL_RE.test(s)) return githubRepoOf(s) ? null : SOURCE_ERROR;
  if (/^https?:\/\/[^\s/]+/i.test(s)) return null;
  if (s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\')) return null;
  return SOURCE_ERROR;
}

export const CHANNEL_LABELS = { stable: '正式版', beta: '测试版' } as const;

export const isBetaVersion = (v?: string): boolean => !!v && /-beta/i.test(v);
