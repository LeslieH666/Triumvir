import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { AvailabilityMap, ContextEntry, LifecycleSettings, RunLifecycle } from '@shared/types';
import { adapters } from '../agents/registry';
import type { CheckpointStore } from '../checkpoints';
import type { ContextHub } from '../context/store';
import type { SettingsStore } from '../settings';
import { writeJsonAtomic } from '../util/fsAtomic';
import { readProjectId, readProjectIdWs } from '../util/project';
import { removeRunAttachments } from '../workflow/attachments';
import type { Workspace } from '../workspace/types';
import { hostOfWorkspace, isRemoteWorkspaceUri } from '../workspace/uri';
import type { RunStore } from './store';
import type { TrashStore } from './trash';

const DAY_MS = 24 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 30 * 1000;
const COMPRESS_TIMEOUT_MS = 60 * 1000;

export interface SweepReport {
  idled: string[];
  archived: string[];
  missing: string[];
  compressed: string[];
  purgedTrash: number;
}

export type ContextCompressor = (entries: ContextEntry[], workspace: string) => Promise<string | null>;

export interface LifecycleDeps {
  runs: RunStore;
  contexts: ContextHub;
  settings: SettingsStore;
  trash: TrashStore;
  isBusy: (runId: string) => boolean;
  /** 可选：判断工作区是否持锁，用于防止压缩提交与并发写操作交错（评审 #7） */
  isWorkspaceBusy?: (workspace: string) => boolean;
  /** 可选：检查点存储，用于定期垃圾回收孤立 manifest 与 blob（评审 #15） */
  checkpoints?: CheckpointStore;
  /** 可选：自定义低成本上下文压缩函数（未提供时默认使用可用低成本模型） */
  compressContext?: ContextCompressor;
  availability?: () => Promise<AvailabilityMap>;
  readOnlyMcpUrl?: (scope: string) => string;
  /** 可选：解析本机/远程 Workspace，用于远程存在性检测与 relocate（review-w3 #13） */
  resolveWorkspace?: (uri: string) => Workspace;
  /** 可选：判断远程设备当前是否已连接（离线时不误判远程目录缺失） */
  isHostConnected?: (hostId: string) => boolean;
}

function fingerprintEntries(entries: ContextEntry[]): string {
  return JSON.stringify(entries.map((e) => [e.key, e.version, e.updatedAt]));
}

/** 原子压缩 events.jsonl -> events.jsonl.gz（写入后校验可解压再替换并删除明文，评审 #9） */
export function gzipEventsFile(plainFile: string, gzFile: string): boolean {
  if (!existsSync(plainFile)) return false;
  const data = readFileSync(plainFile);
  const compressed = gzipSync(data, { level: 6 });
  // 校验压缩产物完整性
  gunzipSync(compressed);
  const tmp = `${gzFile}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, compressed);
    renameSync(tmp, gzFile);
    rmSync(plainFile, { force: true });
    return true;
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 原子解压 events.jsonl.gz -> events.jsonl（若双文件并存且明文已有更新内容则保留明文，评审 #9） */
export function gunzipEventsFile(gzFile: string, plainFile: string): boolean {
  if (!existsSync(gzFile)) return false;
  const raw = gunzipSync(readFileSync(gzFile));
  if (existsSync(plainFile) && statSync(plainFile).size > 0) {
    // 崩溃遗留的双文件场景：明文非空时不盲目覆盖，先保留明文并移除旧 .gz
    rmSync(gzFile, { force: true });
    return true;
  }
  const tmp = `${plainFile}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, raw);
    renameSync(tmp, plainFile);
    rmSync(gzFile, { force: true });
    return true;
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 默认低成本上下文压缩：优先 Claude Haiku，其次 Codex low 思考强度；不可用或失败时返回 null 跳过 */
export async function compressContextWithLowCostModel(
  entries: ContextEntry[],
  workspace: string,
  availabilityFn?: () => Promise<AvailabilityMap>,
  mcpUrl = 'http://127.0.0.1:1/mcp/disabled',
): Promise<string | null> {
  if (!entries.length || !availabilityFn) return null;
  let avail: AvailabilityMap;
  try {
    avail = await availabilityFn();
  } catch {
    return null;
  }

  const prompt = [
    '请把以下共享上下文条目压缩合并为一份简明、结构化的中文摘要（保留核心架构决策、接口契约、重要约定与遗留待办，去掉冗余细节），直接输出摘要正文，不要额外寒暄：',
    '',
    ...entries.map((e) => `### ${e.key}（author: ${e.author}, v${e.version}）\n${e.value}`),
  ].join('\n');

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), COMPRESS_TIMEOUT_MS);
  try {
    // 远程工作区不能传给本机 existsSync 或本机 Agent cwd；上下文压缩只读文本条目，在本机安全目录执行只读摘要
    const cwd = isRemoteWorkspaceUri(workspace) ? process.cwd() : existsSync(workspace) ? workspace : process.cwd();
    if (avail.claude.state === 'ready') {
      let out = '';
      for await (const ev of adapters.claude.run(
        { prompt, cwd, model: 'haiku', readOnly: true },
        { mcpUrl, signal: ac.signal, permissionMode: 'ask', skipPreamble: true },
      )) {
        if (ev.kind === 'done') out = ev.output;
      }
      return out.trim() || null;
    }
    if (avail.codex.state === 'ready') {
      let out = '';
      for await (const ev of adapters.codex.run(
        { prompt, cwd, effort: 'low', readOnly: true },
        { mcpUrl, signal: ac.signal, permissionMode: 'ask', skipPreamble: true },
      )) {
        if (ev.kind === 'done') out = ev.output;
      }
      return out.trim() || null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 生命周期管理器（docs/edge-cases.md §6 & contract-w2 #6）：
 * - active (< idleDays) -> idle (>= idleDays, 压缩对话层上下文并存档原文) -> archived (>= archiveDays, 压缩上下文+gzip events.jsonl)
 * - 异步压缩提交前复核 run 存在、生命周期、updatedAt、上下文指纹与工作区锁，防止覆盖新上下文（评审 #7）
 * - 工作区目录不存在 -> missing（支持按 .triumvir/project.json 重新定位）
 * - 启动延迟 30s 后每天最多自动执行一次，同时清理 7 天到期回收站与孤立检查点
 */
export class LifecycleManager {
  private startupTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: LifecycleDeps) {}

  /** 启动后延迟 30s 空闲触发，距上次执行超过 24 小时才运行 */
  scheduleStartupSweep(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = setTimeout(() => {
      const now = Date.now();
      const last = this.deps.settings.lastLifecycleRunAt() ?? 0;
      if (now - last < DAY_MS) return;
      void this.sweep(now)
        .then(() => {
          this.deps.settings.setLastLifecycleRunAt(now);
        })
        .catch(() => undefined);
    }, STARTUP_DELAY_MS);
    this.startupTimer.unref?.();
  }

  stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
  }

  /** 执行检查点垃圾回收，保留活跃/归档/未到期回收站引用的全部 manifest */
  runCheckpointGc(): void {
    if (!this.deps.checkpoints) return;
    const refs = new Set<string>([
      ...this.deps.runs.referencedManifestIds(),
      ...this.deps.trash.referencedManifestIds(),
    ]);
    try {
      this.deps.checkpoints.gc(refs);
    } catch {
      // GC 失败不影响主流程
    }
  }

  /** 检测工作区目录是否存在；远程设备离线或传输异常返回 unknown（绝不误判为 missing） */
  private async checkWorkspaceExists(workspace: string | undefined): Promise<'exists' | 'missing' | 'unknown'> {
    if (!workspace) return 'missing';
    if (!isRemoteWorkspaceUri(workspace)) {
      return existsSync(workspace) ? 'exists' : 'missing';
    }
    const hostId = hostOfWorkspace(workspace);
    if (!this.deps.isHostConnected?.(hostId) || !this.deps.resolveWorkspace) {
      return 'unknown';
    }
    try {
      const ok = await this.deps.resolveWorkspace(workspace).exists();
      return ok ? 'exists' : 'missing';
    } catch {
      return 'unknown';
    }
  }

  /** 执行一次完整生命周期扫描（测试可直接传入自定义 now） */
  async sweep(now = Date.now()): Promise<SweepReport> {
    const cfg: LifecycleSettings = this.deps.settings.lifecycle();
    const report: SweepReport = {
      idled: [],
      archived: [],
      missing: [],
      compressed: [],
      purgedTrash: this.deps.trash.purgeExpired(now),
    };

    const metas = this.deps.runs.allMetas();
    for (const meta of metas) {
      const id = meta.summary.id;
      if (this.deps.isBusy(id) || (meta.workspace && this.deps.isWorkspaceBusy?.(meta.workspace))) continue;

      const snapshotUpdatedAt = meta.summary.updatedAt;
      const snapshotLifecycle = meta.summary.lifecycle;

      const wsState = await this.checkWorkspaceExists(meta.workspace);
      if (wsState === 'missing') {
        if (this.deps.runs.setLifecycle(id, 'missing')) {
          report.missing.push(id);
        }
        continue;
      }

      const ageDays = (now - snapshotUpdatedAt) / DAY_MS;

      if (ageDays >= cfg.archiveDays) {
        // 首次扫描即达到归档期的对话同样先执行上下文压缩与原文存档（§6.3 / 评审 #17）
        let compressedNow = false;
        if (meta.summary.kind === 'chat' && !meta.compressedContext) {
          compressedNow = await this.tryCompressChatContext(id, meta.workspace, snapshotUpdatedAt, snapshotLifecycle);
          if (compressedNow) report.compressed.push(id);
        }

        // 异步压缩返回后复核：若期间已被删除、激活或正在运行则中止归档（评审 #7）
        const latest = this.deps.runs.getMeta(id);
        if (
          !latest ||
          this.deps.isBusy(id) ||
          this.deps.isWorkspaceBusy?.(latest.workspace) ||
          latest.summary.updatedAt !== snapshotUpdatedAt ||
          latest.summary.lifecycle !== snapshotLifecycle
        ) {
          continue;
        }

        const plain = this.deps.runs.eventsPath(id);
        const gz = this.deps.runs.eventsGzPath(id);
        try {
          if (existsSync(plain)) {
            gzipEventsFile(plain, gz);
            this.deps.runs.invalidateEventCache(id);
          }
        } catch {
          // 压缩失败不影响继续处理其他运行
        }
        if (cfg.purgeAttachmentsOnArchive && !isRemoteWorkspaceUri(latest.workspace)) {
          removeRunAttachments(latest.workspace, id);
        }
        if (this.deps.runs.setLifecycle(id, 'archived', compressedNow ? { compressedContext: true } : undefined)) {
          report.archived.push(id);
        }
        continue;
      }

      if (snapshotLifecycle === 'archived') {
        // 已手动或此前归档的保持归档状态，直到用户显式恢复
        continue;
      }

      if (ageDays >= cfg.idleDays) {
        let compressedNow = false;
        if (meta.summary.kind === 'chat' && !meta.compressedContext) {
          compressedNow = await this.tryCompressChatContext(id, meta.workspace, snapshotUpdatedAt, snapshotLifecycle);
          if (compressedNow) report.compressed.push(id);
        }

        // 提交前复核，防止慢压缩期间新消息/恢复/删除被旧状态覆盖（评审 #7）
        const latest = this.deps.runs.getMeta(id);
        if (
          !latest ||
          this.deps.isBusy(id) ||
          this.deps.isWorkspaceBusy?.(latest.workspace) ||
          latest.summary.updatedAt !== snapshotUpdatedAt ||
          latest.summary.lifecycle !== snapshotLifecycle
        ) {
          continue;
        }

        if (this.deps.runs.setLifecycle(id, 'idle', compressedNow ? { compressedContext: true } : undefined)) {
          report.idled.push(id);
        }
        continue;
      }

      // 仅当确认工作区存在且在活跃期内，才从 missing/idle 恢复为 active（离线远程不误改）
      if (wsState === 'exists' && snapshotLifecycle !== 'active') {
        this.deps.runs.setLifecycle(id, 'active');
      }
    }

    this.runCheckpointGc();
    return report;
  }

  private async tryCompressChatContext(
    runId: string,
    workspace: string,
    expectedUpdatedAt: number,
    expectedLifecycle: RunLifecycle | undefined,
  ): Promise<boolean> {
    const store = this.deps.contexts.scope(runId);
    const entries = store.list();
    if (!entries.length) return false;
    if (entries.length === 1 && entries[0].key === 'summary') return false;
    const beforeFingerprint = fingerprintEntries(entries);

    const compressor: ContextCompressor =
      this.deps.compressContext ??
      ((list, ws) =>
        compressContextWithLowCostModel(
          list,
          ws,
          this.deps.availability,
          this.deps.readOnlyMcpUrl?.(`${runId}-ro-compress`),
        ));

    let summaryText: string | null = null;
    try {
      summaryText = await compressor(entries, workspace);
    } catch {
      return false;
    }
    if (!summaryText?.trim()) return false;

    // 异步模型返回后严格复核 run 存在、忙态、工作区锁、时间戳、生命周期与上下文指纹（评审 #7）
    const latest = this.deps.runs.getMeta(runId);
    if (!latest) return false;
    if (this.deps.isBusy(runId) || this.deps.isWorkspaceBusy?.(latest.workspace)) return false;
    if (latest.summary.updatedAt !== expectedUpdatedAt || latest.summary.lifecycle !== expectedLifecycle) return false;
    const currentEntries = this.deps.contexts.scope(runId).list();
    if (fingerprintEntries(currentEntries) !== beforeFingerprint) return false;

    // 原文存档到 userData/context/archive/<runId>.json，绝不丢弃原文
    const archiveDir = join(this.deps.contexts.contextDir(), 'archive');
    mkdirSync(archiveDir, { recursive: true });
    writeJsonAtomic(join(archiveDir, `${runId}.json`), entries);

    // 对话层上下文替换为单条 summary
    store.replaceAll([
      {
        key: 'summary',
        value: summaryText.trim(),
        author: 'system',
        updatedAt: Date.now(),
        version: 1,
      },
    ]);
    return true;
  }

  /** 将已归档对话恢复为活跃：透明解压 events.jsonl.gz 回 events.jsonl，并保留原闲置天数供首轮核对提示（评审 #7/#13） */
  async unarchive(runId: string): Promise<void> {
    const meta = this.deps.runs.getMeta(runId);
    if (!meta) throw new Error('找不到此对话，请刷新历史记录后重试');
    if (this.deps.isBusy(runId)) throw new Error('此对话正在运行，请稍后重试');

    const prevAgeDays = Math.floor((Date.now() - meta.summary.updatedAt) / DAY_MS);
    const idleDays = this.deps.settings.lifecycle().idleDays;
    const staleNoticePendingDays = prevAgeDays >= idleDays ? prevAgeDays : undefined;

    const gz = this.deps.runs.eventsGzPath(runId);
    const plain = this.deps.runs.eventsPath(runId);
    if (existsSync(gz)) {
      gunzipEventsFile(gz, plain);
      this.deps.runs.invalidateEventCache(runId);
    }

    const wsState = await this.checkWorkspaceExists(meta.workspace);
    const nextLifecycle: RunLifecycle = wsState === 'missing' ? 'missing' : 'active';
    this.deps.runs.setLifecycle(runId, nextLifecycle, {
      touchUpdatedAt: true,
      ...(staleNoticePendingDays !== undefined ? { staleNoticePendingDays } : {}),
    });
  }

  /** 工作区被移动后重新定位：校验 .triumvir/project.json 的 id，更新该项目全部运行记录与设置（支持本机与远程 Workspace，review-w3 #13） */
  async relocate(oldWorkspace: string, newWorkspace: string): Promise<number> {
    if (!newWorkspace) {
      throw new Error(`找不到所选的项目文件夹「${newWorkspace}」，请选择项目现在所在的文件夹`);
    }
    let newProjectId: string | undefined;
    if (isRemoteWorkspaceUri(newWorkspace)) {
      const hostId = hostOfWorkspace(newWorkspace);
      if (!this.deps.isHostConnected?.(hostId) || !this.deps.resolveWorkspace) {
        throw new Error(`远程设备「${hostId}」尚未连接，请连接后再重新定位工作区`);
      }
      const ws = this.deps.resolveWorkspace(newWorkspace);
      if (!(await ws.exists())) {
        throw new Error(`找不到远程项目文件夹「${newWorkspace}」，请选择项目现在所在的文件夹`);
      }
      newProjectId = await readProjectIdWs(ws);
    } else {
      if (!existsSync(newWorkspace)) {
        throw new Error(`找不到所选的项目文件夹「${newWorkspace}」，请选择项目现在所在的文件夹`);
      }
      newProjectId = readProjectId(newWorkspace);
    }
    const count = this.deps.runs.relocateRuns(oldWorkspace, newWorkspace, newProjectId);
    this.deps.settings.relocateWorkspace(oldWorkspace, newWorkspace);
    return count;
  }
}
