import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Workspace } from '../workspace/types';
import { isRemoteWorkspaceUri } from '../workspace/uri';
import { readJsonSafe, writeJsonAtomic } from './fsAtomic';

/** 远程工作区的 projectId 内存缓存，便于同步查找（如 MCP resolveRun / settings.projectRoles） */
const remoteProjectIds = new Map<string, string>();

export function cacheProjectId(workspaceUri: string, projectId: string): void {
  if (workspaceUri && /^[\w-]+$/.test(projectId)) {
    remoteProjectIds.set(workspaceUri, projectId);
  }
}

export function cachedProjectId(workspaceUri: string): string | undefined {
  return remoteProjectIds.get(workspaceUri);
}

interface ProjectMeta {
  id: string;
}

/** 校验目标目录（或其父链路）不包含符号链接/junction 且真实路径严格在工作区内 */
export function assertDirInsideWorkspace(workspace: string, ...segments: string[]): string {
  const wsReal = realpathSync(workspace);
  let current = wsReal;
  for (const seg of segments) {
    current = join(current, seg);
    if (existsSync(current)) {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`工作区内部路径不允许为符号链接：${relative(wsReal, current)}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`工作区内部路径不是目录：${relative(wsReal, current)}`);
      }
    } else {
      mkdirSync(current);
    }
    const real = realpathSync(current);
    const rel = relative(wsReal, real);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('工作区内部目录越界，操作已拒绝');
    }
    current = real;
  }
  return current;
}

/** 确保工作区的 .triumvir/.gitignore 存在，避免附件和元数据被 git 跟踪 */
export function ensureTriumvirGitignore(workspace: string): string {
  const dir = assertDirInsideWorkspace(workspace, '.triumvir');
  const gitignore = join(dir, '.gitignore');
  if (existsSync(gitignore)) {
    const st = lstatSync(gitignore);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('.triumvir/.gitignore 必须是普通文件');
    }
  } else {
    writeFileSync(gitignore, '*\n', { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  }
  return dir;
}

/** 读取或创建工作区对应的项目 UUID（存于 <workspace>/.triumvir/project.json） */
export function ensureProjectId(workspace: string): string {
  const dir = ensureTriumvirGitignore(workspace);
  const file = join(dir, 'project.json');
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) {
    throw new Error('.triumvir/project.json 不能是符号链接');
  }
  const existing = readJsonSafe<Partial<ProjectMeta>>(file);
  if (existing?.id && /^[\w-]+$/.test(existing.id)) return existing.id;
  const id = randomUUID();
  writeJsonAtomic(file, { id } satisfies ProjectMeta);
  return id;
}

/** 读取已有的项目 UUID（不主动创建目录/文件；远程 URI 返回缓存值） */
export function readProjectId(workspace: string): string | undefined {
  if (isRemoteWorkspaceUri(workspace)) {
    return remoteProjectIds.get(workspace);
  }
  const file = join(resolve(workspace), '.triumvir', 'project.json');
  if (existsSync(file)) {
    try {
      if (lstatSync(file).isSymbolicLink()) return undefined;
    } catch {
      return undefined;
    }
  }
  const existing = readJsonSafe<Partial<ProjectMeta>>(file);
  return existing?.id && /^[\w-]+$/.test(existing.id) ? existing.id : undefined;
}

/** 工作区对应的项目层共享上下文 scope（project-<projectId>） */
export function projectScopeFor(workspace: string): string {
  if (isRemoteWorkspaceUri(workspace)) {
    const cached = remoteProjectIds.get(workspace);
    if (cached) return `project-${cached}`;
    throw new Error(`尚未初始化远程工作区的项目标识：${workspace}`);
  }
  return `project-${ensureProjectId(workspace)}`;
}

/** 经 Workspace 读取已有的项目 UUID（本机与远程统一） */
export async function readProjectIdWs(ws: Workspace): Promise<string | undefined> {
  if (ws.host === 'local') {
    return readProjectId(ws.rootPath);
  }
  try {
    const buf = await ws.readFile('.triumvir/project.json');
    const parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')) as Partial<ProjectMeta> | null;
    if (parsed?.id && /^[\w-]+$/.test(parsed.id)) {
      cacheProjectId(ws.uri, parsed.id);
      return parsed.id;
    }
  } catch {
    // 尚未创建或读取失败
  }
  return remoteProjectIds.get(ws.uri);
}

/** 经 Workspace 读取或创建项目 UUID（远程同时写入 .triumvir/.gitignore 与 project.json） */
export async function ensureProjectIdWs(ws: Workspace): Promise<string> {
  if (ws.host === 'local') {
    return ensureProjectId(ws.rootPath);
  }
  const existing = await readProjectIdWs(ws);
  if (existing) return existing;
  try {
    await ws.readFile('.triumvir/.gitignore');
  } catch {
    await ws.writeFile('.triumvir/.gitignore', Buffer.from('*\n', 'utf8'));
  }
  const id = randomUUID();
  await ws.writeFile('.triumvir/project.json', Buffer.from(JSON.stringify({ id } satisfies ProjectMeta, null, 2) + '\n', 'utf8'));
  cacheProjectId(ws.uri, id);
  return id;
}

/** 经 Workspace 获取项目层共享上下文 scope（project-<projectId>） */
export async function projectScopeForWs(ws: Workspace): Promise<string> {
  return `project-${await ensureProjectIdWs(ws)}`;
}
