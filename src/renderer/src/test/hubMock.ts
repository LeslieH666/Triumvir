import { vi } from 'vitest';
import { DEFAULT_ROLES, type HubApi } from './hubTypes';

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
    remoteHosts: vi.fn(async () => []),
    remoteStatus: vi.fn(async () => []),
    onRemoteStatus: vi.fn(noop),
    ...overrides,
  } as unknown as HubApi;
  (window as unknown as { hub: HubApi }).hub = hub;
  return hub;
}
