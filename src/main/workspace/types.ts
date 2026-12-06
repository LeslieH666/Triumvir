import type { RemoteDirEntry, RemotePlatform, WorkspaceUri } from '@shared/types';
import type { Snapshot } from '../workflow/artifacts';
import type { PathApi } from './uri';

/**
 * 统一工作区抽象（contract-w3 #1）：
 * - LocalWorkspace 包装本机文件系统操作（行为与 W1/W2 完全一致）
 * - RemoteWorkspace 通过 triumvir-host JSON-RPC 执行所有工作区读写、快照与目录浏览
 */
export interface Workspace {
  readonly uri: WorkspaceUri;
  readonly host: 'local' | string;
  readonly platform: RemotePlatform;
  readonly pathApi: PathApi;
  /** 目标设备上的原生根路径（本机即目录路径；远程 POSIX 为 /home/x/proj；远程 Windows 为 D:\proj） */
  readonly rootPath: string;
  exists(): Promise<boolean>;
  snapshot(): Promise<Snapshot>;
  readFile(rel: string): Promise<Buffer>;
  writeFile(rel: string, data: Buffer): Promise<void>;
  list(dir?: string): Promise<RemoteDirEntry[]>;
  realRoot(): Promise<string>;
  remove(rel: string): Promise<void>;
}

/** RemoteWorkspace 依赖的最小 RPC 调用接口，避免 workspace 与 remote 循环依赖 */
export interface RemoteWorkspaceTransport {
  readonly hostId: string;
  readonly platform: RemotePlatform;
  rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}
