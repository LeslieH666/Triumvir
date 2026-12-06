import type { RemoteConnState } from '@shared/types';
import { Button, Icon } from '../ui';

/**
 * 对话顶部的连接状态横幅（当前对话所在的远程设备未连接时）：
 * - reconnecting：重连中…（Agent 在远程继续运行，连上后补齐事件）
 * - error / disconnected：连接中断，提供「重新连接」
 */
export function RemoteConnBanner({
  label,
  state,
  detail,
  running,
  onReconnect,
}: {
  label: string;
  state: RemoteConnState;
  detail?: string;
  /** 本轮仍在运行 */
  running?: boolean;
  onReconnect(): void;
}): React.JSX.Element | null {
  if (state === 'connected') return null;
  const busy = state === 'reconnecting' || state === 'connecting' || state === 'deploying' || state === 'needs-trust';
  return (
    <div className={`remote-banner is-${busy ? 'busy' : 'down'}`} role="status">
      <Icon name={busy ? 'rotate' : 'alert'} size={14} className={busy ? 'remote-banner-spin' : undefined} />
      <span className="remote-banner-text">
        {state === 'reconnecting'
          ? `正在重新连接 ${label}…`
          : busy
            ? `正在连接 ${label}…`
            : `与 ${label} 的连接中断${detail ? `：${detail}` : ''}`}
        {(state === 'reconnecting' || (!busy && running)) && (
          <span className="muted small"> 远程任务可能仍在运行。重新连接后将同步可用的进度。</span>
        )}
        {!busy && !running && <span className="muted small"> 重新连接后可继续使用此工作区。</span>}
      </span>
      {!busy && (
        <Button size="sm" variant="primary" onClick={onReconnect}>
          重新连接
        </Button>
      )}
    </div>
  );
}
