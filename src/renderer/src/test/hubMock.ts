import { vi } from 'vitest';
import { DEFAULT_ROLES, type HubApi } from './hubTypes';
import type { DesignApi, DesignProgress, DesignProject } from '@shared/design/types';

/** 测试用的 window.hub：只实现组件加载时会调用的方法，其余按需在用例里覆盖 */
export function installHubMock(overrides: Partial<HubApi> = {}): HubApi {
  const noop = (): (() => void) => () => undefined;
  const hub = {
    platform: 'darwin',
    agentIcons: vi.fn(async () => ({})),
    modelSettings: vi.fn(async () => ({})),
    agentModels: vi.fn(async () => ({ claude: [], codex: [], antigravity: [] })),
    permissionMode: vi.fn(async () => 'auto'),
    roleSettings: vi.fn(async () => ({ mode: 'auto', manual: { ...DEFAULT_ROLES } })),
    setRoleSettings: vi.fn(async (r: unknown) => r),
    agentsAvailability: vi.fn(async () => null),
    onAvailabilityChanged: vi.fn(noop),
    onRunEvent: vi.fn(noop),
    onQuotaChanged: vi.fn(noop),
    agentQuota: vi.fn(async () => null),
    pathForFile: vi.fn(() => ''),
    openPath: vi.fn(async () => undefined),
    design: createDesignMock(),
    remoteHosts: vi.fn(async () => []),
    remoteStatus: vi.fn(async () => []),
    onRemoteStatus: vi.fn(noop),
    ...overrides,
  } as unknown as HubApi;
  (window as unknown as { hub: HubApi }).hub = hub;
  return hub;
}

/** 测试用的空设计项目 */
export function emptyDesignProject(over: Partial<DesignProject> = {}): DesignProject {
  return {
    schemaVersion: 1,
    id: 'p1',
    name: '测试项目',
    rev: 1,
    createdAt: 0,
    updatedAt: 0,
    cards: [],
    edges: [],
    assets: [],
    settings: { crossReview: false },
    ...over,
  };
}

export type DesignMock = { [K in keyof DesignApi]: ReturnType<typeof vi.fn> & DesignApi[K] } & {
  /** 模拟主进程推送生成进度 */
  emit(p: DesignProgress): void;
};

/**
 * window.hub.design 的 mock：save 按乐观锁递增 rev（baseRev 不符时返回 CONFLICT），
 * 其余方法返回成功的空结果；用例可按需覆盖。
 */
export function createDesignMock(project: DesignProject = emptyDesignProject(), overrides: Partial<DesignApi> = {}): DesignMock {
  let current = structuredClone(project);
  const listeners = new Set<(p: DesignProgress) => void>();
  const ok = <T,>(value: T) => ({ ok: true as const, value });
  const mock = {
    list: vi.fn(async () => ok([{ id: current.id, name: current.name, updatedAt: current.updatedAt, cardCount: current.cards.length }])),
    create: vi.fn(async (name: string) => ok((current = emptyDesignProject({ id: 'p-new', name })))),
    open: vi.fn(async () => ok(structuredClone(current))),
    save: vi.fn(async (_id: string, baseRev: number) => {
      if (baseRev !== current.rev) return { ok: false as const, error: { code: 'CONFLICT', message: '项目已更新', retryable: true } };
      current = { ...current, rev: current.rev + 1 };
      return ok({ rev: current.rev });
    }),
    remove: vi.fn(async () => ok(true as const)),
    estimate: vi.fn(async () => ok([])),
    generate: vi.fn(async () => ok({ taskId: 't1' })),
    cancel: vi.fn(async () => ok(true as const)),
    onProgress: vi.fn((cb: (p: DesignProgress) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    importAsset: vi.fn(async () => ok({ id: 'a1', file: 'assets/a1.png', mime: 'image/png' })),
    listAssets: vi.fn(async () => ok(structuredClone(current.assets))),
    assetUrl: vi.fn(async () => ok('data:image/png;base64,')),
    listImageApiConfigs: vi.fn(async () => ok([])),
    setImageApiConfig: vi.fn(async (input: { provider: 'openai' | 'google'; model: string; apiKey?: string | null }) =>
      ok({ provider: input.provider, model: input.model, hasApiKey: typeof input.apiKey === 'string' })),
    exportCard: vi.fn(async () => ok(null)),
    listWorkflowPresets: vi.fn(async () => ok([])),
    getWorkflowRun: vi.fn(async () => ok(null)),
    saveWorkflowPreset: vi.fn(),
    removeWorkflowPreset: vi.fn(),
    estimateWorkflow: vi.fn(),
    startWorkflow: vi.fn(),
    controlWorkflow: vi.fn(),
    ...overrides,
    emit: (p: DesignProgress) => listeners.forEach((l) => l(p)),
  };
  return mock as unknown as DesignMock;
}
