import { useEffect, useRef, useState } from 'react';
import type { RemoteHost, RemoteStatus } from '@shared/types';
import { Chip, Icon, Menu, MenuItem, MenuLabel, MenuSeparator, StatusDot } from '../ui';
import { CONN_LABELS, CONN_TONES, connState, hostLabel, isConnected, useRemote, visibleHosts } from '../remoteStore';
import { LOCAL_HOST } from '../workspaceUri';

const BUSY_STATES = new Set(['connecting', 'deploying', 'reconnecting']);

interface Props {
  /** 'local' 或设备 id */
  value: string;
  /** 对话开始后，运行位置固定 */
  locked?: boolean;
  /** 只支持本机（如工作流画布）：显示原因，不能选择设备 */
  localOnlyReason?: string;
  /** 选择此计算机或已连接的设备 */
  onSelect?(hostId: string): void;
  /** 选择未连接的设备：打开连接向导 */
  onConnect?(hostId: string): void;
  onAddDevice?(): void;
  onManage?(): void;
  /** 测试 / 组件库：覆盖存储中的数据 */
  hosts?: RemoteHost[];
  statuses?: Record<string, RemoteStatus>;
  /** 组件库：默认展开 */
  defaultOpen?: boolean;
}

/** 输入框上方的「运行位置」：此计算机 / 远程设备 / 添加设备… / 管理设备 */
export function DevicePicker(props: Props): React.JSX.Element {
  const store = useRemote();
  const hosts = props.hosts ?? store.hosts;
  const statuses = props.statuses ?? store.statuses;
  const { value, locked, localOnlyReason } = props;
  const [open, setOpen] = useState(!!props.defaultOpen);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  const remote = value !== LOCAL_HOST;
  const label = localOnlyReason ? '此计算机' : hostLabel(hosts, value);
  const st = connState(statuses[value]);
  const title = localOnlyReason
    ? localOnlyReason
    : locked
      ? `运行位置：${label}（对话开始后，运行位置固定）`
      : remote
        ? `运行位置：${label} · ${CONN_LABELS[st]}`
        : '运行位置：此计算机';

  const pick = (id: string): void => {
    setOpen(false);
    if (id === value) return;
    if (id === LOCAL_HOST || isConnected(statuses[id])) props.onSelect?.(id);
    else props.onConnect?.(id);
  };

  return (
    <div className="menu-anchor device-picker" ref={wrap}>
      <Chip
        icon={remote && !localOnlyReason ? 'server' : 'monitor'}
        caret={!locked}
        title={title}
        disabled={locked}
        aria-label={`运行位置：${label}`}
        className={remote && !localOnlyReason ? `is-remote is-${st}` : undefined}
        onClick={() => setOpen(!open)}
      >
        {label}
        {remote && !localOnlyReason && st !== 'connected' && (
          <span className="device-chip-dot">
            <StatusDot tone={CONN_TONES[st]} pulse={BUSY_STATES.has(st)} title={CONN_LABELS[st]} />
          </span>
        )}
      </Chip>
      {open && !locked && (
        <Menu width={300} className="device-menu">
          <MenuLabel>运行位置</MenuLabel>
          <MenuItem icon="monitor" checked={!remote || !!localOnlyReason} onClick={() => pick(LOCAL_HOST)}>
            此计算机
          </MenuItem>
          {localOnlyReason ? (
            <div className="device-menu-note">{localOnlyReason}</div>
          ) : (
            <>
              {visibleHosts(hosts).map((h) => {
                const s = connState(statuses[h.id]);
                return (
                  <button
                    key={h.id}
                    type="button"
                    role="menuitem"
                    className={`ui-menu-item device-item ${h.id === value ? 'is-checked' : ''}`}
                    title={`${h.target}${h.port ? `:${h.port}` : ''} · ${CONN_LABELS[s]}${statuses[h.id]?.state === 'error' && statuses[h.id]?.detail ? `：${statuses[h.id]!.detail}` : ''}`}
                    onClick={() => pick(h.id)}
                  >
                    <span className="ui-menu-icon">
                      <StatusDot tone={CONN_TONES[s]} pulse={BUSY_STATES.has(s)} />
                    </span>
                    <span className="ui-menu-text">{h.label}</span>
                    <span className="ui-menu-hint device-item-state">{s === 'connected' ? h.target : CONN_LABELS[s]}</span>
                    <span className="ui-menu-check">{h.id === value && <Icon name="check" size={14} />}</span>
                  </button>
                );
              })}
              <MenuSeparator />
              <MenuItem icon="plus" onClick={() => (setOpen(false), props.onAddDevice?.())}>
                添加设备…
              </MenuItem>
              <MenuItem icon="server" onClick={() => (setOpen(false), props.onManage?.())}>
                管理设备
              </MenuItem>
            </>
          )}
        </Menu>
      )}
    </div>
  );
}
