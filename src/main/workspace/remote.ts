import type { RemoteDirEntry, RemotePlatform, WorkspaceUri } from '@shared/types';
import type { Snapshot } from '../workflow/artifacts';
import type { RemoteWorkspaceTransport, Workspace } from './types';
import { normalizeRelativeSegments, parseWorkspaceUri, pathApiFor, type PathApi } from './uri';

/** 远程工作区实现：全部文件读写、快照、目录浏览经 triumvir-host JSON-RPC 完成，并绑定已授权根目录（review-w3 #10） */
export class RemoteWorkspace implements Workspace {
  readonly uri: WorkspaceUri;
  readonly host: string;
  readonly platform: RemotePlatform;
  readonly pathApi: PathApi;
  readonly rootPath: string;
  private authorized = false;

  constructor(
    uri: WorkspaceUri,
    private readonly transport: RemoteWorkspaceTransport,
  ) {
    this.platform = transport.platform;
    this.pathApi = pathApiFor(this.platform);
    const parsed = parseWorkspaceUri(uri, this.platform);
    if (!parsed.isRemote || parsed.host !== transport.hostId) {
      throw new Error(`远程工作区 URI 与目标设备不匹配：${uri} (${transport.hostId})`);
    }
    this.host = parsed.host;
    this.uri = parsed.uri;
    this.rootPath = parsed.nativePath;
  }

  private async ensureAuthorized(): Promise<void> {
    if (this.authorized) return;
    await this.transport.rpc('ws.authorize', { root: this.rootPath });
    this.authorized = true;
  }

  async exists(): Promise<boolean> {
    const res = await this.transport.rpc<{ exists: boolean }>('ws.exists', { root: this.rootPath });
    return !!res?.exists;
  }

  async snapshot(): Promise<Snapshot> {
    await this.ensureAuthorized();
    const res = await this.transport.rpc<{ entries: Array<[string, { size: number; mtime: number }]> }>('ws.snapshot', {
      root: this.rootPath,
    });
    const map: Snapshot = new Map();
    for (const [k, v] of res?.entries ?? []) {
      map.set(k, v);
    }
    return map;
  }

  async readFile(rel: string): Promise<Buffer> {
    await this.ensureAuthorized();
    const safeRel = normalizeRelativeSegments(rel).join('/');
    const res = await this.transport.rpc<{ dataBase64: string }>('ws.read', {
      root: this.rootPath,
      rel: safeRel,
    });
    return Buffer.from(res.dataBase64, 'base64');
  }

  async writeFile(rel: string, data: Buffer): Promise<void> {
    await this.ensureAuthorized();
    const safeRel = normalizeRelativeSegments(rel).join('/');
    await this.transport.rpc('ws.write', {
      root: this.rootPath,
      rel: safeRel,
      dataBase64: data.toString('base64'),
    });
  }

  /** 限定在已授权工作区根目录内列举子目录，绝不允许跳出 rootPath（review-w3 #10） */
  async list(dir?: string): Promise<RemoteDirEntry[]> {
    await this.ensureAuthorized();
    const safeRel = dir ? normalizeRelativeSegments(dir).join('/') : undefined;
    const res = await this.transport.rpc<{ path: string; entries: RemoteDirEntry[] }>('ws.listRel', {
      root: this.rootPath,
      ...(safeRel ? { rel: safeRel } : {}),
    });
    return res?.entries ?? [];
  }

  async realRoot(): Promise<string> {
    const res = await this.transport.rpc<{ path: string }>('ws.realpath', { root: this.rootPath });
    return res?.path || this.rootPath;
  }

  async remove(rel: string): Promise<void> {
    await this.ensureAuthorized();
    const safeRel = normalizeRelativeSegments(rel).join('/');
    await this.transport.rpc('ws.remove', { root: this.rootPath, rel: safeRel });
  }
}
