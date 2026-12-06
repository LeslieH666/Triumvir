import type { WorkspaceUri } from '@shared/types';
import { LocalWorkspace } from './local';
import { RemoteWorkspace } from './remote';
import type { RemoteWorkspaceTransport, Workspace } from './types';
import { parseWorkspaceUri } from './uri';

export { LocalWorkspace } from './local';
export { RemoteWorkspace } from './remote';
export type { RemoteWorkspaceTransport, Workspace } from './types';
export {
  formatRemoteUri,
  hostOfWorkspace,
  isPathInsideRoot,
  isRemoteWorkspaceUri,
  normalizeRelativeSegments,
  parseWorkspaceUri,
  pathApiFor,
  toNativePath,
  toUriPath,
  type ParsedWorkspaceUri,
  type PathApi,
} from './uri';

export type RemoteTransportLookup = (hostId: string) => RemoteWorkspaceTransport | undefined;

/**
 * 工作区解析器：按 URI 自动返回 LocalWorkspace 或已连接的 RemoteWorkspace。
 * 未注入远程解析器时（如单测）默认只支持本机工作区。
 */
export class WorkspaceResolver {
  constructor(private readonly getRemoteTransport?: RemoteTransportLookup) {}

  resolve(uri: WorkspaceUri): Workspace {
    const parsed = parseWorkspaceUri(uri);
    if (!parsed.isRemote) {
      return new LocalWorkspace(uri);
    }
    const transport = this.getRemoteTransport?.(parsed.host);
    if (!transport) {
      throw new Error(`远程设备「${parsed.host}」尚未连接。请连接后再打开工作区。`);
    }
    return new RemoteWorkspace(uri, transport);
  }
}
