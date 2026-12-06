import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  AGENT_LABELS,
  type AgentAvailability,
  type AgentHealth,
  type AgentId,
  type AgentQuota,
  type AvailabilityMap,
  type QuotaMap,
} from '@shared/types';
import type { QuotaService } from '../quota';
import { clearDiscoveryCache, discover, findAntigravityApp } from './antigravity';
import { adapters } from './registry';

const HEALTH_CACHE_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 60_000;
const LAUNCH_POLL_MS = 1_500;
const SINGLE_PROBE_MAX_MS = 5_000;

/** 由单个 Agent 的 health 与 quota 推导出五级可用性状态 */
export function deriveAvailability(health: AgentHealth, quota?: AgentQuota): AgentAvailability {
  const agent = health.id;
  const label = AGENT_LABELS[agent];

  if (!health.installed) {
    return {
      agent,
      state: 'not-installed',
      detail: health.detail ?? `${label} 未安装`,
    };
  }

  if (!health.loggedIn) {
    if (agent === 'antigravity') {
      return {
        agent,
        state: 'not-running',
        detail: health.detail ?? 'Antigravity 未运行',
        canLaunch: true,
      };
    }
    return {
      agent,
      state: 'not-logged-in',
      detail: health.detail ?? `${label} 未登录`,
    };
  }

  if (quota?.ok) {
    const fiveExhausted = (quota.fiveHour?.usedPercent ?? 0) >= 100;
    const weeklyExhausted = (quota.weekly?.usedPercent ?? 0) >= 100;
    if (fiveExhausted || weeklyExhausted) {
      const resetsCandidates = [
        fiveExhausted ? quota.fiveHour?.resetsAt : undefined,
        weeklyExhausted ? quota.weekly?.resetsAt : undefined,
      ].filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
      const resetsAt = resetsCandidates.length ? Math.max(...resetsCandidates) : undefined;
      const which = fiveExhausted && weeklyExhausted ? '5 小时和每周' : fiveExhausted ? '5 小时' : '每周';
      const resetNote = resetsAt ? `，预计 ${new Date(resetsAt).toLocaleString('zh-CN')} 重置` : '';
      return {
        agent,
        state: 'quota-exhausted',
        detail: `${label} ${which}额度已用完${resetNote}`,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
    }
  }

  return {
    agent,
    state: 'ready',
    detail: health.detail,
  };
}

/**
 * Agent 可用性服务：结合 adapters.health() 与 QuotaService 推导五级状态。
 * health 与 quota 各自维护独立 TTL：quota 推送更新不会延长陈旧 health 的缓存期限。
 */
export class AvailabilityService extends EventEmitter<{ change: [AvailabilityMap] }> {
  private healthCache?: { value: Record<AgentId, AgentHealth>; at: number };
  private quotaCache?: QuotaMap;
  private lastMap?: AvailabilityMap;
  private pending?: Promise<AvailabilityMap>;

  constructor(private readonly quota: QuotaService) {
    super();
    this.quota.on('change', (q) => {
      this.quotaCache = q;
      if (!this.healthCache) return;
      // 仅用最新额度重算可用性，不延长 healthCache.at，避免连续额度变动导致旧 health 永不过期
      const next = this.buildMap(this.healthCache.value, q);
      this.commit(next);
    });
  }

  /** 使 health 缓存失效（例如认证/连接失败时主动重测） */
  invalidate(): void {
    this.healthCache = undefined;
  }

  async get(refresh = false): Promise<AvailabilityMap> {
    const healthFresh = !refresh && this.healthCache && Date.now() - this.healthCache.at < HEALTH_CACHE_MS;
    if (healthFresh && this.lastMap) {
      return this.lastMap;
    }
    if (this.pending) return this.pending;
    this.pending = this.probe(refresh).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  /** 启动未运行的 Agent 应用（目前支持 Antigravity），轮询 discover 直到就绪（60s 总超时） */
  async launch(agent: AgentId): Promise<AvailabilityMap> {
    if (agent !== 'antigravity') {
      throw new Error(`暂不支持自动启动 ${AGENT_LABELS[agent]}`);
    }
    const appPath = findAntigravityApp();
    if (!appPath) {
      throw new Error('未检测到已安装的 Antigravity，请先安装后重试');
    }

    let spawnError: Error | undefined;
    const checkSpawnError = (): void => {
      if (spawnError) throw new Error(`启动 Antigravity 失败：${spawnError.message}`);
    };
    const attachError = (child: ReturnType<typeof spawn>): void => {
      child.once('error', (err) => {
        spawnError = err instanceof Error ? err : new Error(String(err));
      });
      child.unref();
    };

    if (process.platform === 'darwin') {
      attachError(spawn('open', ['-a', appPath], { detached: true, stdio: 'ignore' }));
    } else if (process.platform === 'win32') {
      attachError(spawn(appPath, [], { detached: true, stdio: 'ignore', windowsHide: true }));
    } else {
      throw new Error(`当前系统不支持自动启动 Antigravity：${process.platform}`);
    }

    // 轮询 discover 直到语言服务就绪（严格受 60 秒总截止时间约束）
    const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      checkSpawnError();
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      clearDiscoveryCache();
      const probeTimeout = Math.max(500, Math.min(SINGLE_PROBE_MAX_MS, remaining));
      const ep = await discover(AbortSignal.timeout(probeTimeout)).catch(() => ({ error: 'offline' }));
      if (!('error' in ep)) {
        return this.get(true);
      }
      checkSpawnError();
      const sleepMs = Math.min(LAUNCH_POLL_MS, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await sleep(sleepMs);
    }
    throw new Error('启动 Antigravity 超时（60 秒），请手动打开 Antigravity 后重试');
  }

  private async probe(refresh: boolean): Promise<AvailabilityMap> {
    if (refresh) clearDiscoveryCache();
    const [claudeH, codexH, agH, quotaMap] = await Promise.all([
      adapters.claude.health(),
      adapters.codex.health(),
      adapters.antigravity.health(),
      this.quota.get(false).catch(() => this.quotaCache),
    ]);
    const healths: Record<AgentId, AgentHealth> = {
      claude: claudeH,
      codex: codexH,
      antigravity: agH,
    };
    this.healthCache = { value: healths, at: Date.now() };
    if (quotaMap) this.quotaCache = quotaMap;
    const next = this.buildMap(healths, this.quotaCache);
    this.commit(next);
    return next;
  }

  private buildMap(healths: Record<AgentId, AgentHealth>, quotas?: QuotaMap): AvailabilityMap {
    return {
      claude: deriveAvailability(healths.claude, quotas?.claude),
      codex: deriveAvailability(healths.codex, quotas?.codex),
      antigravity: deriveAvailability(healths.antigravity, quotas?.antigravity),
    };
  }

  private commit(next: AvailabilityMap): void {
    const prev = this.lastMap;
    this.lastMap = next;
    if (!prev || !isDeepStrictEqual(prev, next)) {
      this.emit('change', next);
    }
  }
}
