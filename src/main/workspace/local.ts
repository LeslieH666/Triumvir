import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { RemoteDirEntry, RemotePlatform, WorkspaceUri } from '@shared/types';
import { snapshot, type Snapshot } from '../workflow/artifacts';
import type { Workspace } from './types';
import { normalizeRelativeSegments, parseWorkspaceUri, pathApiFor, toUriPath, type PathApi } from './uri';

/** 本机工作区实现：包装现有本机文件逻辑，保持 W1/W2 行为完全不变 */
export class LocalWorkspace implements Workspace {
  readonly uri: WorkspaceUri;
  readonly host = 'local' as const;
  readonly platform: RemotePlatform;
  readonly pathApi: PathApi;
  readonly rootPath: string;

  constructor(workspacePath: string) {
    const parsed = parseWorkspaceUri(workspacePath);
    if (parsed.isRemote) {
      throw new Error(`LocalWorkspace 不能处理远程工作区 URI：${workspacePath}`);
    }
    this.platform = (process.platform === 'win32' || process.platform === 'darwin'
      ? process.platform
      : 'linux') as RemotePlatform;
    this.pathApi = pathApiFor(this.platform);
    this.rootPath = parsed.nativePath;
    this.uri = parsed.uri;
  }

  async exists(): Promise<boolean> {
    return existsSync(this.rootPath);
  }

  async snapshot(): Promise<Snapshot> {
    return snapshot(this.rootPath);
  }

  async realRoot(): Promise<string> {
    try {
      return realpathSync.native ? realpathSync.native(this.rootPath) : realpathSync(this.rootPath);
    } catch {
      return resolve(this.rootPath);
    }
  }

  private resolveSafeExisting(rel: string): string {
    const segs = normalizeRelativeSegments(rel);
    const wsReal = realpathSync(this.rootPath);
    const full = join(wsReal, ...segs);
    const relCheck = relative(wsReal, full);
    if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
      throw new Error('请选择工作区内的文件');
    }
    if (!existsSync(full)) {
      throw new Error(`找不到文件「${rel}」，请确认文件位置`);
    }
    const fullReal = realpathSync(full);
    const realRel = relative(wsReal, fullReal);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('请选择工作区内的文件');
    }
    return fullReal;
  }

  async readFile(rel: string): Promise<Buffer> {
    const fullReal = this.resolveSafeExisting(rel);
    return readFileSync(fullReal);
  }

  async writeFile(rel: string, data: Buffer): Promise<void> {
    const segs = normalizeRelativeSegments(rel);
    const wsReal = realpathSync(this.rootPath);
    let current = wsReal;
    for (const seg of segs.slice(0, -1)) {
      current = join(current, seg);
      if (existsSync(current)) {
        const st = lstatSync(current);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`工作区内部路径非法：${relative(wsReal, current)}`);
        }
      } else {
        mkdirSync(current);
      }
      const real = realpathSync(current);
      const relCheck = relative(wsReal, real);
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        throw new Error('工作区内部目录越界，操作已拒绝');
      }
      current = real;
    }
    const target = join(current, segs[segs.length - 1]);
    if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
      throw new Error(`工作区内部路径不允许为符号链接：${rel}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }

  async list(dir?: string): Promise<RemoteDirEntry[]> {
    const base = dir ? resolve(this.rootPath, dir) : this.rootPath;
    const entries = readdirSync(base, { withFileTypes: true });
    return entries
      .map((e) => ({
        name: e.name,
        path: toUriPath(join(base, e.name)),
        isDir: e.isDirectory(),
      }))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  }

  async remove(rel: string): Promise<void> {
    const segs = normalizeRelativeSegments(rel);
    const wsReal = realpathSync(this.rootPath);
    const target = join(wsReal, ...segs);
    if (!existsSync(target)) return;
    if (lstatSync(target).isSymbolicLink()) {
      throw new Error(`工作区内部路径不允许为符号链接：${rel}`);
    }
    const real = realpathSync(target);
    const relCheck = relative(wsReal, real);
    if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
      throw new Error('工作区内部路径越界，操作已拒绝');
    }
    rmSync(real, { recursive: true, force: true });
  }
}
