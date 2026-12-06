import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { ATTACHMENT_LIMITS, type Attachment, type AttachmentDraft } from '@shared/types';
import { assertDirInsideWorkspace, ensureTriumvirGitignore } from '../util/project';
import type { Workspace } from '../workspace/types';
import { isRemoteWorkspaceUri } from '../workspace/uri';

const MAX_FILENAME_BYTES = 120;

/** 按 UTF-8 字节长度截断字符串，不劈开多字节字符 */
function truncateUtf8(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

/** 清洗文件名：去除路径分隔符、..、控制字符与非法字符；按字节截断后再去末尾空格与点（Windows 兼容） */
export function sanitizeFilename(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/'));
  const stripped = base
    .replace(/\.\.+/g, '.')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  const truncated = truncateUtf8(stripped, MAX_FILENAME_BYTES).replace(/[\s.]+$/g, '');
  return truncated || 'attachment';
}

/** 格式化文件大小为易读文本 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeMime(mime: string): string {
  if (mime.startsWith('image/')) return '图片';
  if (mime === 'application/pdf') return 'PDF';
  if (mime.startsWith('text/')) return '文本';
  return mime || '文件';
}

/** 以 O_NOFOLLOW（若平台支持）打开源文件并验证为普通文件且未超限，流式写入排他创建的目标句柄 */
function copyFileStrictly(sourcePath: string, targetPath: string, displayName: string): number {
  let lstat;
  try {
    lstat = lstatSync(sourcePath);
  } catch {
    throw new Error(`找不到附件文件：${displayName}`);
  }
  if (lstat.isSymbolicLink()) throw new Error(`不支持上传符号链接：${displayName}`);
  if (lstat.isDirectory()) throw new Error(`不支持上传文件夹：${displayName}`);
  if (!lstat.isFile()) throw new Error(`不支持的附件类型：${displayName}`);

  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  try {
    try {
      srcFd = openSync(sourcePath, readFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`不支持上传符号链接：${displayName}`);
      throw new Error(`无法读取附件文件：${displayName}`);
    }
    const st = fstatSync(srcFd);
    if (!st.isFile()) throw new Error(`不支持的附件类型：${displayName}`);
    if (st.size > ATTACHMENT_LIMITS.maxFileBytes) {
      throw new Error(`附件「${displayName}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 上限`);
    }

    dstFd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > ATTACHMENT_LIMITS.maxFileBytes) {
        throw new Error(`附件「${displayName}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 上限`);
      }
      let offset = 0;
      while (offset < n) {
        offset += writeSync(dstFd, chunk, offset, n - offset);
      }
    }
    return total;
  } finally {
    if (srcFd !== undefined) closeSync(srcFd);
    if (dstFd !== undefined) closeSync(dstFd);
  }
}

/** 将解码后的 Buffer 排他写入目标文件 */
function writeBufferExclusively(targetPath: string, buf: Buffer): void {
  const fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * 将附件草稿复制或解码保存到 <workspace>/.triumvir/attachments/<runId>/<序号>-<安全文件名>。
 * - 校验 realpath 边界，拒绝目录链上的符号链接/junction
 * - 排他创建（wx / O_EXCL），非 Windows 上 chmod 0o644 去除执行权限
 * - 任意单个失败时回滚本批已写入文件
 * - 保留退回附件（sourcePath 位于 .triumvir/attachments 内且为普通文件）重新发送能力
 */
export function saveAttachments(workspace: string, runId: string, drafts: AttachmentDraft[]): Attachment[] {
  if (!drafts.length) return [];
  if (!/^[\w-]+$/.test(runId)) throw new Error('无效的对话 ID');
  if (drafts.length > ATTACHMENT_LIMITS.maxFiles) {
    throw new Error(`单条消息最多附加 ${ATTACHMENT_LIMITS.maxFiles} 个文件（当前 ${drafts.length} 个）`);
  }

  ensureTriumvirGitignore(workspace);
  const absDir = assertDirInsideWorkspace(workspace, '.triumvir', 'attachments', runId);
  const relDir = join('.triumvir', 'attachments', runId);

  let nextIndex = 1;
  try {
    for (const f of readdirSync(absDir)) {
      const m = /^(\d+)-/.exec(f);
      if (m) nextIndex = Math.max(nextIndex, Number(m[1]) + 1);
    }
  } catch {
    // 忽略读取失败
  }

  const saved: Attachment[] = [];
  const createdAbs: string[] = [];

  try {
    for (const draft of drafts) {
      const safeName = sanitizeFilename(draft.name || 'attachment');
      let storedName = `${nextIndex++}-${safeName}`;
      let absTarget = join(absDir, storedName);
      // 并发/序号冲突时递增避免覆盖
      while (existsSync(absTarget)) {
        storedName = `${nextIndex++}-${safeName}`;
        absTarget = join(absDir, storedName);
      }
      const relTarget = join(relDir, storedName);

      let size: number;
      if (draft.sourcePath) {
        size = copyFileStrictly(draft.sourcePath, absTarget, draft.name || safeName);
        createdAbs.push(absTarget);
      } else if (draft.dataBase64) {
        const payload = draft.dataBase64.replace(/^data:[^;]+;base64,/, '');
        const buf = Buffer.from(payload, 'base64');
        if (buf.length > ATTACHMENT_LIMITS.maxFileBytes) {
          throw new Error(`附件「${draft.name}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 上限`);
        }
        writeBufferExclusively(absTarget, buf);
        createdAbs.push(absTarget);
        size = buf.length;
      } else {
        throw new Error(`附件「${draft.name}」缺少源文件路径或内容数据`);
      }

      if (process.platform !== 'win32') {
        try {
          chmodSync(absTarget, 0o644);
        } catch {
          // 忽略权限设置失败
        }
      }

      saved.push({
        name: draft.name || safeName,
        path: relTarget,
        mime: draft.mime || 'application/octet-stream',
        size,
      });
    }
  } catch (err) {
    for (const f of createdAbs) {
      rmSync(f, { force: true });
    }
    throw err;
  }

  return saved;
}

/** 生成附加在提示词末尾的用户附件说明段 */
export function formatAttachmentsSection(attachments: Attachment[]): string {
  if (!attachments.length) return '';
  const lines = attachments.map((a) => `- ${a.path}（${describeMime(a.mime)}，${formatBytes(a.size)}）`);
  return ['【用户附件】', ...lines].join('\n');
}

/** 删除对话时清理该对话在工作区中的附件目录（仅当真实路径严格在工作区内且非符号链接时删除） */
export function removeRunAttachments(workspace: string | undefined, runId: string): void {
  if (!workspace || isRemoteWorkspaceUri(workspace) || !runId || !/^[\w-]+$/.test(runId) || !existsSync(workspace)) return;
  try {
    const wsReal = realpathSync(workspace);
    const dir = join(wsReal, '.triumvir', 'attachments', runId);
    if (!existsSync(dir)) return;
    if (lstatSync(dir).isSymbolicLink()) return;
    const dirReal = realpathSync(dir);
    const rel = relative(wsReal, dirReal);
    if (rel.startsWith('..') || isAbsolute(rel)) return;
    rmSync(dirReal, { recursive: true, force: true });
  } catch {
    // 忽略清理失败
  }
}

/** 创建分支时将父对话的附件复制到新分支目录，并返回旧相对路径 -> 新相对路径的映射 */
export function copyRunAttachments(
  workspace: string | undefined,
  fromRunId: string,
  toRunId: string,
): Map<string, string> {
  const mapping = new Map<string, string>();
  if (!workspace || isRemoteWorkspaceUri(workspace) || !/^[\w-]+$/.test(fromRunId) || !/^[\w-]+$/.test(toRunId) || !existsSync(workspace)) {
    return mapping;
  }
  try {
    const wsReal = realpathSync(workspace);
    const srcDir = join(wsReal, '.triumvir', 'attachments', fromRunId);
    if (!existsSync(srcDir) || lstatSync(srcDir).isSymbolicLink()) return mapping;
    const srcReal = realpathSync(srcDir);
    const srcRel = relative(wsReal, srcReal);
    if (srcRel.startsWith('..') || isAbsolute(srcRel)) return mapping;

    const entries = readdirSync(srcReal);
    if (!entries.length) return mapping;

    ensureTriumvirGitignore(workspace);
    const dstDir = assertDirInsideWorkspace(workspace, '.triumvir', 'attachments', toRunId);
    const oldRelDir = join('.triumvir', 'attachments', fromRunId);
    const newRelDir = join('.triumvir', 'attachments', toRunId);

    for (const name of entries) {
      const srcFile = join(srcReal, name);
      const dstFile = join(dstDir, name);
      try {
        const st = lstatSync(srcFile);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        copyFileStrictly(srcFile, dstFile, name);
        if (process.platform !== 'win32') {
          try {
            chmodSync(dstFile, 0o644);
          } catch {
            // 忽略权限设置失败
          }
        }
        mapping.set(join(oldRelDir, name), join(newRelDir, name));
        // 同时登记 posix 分隔符形式，兼容跨平台路径比较
        mapping.set(`.triumvir/attachments/${fromRunId}/${name}`, join(newRelDir, name));
      } catch {
        // 单个附件复制失败不阻断分支创建
      }
    }
  } catch {
    // 忽略附件复制失败
  }
  return mapping;
}

/** 严格读取本机待上传的附件源文件到 Buffer（用于上传至远程工作区） */
function readDraftBufferStrictly(sourcePath: string, displayName: string): Buffer {
  let lstat;
  try {
    lstat = lstatSync(sourcePath);
  } catch {
    throw new Error(`找不到附件文件：${displayName}`);
  }
  if (lstat.isSymbolicLink()) throw new Error(`不支持上传符号链接：${displayName}`);
  if (lstat.isDirectory()) throw new Error(`不支持上传文件夹：${displayName}`);
  if (!lstat.isFile()) throw new Error(`不支持的附件类型：${displayName}`);

  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let srcFd: number | undefined;
  try {
    try {
      srcFd = openSync(sourcePath, readFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`不支持上传符号链接：${displayName}`);
      throw new Error(`无法读取附件文件：${displayName}`);
    }
    const st = fstatSync(srcFd);
    if (!st.isFile()) throw new Error(`不支持的附件类型：${displayName}`);
    if (st.size > ATTACHMENT_LIMITS.maxFileBytes) {
      throw new Error(`附件「${displayName}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 上限`);
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > ATTACHMENT_LIMITS.maxFileBytes) {
        throw new Error(`附件「${displayName}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 上限`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (srcFd !== undefined) closeSync(srcFd);
  }
}

/** 经 Workspace 保存附件：本机沿用原逻辑，远程经 ws.writeFile 上传到工作区 */
export async function saveAttachmentsWs(
  ws: Workspace,
  runId: string,
  drafts: AttachmentDraft[],
): Promise<Attachment[]> {
  if (!drafts.length) return [];
  if (ws.host === 'local') {
    return saveAttachments(ws.rootPath, runId, drafts);
  }
  if (!/^[\w-]+$/.test(runId)) throw new Error('无效的对话 ID');
  if (drafts.length > ATTACHMENT_LIMITS.maxFiles) {
    throw new Error(`单条消息最多附加 ${ATTACHMENT_LIMITS.maxFiles} 个文件（当前 ${drafts.length} 个）`);
  }

  try {
    await ws.readFile('.triumvir/.gitignore');
  } catch {
    await ws.writeFile('.triumvir/.gitignore', Buffer.from('*\n', 'utf8'));
  }

  const relDir = `.triumvir/attachments/${runId}`;
  let nextIndex = 1;
  try {
    const entries = await ws.list(relDir);
    for (const e of entries) {
      const m = /^(\d+)-/.exec(e.name);
      if (m) nextIndex = Math.max(nextIndex, Number(m[1]) + 1);
    }
  } catch {
    // 附件目录尚未创建
  }

  const saved: Attachment[] = [];
  const createdRel: string[] = [];
  try {
    for (const draft of drafts) {
      const safeName = sanitizeFilename(draft.name || 'attachment');
      const storedName = `${nextIndex++}-${safeName}`;
      const relTarget = `${relDir}/${storedName}`;

      let data: Buffer;
      if (draft.dataBase64) {
        const payload = draft.dataBase64.replace(/^data:[^;]+;base64,/, '');
        data = Buffer.from(payload, 'base64');
        if (data.length > ATTACHMENT_LIMITS.maxFileBytes) {
          throw new Error(`附件「${draft.name}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)} 上限`);
        }
      } else if (draft.sourcePath) {
        // 支持编辑/重试场景下 sourcePath 为工作区内相对路径或本机绝对路径
        if (!isAbsolute(draft.sourcePath) && !/^[A-Za-z]:/.test(draft.sourcePath)) {
          data = await ws.readFile(draft.sourcePath);
        } else {
          data = readDraftBufferStrictly(draft.sourcePath, draft.name || safeName);
        }
      } else {
        throw new Error(`附件「${draft.name}」缺少源文件路径或内容数据`);
      }

      await ws.writeFile(relTarget, data);
      createdRel.push(relTarget);
      saved.push({
        name: draft.name || safeName,
        path: relTarget,
        mime: draft.mime || 'application/octet-stream',
        size: data.length,
      });
    }
  } catch (err) {
    for (const r of createdRel) {
      await ws.remove(r).catch(() => undefined);
    }
    throw err;
  }
  return saved;
}

/** 经 Workspace 复制附件目录（用于远程分支创建） */
export async function copyRunAttachmentsWs(
  ws: Workspace,
  fromRunId: string,
  toRunId: string,
): Promise<Map<string, string>> {
  if (ws.host === 'local') {
    return copyRunAttachments(ws.rootPath, fromRunId, toRunId);
  }
  const mapping = new Map<string, string>();
  if (!/^[\w-]+$/.test(fromRunId) || !/^[\w-]+$/.test(toRunId)) return mapping;
  const srcRelDir = `.triumvir/attachments/${fromRunId}`;
  const dstRelDir = `.triumvir/attachments/${toRunId}`;
  try {
    const entries = await ws.list(srcRelDir);
    for (const e of entries) {
      if (e.isDir) continue;
      const oldRel = `${srcRelDir}/${e.name}`;
      const newRel = `${dstRelDir}/${e.name}`;
      try {
        const data = await ws.readFile(oldRel);
        await ws.writeFile(newRel, data);
        mapping.set(oldRel, newRel);
      } catch {
        // 单个失败不阻断分支创建
      }
    }
  } catch {
    // 源目录不存在
  }
  return mapping;
}

/** 经 Workspace 清理附件目录 */
export async function removeRunAttachmentsWs(ws: Workspace, runId: string): Promise<void> {
  if (ws.host === 'local') {
    removeRunAttachments(ws.rootPath, runId);
    return;
  }
  if (!/^[\w-]+$/.test(runId)) return;
  await ws.remove(`.triumvir/attachments/${runId}`).catch(() => undefined);
}
