import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { TrashItem } from '@shared/types';
import type { ContextHub } from '../context/store';
import { readJsonSafe, writeJsonAtomic } from '../util/fsAtomic';
import { assertDirInsideWorkspace } from '../util/project';
import { isRemoteWorkspaceUri } from '../workspace/uri';
import type { RunMeta, RunStore } from './store';

export const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const PRESERVED_ATTACHMENTS_DIR = '_preserved_attachments';

interface TrashRecord {
  item: TrashItem;
  runId: string;
  workspace?: string;
  hadContext?: boolean;
  hadContextBak?: boolean;
  hadArchivedContext?: boolean;
  hadArchivedContextBak?: boolean;
  hadAttachments?: boolean;
  /** 删除父对话（withBranches=false）时被解绑的直接子分支 ID，恢复父对话时用于重连仍独立的子分支 */
  detachedChildIds?: string[];
}

/** 跨设备安全移动文件或目录：优先 rename，跨卷（EXDEV）时回退 cp + rm */
function movePath(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EXDEV' || code === 'EPERM' || code === 'EACCES') {
      cpSync(src, dest, { recursive: true });
      rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

/** 安全定位工作区内的附件目录（拒绝符号链接逃逸） */
function safeAttachmentsDir(workspace: string | undefined, runId: string): string | null {
  if (!workspace || isRemoteWorkspaceUri(workspace) || !runId || !/^[\w-]+$/.test(runId) || !existsSync(workspace)) return null;
  try {
    const wsReal = realpathSync(workspace);
    const dir = join(wsReal, '.triumvir', 'attachments', runId);
    if (!existsSync(dir)) return null;
    if (lstatSync(dir).isSymbolicLink()) return null;
    const dirReal = realpathSync(dir);
    const rel = relative(wsReal, dirReal);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    return dirReal;
  } catch {
    return null;
  }
}

/**
 * 回收站（userData/trash/<id>/）：
 * - 删除对话时将 run 目录、对话层上下文、归档原文上下文与附件目录整体移入回收站，保留 7 天；
 * - 恢复采用分阶段事务（异常回滚可重试）；目标工作区不可写时保留附件备份到 _preserved_attachments 绝不丢弃；
 * - 恢复父对话时自动重连仍保持独立的原直接子分支。
 */
export class TrashStore {
  constructor(
    private readonly trashDir: string,
    private readonly runs: RunStore,
    private readonly contexts: ContextHub,
  ) {
    mkdirSync(trashDir, { recursive: true });
  }

  private itemDir(id: string): string {
    if (!id || !/^[\w-]+$/.test(id) || id === PRESERVED_ATTACHMENTS_DIR) {
      throw new Error(`无法识别回收站记录（${id}）`);
    }
    return join(this.trashDir, id);
  }

  private readRecord(id: string): TrashRecord | null {
    if (id === PRESERVED_ATTACHMENTS_DIR) return null;
    const metaFile = join(this.trashDir, id, 'meta.json');
    const rec = readJsonSafe<TrashRecord>(metaFile);
    return rec?.item?.id ? rec : null;
  }

  /** 返回无法原位恢复而被安全保留的附件备份目录 */
  preservedAttachmentsPath(runId: string): string {
    return join(this.trashDir, PRESERVED_ATTACHMENTS_DIR, runId);
  }

  /** 将一个对话（以及可选的所有子分支）移入回收站 */
  deleteRun(runId: string, withBranches = false, isBusy?: (id: string) => boolean, now = Date.now()): TrashItem[] {
    const targets = withBranches ? [runId, ...this.runs.descendantIds(runId)] : [runId];
    for (const id of targets) {
      if (isBusy?.(id)) {
        throw new Error('请停止当前任务或等待任务结束，再删除记录');
      }
    }

    let detachedChildIds: string[] = [];
    if (!withBranches) {
      // 不删除分支时，将直接子分支的 parentRunId 置空并记下原边供恢复时重连
      detachedChildIds = this.runs.orphanChildren(runId);
    }

    const trashed: TrashItem[] = [];
    for (const id of targets) {
      const meta = this.runs.getMeta(id);
      if (!meta) continue;
      const item = this.moveSingleRunToTrash(
        id,
        meta.summary.title,
        meta.workspace,
        now,
        id === runId ? detachedChildIds : undefined,
      );
      trashed.push(item);
    }
    return trashed;
  }

  private moveSingleRunToTrash(
    runId: string,
    title: string,
    workspace: string | undefined,
    now: number,
    detachedChildIds?: string[],
  ): TrashItem {
    let trashId = runId;
    if (existsSync(join(this.trashDir, trashId))) {
      trashId = `${runId}-${now}`;
    }
    const dir = join(this.trashDir, trashId);
    mkdirSync(dir, { recursive: true });

    // 先卸载内存索引，避免 Windows 文件句柄占用
    this.runs.unload(runId);
    this.contexts.unload(runId);

    const runDir = this.runs.runDir(runId);
    if (existsSync(runDir)) {
      movePath(runDir, join(dir, 'run'));
    }

    const ctxFile = this.contexts.filePathOf(runId);
    let hadContext = false;
    let hadContextBak = false;
    if (existsSync(ctxFile)) {
      movePath(ctxFile, join(dir, 'context.json'));
      hadContext = true;
    }
    if (existsSync(`${ctxFile}.bak`)) {
      movePath(`${ctxFile}.bak`, join(dir, 'context.json.bak'));
      hadContextBak = true;
    }

    // 同时迁移闲置压缩存档的原文 context/archive/<runId>.json(.bak)（评审 #8）
    const archiveFile = join(this.contexts.contextDir(), 'archive', `${runId}.json`);
    let hadArchivedContext = false;
    let hadArchivedContextBak = false;
    if (existsSync(archiveFile)) {
      movePath(archiveFile, join(dir, 'context-archive.json'));
      hadArchivedContext = true;
    }
    if (existsSync(`${archiveFile}.bak`)) {
      movePath(`${archiveFile}.bak`, join(dir, 'context-archive.json.bak'));
      hadArchivedContextBak = true;
    }

    let hadAttachments = false;
    const attachDir = safeAttachmentsDir(workspace, runId);
    if (attachDir) {
      try {
        movePath(attachDir, join(dir, 'attachments'));
        hadAttachments = true;
      } catch {
        // 附件移动失败不阻断删除
      }
    }

    const item: TrashItem = {
      id: trashId,
      kind: 'run',
      title,
      deletedAt: now,
      expiresAt: now + TRASH_RETENTION_MS,
    };
    const record: TrashRecord = {
      item,
      runId,
      workspace,
      hadContext,
      hadContextBak,
      hadArchivedContext,
      hadArchivedContextBak,
      hadAttachments,
      ...(detachedChildIds?.length ? { detachedChildIds } : {}),
    };
    writeJsonAtomic(join(dir, 'meta.json'), record);
    return item;
  }

  /** 列出回收站中的所有条目（按删除时间倒序） */
  list(): TrashItem[] {
    if (!existsSync(this.trashDir)) return [];
    const items: TrashItem[] = [];
    for (const entry of readdirSync(this.trashDir)) {
      const rec = this.readRecord(entry);
      if (rec) items.push(rec.item);
    }
    return items.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  /** 收集回收站中尚未清除的运行记录所引用的检查点 manifest ID（供 GC 保护，评审 #15） */
  referencedManifestIds(): Set<string> {
    const ids = new Set<string>();
    if (!existsSync(this.trashDir)) return ids;
    for (const entry of readdirSync(this.trashDir)) {
      if (entry === PRESERVED_ATTACHMENTS_DIR) continue;
      const runJson = join(this.trashDir, entry, 'run', 'run.json');
      const meta = readJsonSafe<RunMeta>(runJson);
      if (!meta) continue;
      if (meta.headManifest) ids.add(meta.headManifest);
      for (const cp of meta.checkpoints ?? []) {
        if (cp.files.manifestId) ids.add(cp.files.manifestId);
      }
    }
    return ids;
  }

  /**
   * 从回收站恢复指定条目（含 run 目录、对话层上下文、归档原文与附件，评审 #8）：
   * - 分阶段移动并在关键步骤失败时回滚已移动路径，保持可重试；
   * - 若原工作区已移动/不可写，附件迁入 _preserved_attachments/<runId> 保留备份而绝不丢弃；
   * - 恢复父对话后重连仍保持独立的原直接子分支。
   */
  restore(id: string): void {
    const dir = this.itemDir(id);
    const rec = this.readRecord(id);
    if (!rec) throw new Error(`回收站中找不到此记录（${id}），请刷新后重试`);

    const destRunDir = this.runs.runDir(rec.runId);
    const savedRun = join(dir, 'run');
    if (existsSync(destRunDir) && existsSync(savedRun)) {
      throw new Error(`历史记录中已有「${rec.item.title}」，请直接打开该记录`);
    }

    const rollbackMoves: Array<{ src: string; dest: string }> = [];
    const trackedMove = (src: string, dest: string): void => {
      movePath(src, dest);
      rollbackMoves.push({ src, dest });
    };

    try {
      const ctxFile = this.contexts.filePathOf(rec.runId);
      this.contexts.unload(rec.runId);
      const savedCtx = join(dir, 'context.json');
      if (existsSync(savedCtx)) {
        trackedMove(savedCtx, ctxFile);
      }
      const savedCtxBak = join(dir, 'context.json.bak');
      if (existsSync(savedCtxBak)) {
        trackedMove(savedCtxBak, `${ctxFile}.bak`);
      }

      const archiveFile = join(this.contexts.contextDir(), 'archive', `${rec.runId}.json`);
      const savedArchive = join(dir, 'context-archive.json');
      if (existsSync(savedArchive)) {
        trackedMove(savedArchive, archiveFile);
      }
      const savedArchiveBak = join(dir, 'context-archive.json.bak');
      if (existsSync(savedArchiveBak)) {
        trackedMove(savedArchiveBak, `${archiveFile}.bak`);
      }

      if (existsSync(savedRun)) {
        trackedMove(savedRun, destRunDir);
      }
    } catch (err) {
      // 关键步骤失败：逆序回滚已迁出的路径，保证下次可重新调用 restore
      for (let i = rollbackMoves.length - 1; i >= 0; i--) {
        const { src, dest } = rollbackMoves[i];
        try {
          if (existsSync(dest)) movePath(dest, src);
        } catch {
          // 尽力回滚
        }
      }
      throw err;
    }

    // 附件恢复：若原工作区不可访问或不可写，将附件保留至 _preserved_attachments/<runId> 绝不永久丢失
    const savedAttachments = join(dir, 'attachments');
    if (rec.hadAttachments && existsSync(savedAttachments)) {
      let movedToWorkspace = false;
      if (rec.workspace && !isRemoteWorkspaceUri(rec.workspace) && existsSync(rec.workspace)) {
        try {
          const parent = assertDirInsideWorkspace(rec.workspace, '.triumvir', 'attachments');
          movePath(savedAttachments, join(parent, rec.runId));
          movedToWorkspace = true;
        } catch {
          movedToWorkspace = false;
        }
      }
      if (!movedToWorkspace) {
        const preserved = this.preservedAttachmentsPath(rec.runId);
        try {
          movePath(savedAttachments, preserved);
        } catch {
          // 若连保留迁移也失败，则保留 dir 下的附件目录，不删除 dir
          this.runs.reloadOne(rec.runId);
          if (rec.detachedChildIds?.length) {
            this.runs.reconnectChildren(rec.runId, rec.detachedChildIds);
          }
          return;
        }
      }
    }

    rmSync(dir, { recursive: true, force: true });
    this.runs.reloadOne(rec.runId);
    if (rec.detachedChildIds?.length) {
      this.runs.reconnectChildren(rec.runId, rec.detachedChildIds);
    }
  }

  /** 彻底删除单条或清空全部回收站 */
  purge(id?: string): void {
    if (id !== undefined) {
      const dir = this.itemDir(id);
      const rec = this.readRecord(id);
      rmSync(dir, { recursive: true, force: true });
      if (rec?.runId) {
        rmSync(this.preservedAttachmentsPath(rec.runId), { recursive: true, force: true });
      }
      return;
    }
    if (!existsSync(this.trashDir)) return;
    for (const entry of readdirSync(this.trashDir)) {
      rmSync(join(this.trashDir, entry), { recursive: true, force: true });
    }
  }

  /** 清理已超过 7 天保留期的条目（启动时执行） */
  purgeExpired(now = Date.now()): number {
    if (!existsSync(this.trashDir)) return 0;
    let purged = 0;
    for (const entry of readdirSync(this.trashDir)) {
      const rec = this.readRecord(entry);
      if (rec && rec.item.expiresAt <= now) {
        rmSync(join(this.trashDir, entry), { recursive: true, force: true });
        rmSync(this.preservedAttachmentsPath(rec.runId), { recursive: true, force: true });
        purged++;
      }
    }
    return purged;
  }
}
