import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CheckoutResult, FileChange } from '@shared/types';
import { readJsonSafe, writeJsonAtomic } from '../util/fsAtomic';
import { readProjectId } from '../util/project';
import { SKIP } from '../workflow/artifacts';

export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB
export const DEFAULT_MAX_PROJECT_BYTES = 1024 * 1024 * 1024; // 1 GB
const MAX_WALK_FILES = 50_000;
const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_INVALID_CHAR_RE = /[<>:"|?*]/;

export interface ManifestFileStat {
  size: number;
  mtimeMs: number;
}

export interface CheckpointManifest {
  id: string;
  projectKey: string;
  createdAt: number;
  /** 相对工作区路径（统一以 / 分隔） -> sha256 */
  files: Record<string, string>;
  /** 供下一轮增量快照复用哈希 */
  stats: Record<string, ManifestFileStat>;
  /** 本次快照因大小限制或读取失败而跳过的路径（恢复时不可按缺失删除） */
  skipped?: string[];
  /** 本次快照因文件总数达上限而截断（恢复时不可推断未见路径已删除） */
  truncated?: boolean;
}

interface ProjectCheckpointIndex {
  /** 检查点系统曾经见过的所有相对路径（posix 格式）；恢复/切换时仅允许删除在此集合中的路径 */
  seenPaths: string[];
  /** 本项目已计入配额的 blob sha256 -> 字节大小 */
  blobs: Record<string, number>;
  totalBytes: number;
}

export interface SnapshotResult {
  state: 'ok' | 'partial' | 'none';
  manifestId?: string;
  skipped?: string[];
  reason?: string;
}

export interface CheckpointStoreOptions {
  maxFileBytes?: number;
  maxProjectBytes?: number;
  /** 覆盖平台判定（供单元测试模拟 win32 路径规则与大小写不敏感行为） */
  platform?: NodeJS.Platform;
}

export interface RestoreOptions {
  /** 该工作区最后一次由平台写入的时间戳（无基线时的补充冲突判断） */
  lastWriteTs?: number;
  /** 当前工作区预期对应的基线 manifest（通常为当前 workspaceHead 的 headManifest），用于三方内容与存在性比对 */
  baselineManifestId?: string;
  /** 用于测试模拟文件被占用等场景的删除/复制钩子 */
  onError?: (relPosix: string, err: unknown) => void;
}

export interface DiffResult {
  files: FileChange[];
  conflicts: string[];
}

export interface GcResult {
  removedManifests: number;
  removedBlobs: number;
  removedTempFiles: number;
}

export function isValidSha256(sha: unknown): sha is string {
  return typeof sha === 'string' && SHA256_RE.test(sha);
}

/** 规范化比较键：Windows / macOS 默认大小写不敏感，统一小写避免大小写别名冲突 */
export function canonicalPathKey(posixRel: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' || platform === 'darwin' ? posixRel.toLowerCase() : posixRel;
}

/**
 * 严格校验 manifest 中的相对路径（跨平台统一）：
 * - 拒绝空路径、前导/尾随斜杠、空段、反斜杠、控制字符、NUL；
 * - 拒绝 POSIX 绝对路径、Windows 盘符/UNC/流名（含 `:`）、`.`/`..`；
 * - 拒绝 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）及 Windows 非法字符或末尾空格/点；
 * - 拒绝落入 `.triumvir` 或 SKIP 目录（如 `.git`）。
 */
export function validateSafeRelPath(posixRel: string, platform: NodeJS.Platform = process.platform): string[] {
  if (typeof posixRel !== 'string' || !posixRel) {
    throw new Error(`非法检查点路径：${String(posixRel)}`);
  }
  if (
    posixRel.startsWith('/') ||
    posixRel.endsWith('/') ||
    posixRel.includes('\\') ||
    posixRel.includes(':') ||
    CONTROL_CHAR_RE.test(posixRel) ||
    WIN_INVALID_CHAR_RE.test(posixRel)
  ) {
    throw new Error(`非法检查点路径：${posixRel}`);
  }
  const parts = posixRel.split('/');
  if (!parts.length) {
    throw new Error(`非法检查点路径：${posixRel}`);
  }
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`非法检查点路径：${posixRel}`);
    }
    if (WIN_RESERVED_NAME_RE.test(seg)) {
      throw new Error(`非法检查点路径（保留设备名）：${posixRel}`);
    }
    if (platform === 'win32' && /[\s.]$/.test(seg)) {
      throw new Error(`非法检查点路径（Windows 末尾点或空格）：${posixRel}`);
    }
    if (SKIP.has(seg)) {
      throw new Error(`非法检查点路径（受保护目录）：${posixRel}`);
    }
  }
  return parts;
}

/** 校验目标真实路径严格位于 wsReal 内部（按平台处理大小写） */
function assertInsideRoot(wsReal: string, candidate: string, posixRel: string, platform: NodeJS.Platform): void {
  const normRoot = platform === 'win32' || platform === 'darwin' ? wsReal.toLowerCase() : wsReal;
  const normCand = platform === 'win32' || platform === 'darwin' ? candidate.toLowerCase() : candidate;
  const rel = relative(normRoot, normCand);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`检查点路径越界：${posixRel}`);
  }
}

/** 仅按词法校验并拼接工作区内相对路径（外部调用兼容；实际文件操作统一走 resolveSafeWorkspacePath） */
export function fromPosixRel(
  rootReal: string,
  posixRel: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const parts = validateSafeRelPath(posixRel, platform);
  const full = resolve(rootReal, ...parts);
  assertInsideRoot(rootReal, full, posixRel, platform);
  return full;
}

/** 将工作区内相对路径统一转为 / 分隔的 posix 路径 */
export function toPosixRel(rootReal: string, fullPath: string): string {
  const rel = relative(rootReal, fullPath);
  return sep === '/' ? rel : rel.split(sep).join('/');
}

/**
 * 统一路径解析与祖先符号链接/junction 校验器（预览、覆写、删除共用）：
 * - 先经 validateSafeRelPath 验证相对路径；
 * - 逐层对每个祖先目录执行 lstatSync + realpathSync，拒绝任何符号链接/Windows junction/非目录节点；
 * - 对末端节点（含悬空符号链接）执行 lstatSync，拒绝符号链接，并复核最终 containment。
 */
export function resolveSafeWorkspacePath(
  wsReal: string,
  posixRel: string,
  opts?: { createParents?: boolean; platform?: NodeJS.Platform },
): { targetPath: string; exists: boolean; lstat?: Stats } {
  const platform = opts?.platform ?? process.platform;
  const parts = validateSafeRelPath(posixRel, platform);
  let cur = wsReal;

  for (let i = 0; i < parts.length - 1; i++) {
    const next = join(cur, parts[i]);
    let st: Stats | undefined;
    try {
      st = lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (!st) {
      if (!opts?.createParents) {
        const lexical = resolve(cur, ...parts.slice(i));
        assertInsideRoot(wsReal, lexical, posixRel, platform);
        return { targetPath: lexical, exists: false };
      }
      mkdirSync(next);
      st = lstatSync(next);
    }

    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`目标父路径包含符号链接或非目录：${posixRel}`);
    }
    const real = realpathSync(next);
    assertInsideRoot(wsReal, real, posixRel, platform);
    cur = real;
  }

  const target = join(cur, parts[parts.length - 1]);
  assertInsideRoot(wsReal, target, posixRel, platform);

  let leafStat: Stats | undefined;
  try {
    leafStat = lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (leafStat) {
    if (leafStat.isSymbolicLink()) {
      throw new Error(`拒绝访问符号链接：${posixRel}`);
    }
    const leafReal = realpathSync(target);
    assertInsideRoot(wsReal, leafReal, posixRel, platform);
    return { targetPath: target, exists: true, lstat: leafStat };
  }

  return { targetPath: target, exists: false };
}

/** 计算文件内容的 sha256 哈希 */
export function hashFile(filePath: string): string {
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

/** 优先使用 APFS/ReFS 的 COPYFILE_FICLONE 写时复制，不支持时回退普通复制 */
function copyFileClone(src: string, dest: string): void {
  try {
    copyFileSync(src, dest, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dest);
  }
}

/** 计算项目隔离键：优先使用 .triumvir/project.json 的 UUID，否则取规范化路径哈希 */
export function projectKeyFor(workspace: string, platform: NodeJS.Platform = process.platform): string {
  const pid = readProjectId(workspace);
  if (pid) return `pid-${pid}`;
  let canonical: string;
  try {
    canonical = realpathSync(workspace);
  } catch {
    canonical = resolve(workspace);
  }
  const norm = platform === 'win32' || platform === 'darwin' ? canonical.toLowerCase() : canonical;
  return `ws-${createHash('sha256').update(norm).digest('hex').slice(0, 16)}`;
}

/** 删除文件后向上清理已变空的子目录（逐层复核非符号链接，绝不删除工作区根目录） */
function pruneEmptyParents(wsReal: string, filePath: string, platform: NodeJS.Platform): void {
  let dir = dirname(filePath);
  while (dir !== wsReal) {
    try {
      assertInsideRoot(wsReal, dir, relative(wsReal, dir), platform);
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) break;
      const entries = readdirSync(dir);
      if (entries.length > 0) break;
      rmdirSync(dir);
      dir = dirname(dir);
    } catch {
      break;
    }
  }
}

/** 校验磁盘 manifest 的完整 schema、路径安全、SHA-256 合法性与项目归属 */
function validateManifestSchema(
  raw: unknown,
  expectedId: string,
  expectedProjectKey: string | undefined,
  platform: NodeJS.Platform,
): CheckpointManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || m.id !== expectedId) return null;
  if (typeof m.projectKey !== 'string' || !/^[\w-]+$/.test(m.projectKey)) return null;
  if (expectedProjectKey && m.projectKey !== expectedProjectKey) return null;
  if (typeof m.createdAt !== 'number' || !Number.isFinite(m.createdAt)) return null;
  if (!m.files || typeof m.files !== 'object' || Array.isArray(m.files)) return null;

  const validatedFiles: Record<string, string> = {};
  for (const [k, v] of Object.entries(m.files as Record<string, unknown>)) {
    try {
      validateSafeRelPath(k, platform);
    } catch {
      return null;
    }
    if (!isValidSha256(v)) return null;
    validatedFiles[k] = v;
  }

  const validatedStats: Record<string, ManifestFileStat> = {};
  if (m.stats && typeof m.stats === 'object' && !Array.isArray(m.stats)) {
    for (const [k, v] of Object.entries(m.stats as Record<string, unknown>)) {
      if (!(k in validatedFiles) || !v || typeof v !== 'object') continue;
      const st = v as Record<string, unknown>;
      if (typeof st.size === 'number' && typeof st.mtimeMs === 'number') {
        validatedStats[k] = { size: st.size, mtimeMs: st.mtimeMs };
      }
    }
  }

  let validatedSkipped: string[] | undefined;
  if (Array.isArray(m.skipped)) {
    validatedSkipped = [];
    for (const s of m.skipped) {
      if (typeof s !== 'string') return null;
      try {
        validateSafeRelPath(s, platform);
      } catch {
        return null;
      }
      validatedSkipped.push(s);
    }
  }

  return {
    id: m.id,
    projectKey: m.projectKey,
    createdAt: m.createdAt,
    files: validatedFiles,
    stats: validatedStats,
    ...(validatedSkipped?.length ? { skipped: validatedSkipped } : {}),
    ...(m.truncated === true ? { truncated: true } : {}),
  };
}

/**
 * 内容寻址文件检查点存储（git 与非 git 工作区统一）：
 * - blobs/<sha256>：按内容去重存储，校验 SHA-256 标识、存储边界与内容完整性，APFS 上使用 COPYFILE_FICLONE
 * - manifests/<id>.json：记录 { files, stats, skipped?, truncated?, projectKey }，读取时做完整 schema 与项目归属校验
 * - projects/<projectKey>.json：记录项目见过的路径集合与配额占用（上限 1GB），支持垃圾回收重算配额
 */
export class CheckpointStore {
  private readonly blobsDir: string;
  private readonly manifestsDir: string;
  private readonly projectsDir: string;
  private readonly maxFileBytes: number;
  private readonly maxProjectBytes: number;
  private readonly platform: NodeJS.Platform;

  constructor(
    private readonly rootDir: string,
    opts?: CheckpointStoreOptions,
  ) {
    this.blobsDir = join(rootDir, 'blobs');
    this.manifestsDir = join(rootDir, 'manifests');
    this.projectsDir = join(rootDir, 'projects');
    this.maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxProjectBytes = opts?.maxProjectBytes ?? DEFAULT_MAX_PROJECT_BYTES;
    this.platform = opts?.platform ?? process.platform;
    mkdirSync(this.blobsDir, { recursive: true });
    mkdirSync(this.manifestsDir, { recursive: true });
    mkdirSync(this.projectsDir, { recursive: true });
  }

  blobPath(sha: string): string {
    if (!isValidSha256(sha)) {
      throw new Error(`非法的检查点内容哈希：${sha}`);
    }
    const full = resolve(this.blobsDir, sha);
    const rel = relative(resolve(this.blobsDir), full);
    if (rel !== sha || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`检查点 blob 路径越界：${sha}`);
    }
    return full;
  }

  /** 校验 blob 存在、非符号链接、位于 blobsDir 内且内容哈希与 sha256 一致 */
  private verifiedBlobPath(sha: string): string | null {
    let p: string;
    try {
      p = this.blobPath(sha);
    } catch {
      return null;
    }
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const real = realpathSync(p);
      const blobsReal = realpathSync(this.blobsDir);
      const rel = relative(blobsReal, real);
      if (rel.startsWith('..') || isAbsolute(rel)) return null;
      if (hashFile(real) !== sha) return null;
      return real;
    } catch {
      return null;
    }
  }

  manifestPath(id: string): string {
    if (!id || !/^[\w-]+$/.test(id)) {
      throw new Error(`非法的快照 ID：${id}`);
    }
    return join(this.manifestsDir, `${id}.json`);
  }

  private projectIndexPath(projectKey: string): string {
    return join(this.projectsDir, `${projectKey}.json`);
  }

  /** 读取并校验 manifest；提供 expectedProjectKey 时核对项目归属 */
  getManifest(id: string, expectedProjectKey?: string): CheckpointManifest | null {
    if (!id || !/^[\w-]+$/.test(id)) return null;
    const raw = readJsonSafe<unknown>(this.manifestPath(id));
    return validateManifestSchema(raw, id, expectedProjectKey, this.platform);
  }

  getSeenPaths(workspace: string): Set<string> {
    const idx = this.readProjectIndex(projectKeyFor(workspace, this.platform));
    return new Set(idx.seenPaths);
  }

  private readProjectIndex(projectKey: string): ProjectCheckpointIndex {
    const loaded = readJsonSafe<Partial<ProjectCheckpointIndex>>(this.projectIndexPath(projectKey));
    const safeSeen: string[] = [];
    if (Array.isArray(loaded?.seenPaths)) {
      for (const p of loaded.seenPaths) {
        if (typeof p !== 'string') continue;
        try {
          validateSafeRelPath(p, this.platform);
          safeSeen.push(p);
        } catch {
          // 忽略非法路径
        }
      }
    }
    return {
      seenPaths: safeSeen,
      blobs: loaded?.blobs && typeof loaded.blobs === 'object' ? { ...loaded.blobs } : {},
      totalBytes: typeof loaded?.totalBytes === 'number' ? loaded.totalBytes : 0,
    };
  }

  private writeProjectIndex(projectKey: string, idx: ProjectCheckpointIndex): void {
    writeJsonAtomic(this.projectIndexPath(projectKey), idx);
  }

  private walkWorkspace(wsReal: string): {
    files: { posixRel: string; fullPath: string; size: number; mtimeMs: number }[];
    skipped: string[];
    truncated: boolean;
  } {
    const files: { posixRel: string; fullPath: string; size: number; mtimeMs: number }[] = [];
    const skipped: string[] = [];
    let truncated = false;

    const walk = (dir: string): void => {
      if (files.length >= MAX_WALK_FILES) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (SKIP.has(e.name)) continue;
        if (e.isSymbolicLink()) continue;
        const p = join(dir, e.name);
        // 复核 lstat 防止某些文件系统 dirent 类型不可靠或 Windows junction
        let lst;
        try {
          lst = lstatSync(p);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          walk(p);
          if (truncated) return;
        } else if (lst.isFile()) {
          const posixRel = toPosixRel(wsReal, p);
          try {
            validateSafeRelPath(posixRel, this.platform);
          } catch {
            continue;
          }
          if (lst.size > this.maxFileBytes) {
            skipped.push(posixRel);
            continue;
          }
          files.push({ posixRel, fullPath: p, size: lst.size, mtimeMs: lst.mtimeMs });
          if (files.length >= MAX_WALK_FILES) {
            truncated = true;
            return;
          }
        }
      }
    };

    walk(wsReal);
    return { files, skipped, truncated };
  }

  /**
   * 为工作区拍一份增量内容寻址快照：
   * - 传入 prevManifestId 时，mtimeMs + size 均未变且 blob 存在的文件直接复用哈希；
   * - 单文件 > maxFileBytes（默认 20MB）记入 skipped，state='partial'；
   * - 项目累计 blob 容量超 maxProjectBytes（默认 1GB）时返回 state='none'。
   */
  createSnapshot(workspace: string, prevManifestId?: string): SnapshotResult {
    if (!existsSync(workspace)) {
      return { state: 'none', reason: '找不到工作区文件夹' };
    }
    let wsReal: string;
    try {
      wsReal = realpathSync(workspace);
    } catch {
      return { state: 'none', reason: '无法访问工作区文件夹' };
    }

    const projectKey = projectKeyFor(wsReal, this.platform);
    const projectIdx = this.readProjectIndex(projectKey);
    const prev = prevManifestId ? this.getManifest(prevManifestId, projectKey) : null;
    const walked = this.walkWorkspace(wsReal);

    const filesMap: Record<string, string> = {};
    const statsMap: Record<string, ManifestFileStat> = {};
    const newProjectBlobs = new Map<string, { src: string; size: number }>();
    let projectedTotal = projectIdx.totalBytes;

    for (const item of walked.files) {
      let sha: string | undefined;
      const prevStat = prev?.stats?.[item.posixRel];
      const prevSha = prev?.files?.[item.posixRel];
      if (
        prevStat &&
        prevSha &&
        isValidSha256(prevSha) &&
        prevStat.size === item.size &&
        prevStat.mtimeMs === item.mtimeMs &&
        existsSync(this.blobPath(prevSha))
      ) {
        sha = prevSha;
      } else {
        try {
          sha = hashFile(item.fullPath);
        } catch {
          walked.skipped.push(item.posixRel);
          continue;
        }
      }

      if (!(sha in projectIdx.blobs) && !newProjectBlobs.has(sha)) {
        if (projectedTotal + item.size > this.maxProjectBytes) {
          return {
            state: 'none',
            reason: `保存此快照会超过项目的 ${Math.round(this.maxProjectBytes / (1024 * 1024))} MB 存储上限`,
          };
        }
        projectedTotal += item.size;
        newProjectBlobs.set(sha, { src: item.fullPath, size: item.size });
      }

      filesMap[item.posixRel] = sha;
      statsMap[item.posixRel] = { size: item.size, mtimeMs: item.mtimeMs };
    }

    // 写入尚未落盘的新 blob（APFS 上使用 COPYFILE_FICLONE）
    for (const [sha, info] of newProjectBlobs) {
      const dest = this.blobPath(sha);
      if (!existsSync(dest)) {
        const tmp = `${dest}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
        try {
          copyFileClone(info.src, tmp);
          try {
            renameSync(tmp, dest);
          } catch {
            // 并发写入同一 sha 时目标已存在可直接清理临时文件
            rmSync(tmp, { force: true });
            if (!existsSync(dest)) throw new Error(`无法保存快照中的文件（${sha}）`);
          }
        } catch (err) {
          rmSync(tmp, { force: true });
          return {
            state: 'none',
            reason: `无法保存文件快照。原因：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      projectIdx.blobs[sha] = info.size;
      projectIdx.totalBytes += info.size;
    }

    const seenSet = new Set(projectIdx.seenPaths);
    for (const rel of Object.keys(filesMap)) seenSet.add(rel);
    projectIdx.seenPaths = [...seenSet];
    this.writeProjectIndex(projectKey, projectIdx);

    const skipped = [...new Set(walked.skipped)].sort();
    const manifestId = randomUUID();
    const manifest: CheckpointManifest = {
      id: manifestId,
      projectKey,
      createdAt: Date.now(),
      files: filesMap,
      stats: statsMap,
      ...(skipped.length ? { skipped } : {}),
      ...(walked.truncated ? { truncated: true } : {}),
    };
    writeJsonAtomic(this.manifestPath(manifestId), manifest);

    const isPartial = skipped.length > 0 || walked.truncated;
    return {
      state: isPartial ? 'partial' : 'ok',
      manifestId,
      ...(skipped.length ? { skipped } : {}),
      ...(walked.truncated ? { reason: `快照最多记录 ${MAX_WALK_FILES} 个文件，部分文件未纳入快照` } : {}),
    };
  }

  /** 按当前平台（Windows/macOS 大小写不敏感）建立规范路径键映射 */
  private buildCanonicalMap(files: Record<string, string>): Map<string, { rel: string; sha: string }> {
    const map = new Map<string, { rel: string; sha: string }>();
    for (const [rel, sha] of Object.entries(files)) {
      map.set(canonicalPathKey(rel, this.platform), { rel, sha });
    }
    return map;
  }

  /** 三方冲突判定：存在性 + 内容比对（不再仅依赖 mtime）；基线未知时保守将偏离文件视为冲突 */
  private isConflictForTargetEntry(
    existsOnDisk: boolean,
    currentSha: string | undefined,
    targetSha: string,
    baselineEntry: { rel: string; sha: string } | undefined,
    hasBaseline: boolean,
    mtimeMs: number | undefined,
    lastWriteTs: number | undefined,
  ): boolean {
    if (!existsOnDisk) {
      // 基线证明该文件存在但当前已被用户删除 -> 视为外部删除冲突，避免静默补回
      return hasBaseline && baselineEntry !== undefined;
    }
    if (currentSha === targetSha) return false;
    if (hasBaseline) {
      // 三方内容比对：无论 mtime 是否变化，只要当前内容偏离基线即判定为用户外部修改
      if (!baselineEntry) return true; // 基线不存在而当前存在（且与目标不同）
      return currentSha !== baselineEntry.sha;
    }
    // 基线未知时保守跳过危险覆写（若提供了 lastWriteTs 且早于它，仍不能证明归属，故一律跳过）
    void mtimeMs;
    void lastWriteTs;
    return true;
  }

  /** 预览把工作区恢复到 targetManifestId 会发生的变更与外部修改冲突 */
  diffWithWorkspace(workspace: string, targetManifestId: string, opts?: RestoreOptions): DiffResult {
    if (!existsSync(workspace)) {
      return { files: [], conflicts: [] };
    }
    const wsReal = realpathSync(workspace);
    const projectKey = projectKeyFor(wsReal, this.platform);
    const target = this.getManifest(targetManifestId, projectKey);
    if (!target) {
      return { files: [], conflicts: [] };
    }
    const projectIdx = this.readProjectIndex(projectKey);
    const seenPaths = new Set(projectIdx.seenPaths);
    const baseline = opts?.baselineManifestId ? this.getManifest(opts.baselineManifestId, projectKey) : null;
    const hasBaseline = baseline !== null && !baseline.truncated;
    const baselineCanon = baseline ? this.buildCanonicalMap(baseline.files) : new Map<string, { rel: string; sha: string }>();
    const targetCanon = this.buildCanonicalMap(target.files);
    const targetSkippedCanon = new Set((target.skipped ?? []).map((p) => canonicalPathKey(p, this.platform)));

    const changes: FileChange[] = [];
    const conflicts: string[] = [];

    // 1. 比较目标 manifest 中存在的所有路径
    for (const [posixRel, targetSha] of Object.entries(target.files)) {
      const canon = canonicalPathKey(posixRel, this.platform);
      const baselineEntry = baselineCanon.get(canon);
      let resolved;
      try {
        resolved = resolveSafeWorkspacePath(wsReal, posixRel, { createParents: false, platform: this.platform });
      } catch {
        // 祖先或末端存在符号链接/junction -> 标记冲突，绝不越界读取
        conflicts.push(posixRel);
        continue;
      }

      if (!resolved.exists) {
        changes.push({ path: posixRel, status: 'added' });
        if (
          this.isConflictForTargetEntry(
            false,
            undefined,
            targetSha,
            baselineEntry,
            hasBaseline,
            undefined,
            opts?.lastWriteTs,
          )
        ) {
          conflicts.push(posixRel);
        }
        continue;
      }

      if (!resolved.lstat?.isFile()) {
        conflicts.push(posixRel);
        continue;
      }

      let currentSha: string;
      try {
        currentSha = hashFile(resolved.targetPath);
      } catch {
        conflicts.push(posixRel);
        continue;
      }
      if (currentSha === targetSha) continue;

      changes.push({ path: posixRel, status: 'modified' });
      if (
        this.isConflictForTargetEntry(
          true,
          currentSha,
          targetSha,
          baselineEntry,
          hasBaseline,
          resolved.lstat.mtimeMs,
          opts?.lastWriteTs,
        )
      ) {
        conflicts.push(posixRel);
      }
    }

    // 2. 仅当目标完整且基线证明存在、目标明确缺失（且未在 skipped、非大小写别名）时列入计划删除
    if (!target.truncated && hasBaseline) {
      const handledDeleteCanon = new Set<string>();
      for (const posixRel of seenPaths) {
        const canon = canonicalPathKey(posixRel, this.platform);
        if (handledDeleteCanon.has(canon)) continue;
        if (targetCanon.has(canon) || targetSkippedCanon.has(canon)) continue;
        const baselineEntry = baselineCanon.get(canon);
        if (!baselineEntry) continue;
        handledDeleteCanon.add(canon);

        let resolved;
        try {
          resolved = resolveSafeWorkspacePath(wsReal, baselineEntry.rel, { createParents: false, platform: this.platform });
        } catch {
          conflicts.push(baselineEntry.rel);
          continue;
        }
        if (!resolved.exists || !resolved.lstat?.isFile()) continue;

        changes.push({ path: baselineEntry.rel, status: 'deleted' });
        try {
          const currentSha = hashFile(resolved.targetPath);
          if (currentSha !== baselineEntry.sha) {
            conflicts.push(baselineEntry.rel);
          }
        } catch {
          conflicts.push(baselineEntry.rel);
        }
      }
    }

    changes.sort((a, b) => a.path.localeCompare(b.path));
    conflicts.sort();
    return { files: changes, conflicts };
  }

  /**
   * 将工作区恢复到 targetManifestId：
   * - 强制校验 manifest schema、projectKey、安全路径与 blob SHA-256 内容完整性；
   * - 逐层检查祖先与末端符号链接/junction，绝不触碰工作区外文件；
   * - 三方比对（当前/基线/目标）识别外部修改与删除，冲突或文件占用跳过并计入 skipped；
   * - 仅在基线证明存在、目标完整且明确缺失、非 skipped、非大小写别名时删除文件；绝不删除未见过的文件。
   */
  restore(workspace: string, targetManifestId: string, opts?: RestoreOptions): CheckoutResult {
    if (!existsSync(workspace)) {
      throw new Error(`找不到工作区「${workspace}」`);
    }
    const wsReal = realpathSync(workspace);
    const projectKey = projectKeyFor(wsReal, this.platform);
    const target = this.getManifest(targetManifestId, projectKey);
    if (!target) {
      throw new Error(`找不到文件快照（${targetManifestId}）`);
    }

    const projectIdx = this.readProjectIndex(projectKey);
    const seenPaths = new Set(projectIdx.seenPaths);
    const baseline = opts?.baselineManifestId ? this.getManifest(opts.baselineManifestId, projectKey) : null;
    const hasBaseline = baseline !== null && !baseline.truncated;
    const baselineCanon = baseline ? this.buildCanonicalMap(baseline.files) : new Map<string, { rel: string; sha: string }>();
    const targetCanon = this.buildCanonicalMap(target.files);
    const targetSkippedCanon = new Set((target.skipped ?? []).map((p) => canonicalPathKey(p, this.platform)));

    const restored: string[] = [];
    const skipped: string[] = [];

    // 1. 恢复目标 manifest 中的文件
    for (const [posixRel, targetSha] of Object.entries(target.files)) {
      const canon = canonicalPathKey(posixRel, this.platform);
      const baselineEntry = baselineCanon.get(canon);

      const blob = this.verifiedBlobPath(targetSha);
      if (!blob) {
        skipped.push(posixRel);
        continue;
      }

      let resolved;
      try {
        resolved = resolveSafeWorkspacePath(wsReal, posixRel, { createParents: true, platform: this.platform });
      } catch (err) {
        opts?.onError?.(posixRel, err);
        skipped.push(posixRel);
        continue;
      }

      if (!resolved.exists) {
        if (
          this.isConflictForTargetEntry(
            false,
            undefined,
            targetSha,
            baselineEntry,
            hasBaseline,
            undefined,
            opts?.lastWriteTs,
          )
        ) {
          skipped.push(posixRel);
          continue;
        }
      } else {
        if (!resolved.lstat?.isFile()) {
          skipped.push(posixRel);
          continue;
        }
        let currentSha: string;
        try {
          currentSha = hashFile(resolved.targetPath);
        } catch (err) {
          opts?.onError?.(posixRel, err);
          skipped.push(posixRel);
          continue;
        }
        // 处理大小写不敏感文件系统上的仅改大小写重命名
        const needsCaseRename =
          (this.platform === 'win32' || this.platform === 'darwin') &&
          baselineEntry !== undefined &&
          baselineEntry.rel !== posixRel;

        if (currentSha === targetSha && !needsCaseRename) continue;
        if (
          currentSha !== targetSha &&
          this.isConflictForTargetEntry(
            true,
            currentSha,
            targetSha,
            baselineEntry,
            hasBaseline,
            resolved.lstat.mtimeMs,
            opts?.lastWriteTs,
          )
        ) {
          skipped.push(posixRel);
          continue;
        }
      }

      // 写入前最后一次复核路径安全（缩小 TOCTOU 窗口），仅通过同目录临时文件原子 rename，不回退不安全的直接覆写
      const tmp = `${resolved.targetPath}.triumvir-restore.${process.pid}.${randomBytes(4).toString('hex')}`;
      try {
        const recheck = resolveSafeWorkspacePath(wsReal, posixRel, { createParents: false, platform: this.platform });
        if (recheck.exists && !recheck.lstat?.isFile()) {
          skipped.push(posixRel);
          continue;
        }
        copyFileClone(blob, tmp);
        // 若是仅改大小写重命名，先移走旧大小写路径再落位目标大小写
        if (
          (this.platform === 'win32' || this.platform === 'darwin') &&
          baselineEntry &&
          baselineEntry.rel !== posixRel &&
          recheck.exists
        ) {
          const oldResolved = resolveSafeWorkspacePath(wsReal, baselineEntry.rel, {
            createParents: false,
            platform: this.platform,
          });
          if (oldResolved.exists && oldResolved.lstat?.isFile()) {
            unlinkSync(oldResolved.targetPath);
          }
        }
        renameSync(tmp, recheck.targetPath);
        restored.push(posixRel);
      } catch (err) {
        rmSync(tmp, { force: true });
        if (LOCK_ERROR_CODES.has((err as NodeJS.ErrnoException)?.code ?? '')) {
          opts?.onError?.(posixRel, err);
        } else {
          opts?.onError?.(posixRel, err);
        }
        skipped.push(posixRel);
      }
    }

    // 2. 删除目标 manifest 明确缺失、且基线证明存在的文件（绝不删除未见过/被跳过/大小写别名文件）
    if (!target.truncated && hasBaseline) {
      const handledDeleteCanon = new Set<string>();
      for (const posixRel of seenPaths) {
        const canon = canonicalPathKey(posixRel, this.platform);
        if (handledDeleteCanon.has(canon)) continue;
        if (targetCanon.has(canon) || targetSkippedCanon.has(canon)) continue;
        const baselineEntry = baselineCanon.get(canon);
        if (!baselineEntry) continue;
        handledDeleteCanon.add(canon);

        let resolved;
        try {
          resolved = resolveSafeWorkspacePath(wsReal, baselineEntry.rel, {
            createParents: false,
            platform: this.platform,
          });
        } catch (err) {
          opts?.onError?.(baselineEntry.rel, err);
          skipped.push(baselineEntry.rel);
          continue;
        }
        if (!resolved.exists) continue;
        if (!resolved.lstat?.isFile()) {
          skipped.push(baselineEntry.rel);
          continue;
        }

        try {
          const currentSha = hashFile(resolved.targetPath);
          if (currentSha !== baselineEntry.sha) {
            skipped.push(baselineEntry.rel);
            continue;
          }
          // 删除前再次复核祖先链与末端非符号链接
          const recheck = resolveSafeWorkspacePath(wsReal, baselineEntry.rel, {
            createParents: false,
            platform: this.platform,
          });
          if (!recheck.exists || !recheck.lstat?.isFile()) continue;
          unlinkSync(recheck.targetPath);
          pruneEmptyParents(wsReal, recheck.targetPath, this.platform);
          restored.push(baselineEntry.rel);
        } catch (err) {
          opts?.onError?.(baselineEntry.rel, err);
          skipped.push(baselineEntry.rel);
        }
      }
    }

    restored.sort();
    skipped.sort();
    return { restored, skipped };
  }

  /**
   * 垃圾回收（P2 #15）：按活跃/归档/回收站及在途操作引用的 manifest 集合清扫孤立 manifest、blob 与临时文件，
   * 并按剩余 manifest 重新计算每个项目的 seenPaths 与配额占用，避免达到 1GB 上限后永久锁死。
   */
  gc(referencedManifestIds: Set<string>): GcResult {
    let removedManifests = 0;
    let removedBlobs = 0;
    let removedTempFiles = 0;

    // 1. 清理残留临时文件与未被引用的 manifest
    const liveManifests: CheckpointManifest[] = [];
    if (existsSync(this.manifestsDir)) {
      for (const name of readdirSync(this.manifestsDir)) {
        const full = join(this.manifestsDir, name);
        if (name.includes('.tmp.')) {
          rmSync(full, { force: true });
          removedTempFiles++;
          continue;
        }
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -'.json'.length);
        if (!referencedManifestIds.has(id)) {
          rmSync(full, { force: true });
          rmSync(`${full}.bak`, { force: true });
          removedManifests++;
          continue;
        }
        const m = this.getManifest(id);
        if (m) liveManifests.push(m);
      }
    }

    // 2. 统计所有存活 manifest 引用的 blob 与按项目重算索引
    const liveBlobs = new Set<string>();
    const byProject = new Map<string, { seen: Set<string>; blobs: Record<string, number>; totalBytes: number }>();

    for (const m of liveManifests) {
      let bucket = byProject.get(m.projectKey);
      if (!bucket) {
        bucket = { seen: new Set(), blobs: {}, totalBytes: 0 };
        byProject.set(m.projectKey, bucket);
      }
      for (const [rel, sha] of Object.entries(m.files)) {
        liveBlobs.add(sha);
        bucket.seen.add(rel);
        if (!(sha in bucket.blobs)) {
          let sz = m.stats?.[rel]?.size;
          if (sz === undefined) {
            try {
              sz = statSync(this.blobPath(sha)).size;
            } catch {
              sz = 0;
            }
          }
          bucket.blobs[sha] = sz;
          bucket.totalBytes += sz;
        }
      }
    }

    // 3. 删除未被任何存活 manifest 引用的 blob 与残留临时文件
    if (existsSync(this.blobsDir)) {
      for (const name of readdirSync(this.blobsDir)) {
        const full = join(this.blobsDir, name);
        if (name.includes('.tmp.')) {
          rmSync(full, { force: true });
          removedTempFiles++;
          continue;
        }
        if (!liveBlobs.has(name)) {
          rmSync(full, { force: true });
          removedBlobs++;
        }
      }
    }

    // 4. 更新或移除各项目索引（重新释放配额）
    if (existsSync(this.projectsDir)) {
      for (const name of readdirSync(this.projectsDir)) {
        if (!name.endsWith('.json')) continue;
        const projectKey = name.slice(0, -'.json'.length);
        const bucket = byProject.get(projectKey);
        if (!bucket) {
          rmSync(join(this.projectsDir, name), { force: true });
          rmSync(join(this.projectsDir, `${name}.bak`), { force: true });
        } else {
          this.writeProjectIndex(projectKey, {
            seenPaths: [...bucket.seen],
            blobs: bucket.blobs,
            totalBytes: bucket.totalBytes,
          });
        }
      }
    }
    for (const [projectKey, bucket] of byProject) {
      if (!existsSync(this.projectIndexPath(projectKey))) {
        this.writeProjectIndex(projectKey, {
          seenPaths: [...bucket.seen],
          blobs: bucket.blobs,
          totalBytes: bucket.totalBytes,
        });
      }
    }

    return { removedManifests, removedBlobs, removedTempFiles };
  }
}
