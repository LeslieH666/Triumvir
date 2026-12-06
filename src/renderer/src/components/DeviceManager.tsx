import { useEffect, useState } from 'react';
import type { RemoteCheck, RemoteHost, RemoteHostUsage, RemoteStatus } from '@shared/types';
import { Button, Dialog, Pill, StatusDot } from '../ui';
import { CONN_LABELS, CONN_TONES, applyStatus, connState, refreshHosts, refreshStatuses, useRemote, visibleHosts } from '../remoteStore';
import { CopyButton } from './CopyButton';
import { parseTarget } from './Devices';
import { errText } from './RewindDialog';

const PLATFORM_LABELS = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' } as const;
const BUSY = new Set(['connecting', 'deploying', 'reconnecting', 'needs-trust']);

type Confirm = 'uninstall' | 'remove' | 'hide' | null;

interface Props {
  onClose(): void;
  /** 打开连接向导 */
  onConnect(hostId: string): void;
  onAdd(): void;
  /** 打开时选中的设备 */
  initialHost?: string;
  /** 组件库 / 测试：覆盖存储中的数据 */
  hosts?: RemoteHost[];
  statuses?: Record<string, RemoteStatus>;
  /** 组件库：不调用 remoteUsage，直接显示 */
  usage?: Record<string, RemoteHostUsage>;
  inline?: boolean;
}

export function formatTime(ms: number | undefined): string {
  if (!ms) return '从未连接';
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 设备管理：左侧设备列表，右侧详情（改名、地址、指纹、使用情况、检测、终端、卸载、删除 / 隐藏） */
export function DeviceManager(props: Props): React.JSX.Element {
  const store = useRemote();
  const hosts = props.hosts ?? store.hosts;
  const statuses = props.statuses ?? store.statuses;
  const shown = visibleHosts(hosts);
  const hidden = hosts.filter((h) => h.hidden);
  const [selected, setSelected] = useState<string | undefined>(props.initialHost ?? shown[0]?.id);
  const [showHidden, setShowHidden] = useState(false);

  // 选中的设备被删除 / 隐藏后，改选第一个可见设备
  const host = hosts.find((h) => h.id === selected) ?? shown[0];
  useEffect(() => {
    if (host && host.id !== selected) setSelected(host.id);
  }, [host, selected]);

  const itemOf = (h: RemoteHost): React.JSX.Element => {
    const s = connState(statuses[h.id]);
    return (
      <button
        key={h.id}
        type="button"
        className={`dm-item ${h.id === host?.id ? 'is-selected' : ''} ${h.hidden ? 'is-hidden' : ''}`}
        aria-current={h.id === host?.id ? 'true' : undefined}
        onClick={() => setSelected(h.id)}
      >
        <StatusDot tone={CONN_TONES[s]} pulse={BUSY.has(s)} title={CONN_LABELS[s]} />
        <span className="dm-item-text">
          <span className="dm-item-name">{h.label}</span>
          <span className="dm-item-meta">{h.hidden ? '已隐藏' : CONN_LABELS[s]}</span>
        </span>
      </button>
    );
  };

  return (
    <Dialog inline={props.inline} title="设备管理" onClose={props.onClose} width={720} className="device-manager">
      <div className="dm-layout">
        <nav className="dm-list" aria-label="设备列表">
          {shown.length === 0 && <div className="muted small dm-list-empty">还没有远程设备</div>}
          {shown.map(itemOf)}
          <Button size="sm" variant="ghost" icon="plus" className="dm-add" onClick={props.onAdd}>
            添加设备
          </Button>
          {hidden.length > 0 && (
            <div className="dm-hidden">
              <button type="button" className="dm-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
                {showHidden ? '收起已隐藏的设备' : `显示已隐藏的设备（${hidden.length}）`}
              </button>
              {showHidden && hidden.map(itemOf)}
            </div>
          )}
        </nav>
        <div className="dm-detail">
          {host ? (
            <DeviceDetail
              key={host.id}
              host={host}
              status={statuses[host.id]}
              usage={props.usage?.[host.id]}
              demo={!!props.usage}
              onConnect={props.onConnect}
            />
          ) : (
            <div className="muted small dm-empty">可手动添加设备，或在 ~/.ssh/config 中配置设备别名。</div>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function DeviceDetail({
  host,
  status,
  usage: usageProp,
  demo,
  onConnect,
}: {
  host: RemoteHost;
  status: RemoteStatus | undefined;
  usage?: RemoteHostUsage;
  demo: boolean;
  onConnect(hostId: string): void;
}): React.JSX.Element {
  const s = connState(status);
  const busy = BUSY.has(s);
  const manual = host.source === 'manual';
  const [label, setLabel] = useState(host.label);
  const [target, setTarget] = useState(host.target);
  const [port, setPort] = useState(host.port ? String(host.port) : '');
  const [usage, setUsage] = useState<RemoteHostUsage | null>(usageProp ?? null);
  const [checks, setChecks] = useState<RemoteCheck[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const loadUsage = (): void => {
    if (demo) return;
    const fn = window.hub?.remoteUsage;
    if (typeof fn !== 'function') return;
    fn(host.id).then(setUsage, () => setUsage(null));
  };
  useEffect(loadUsage, [host.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setWorking(true);
    setError(null);
    setNote(null);
    try {
      await fn();
      if (done) setNote(done);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setWorking(false);
    }
  };

  const labelDirty = label.trim() !== host.label;
  const addrDirty = manual && (target.trim() !== host.target || port.trim() !== (host.port ? String(host.port) : ''));

  const saveLabel = (): void => {
    const v = label.trim();
    if (!v) return setError('名称不能为空');
    void run(async () => {
      await window.hub.remoteUpdateHost(host.id, { label: v });
      await refreshHosts();
    }, '已保存名称');
  };
  const saveAddr = (): void => {
    const parsed = parseTarget(target, port);
    if ('error' in parsed) return setError(parsed.error);
    void run(async () => {
      await window.hub.remoteUpdateHost(host.id, { target: parsed.target, port: parsed.port ?? null });
      await refreshHosts();
      await refreshStatuses();
    }, '已保存连接设置');
  };
  const disconnect = (): void => {
    void run(async () => {
      await window.hub.remoteDisconnect(host.id);
      applyStatus({ hostId: host.id, state: 'disconnected' });
    });
  };
  const check = (): void => {
    setChecking(true);
    setError(null);
    window.hub.remoteCheck(host.id).then(
      (r) => (setChecks(r), setChecking(false)),
      (e: unknown) => (setError(errText(e)), setChecking(false)),
    );
  };
  const terminal = (): void => {
    setError(null);
    window.hub.remoteOpenTerminal(host.id).catch((e: unknown) => setError(errText(e)));
  };
  const uninstall = (): void => {
    setConfirm(null);
    void run(async () => {
      await window.hub.remoteUninstall(host.id);
      applyStatus({ hostId: host.id, state: 'disconnected' });
      await refreshHosts();
      loadUsage();
    }, '已卸载远程组件。下次连接时会重新部署。');
  };
  const remove = (): void => {
    setConfirm(null);
    void run(async () => {
      await window.hub.remoteRemoveHost(host.id);
      await refreshHosts();
    });
  };
  const setHidden = (v: boolean): void => {
    setConfirm(null);
    void run(async () => {
      await window.hub.remoteSetHidden(host.id, v);
      if (v) applyStatus({ hostId: host.id, state: 'disconnected' });
      await refreshHosts();
    }, v ? undefined : '已取消隐藏');
  };

  const platform = status?.platform ?? host.platform;
  const version = status?.hostVersion ?? host.hostVersion;
  const fingerprint = status?.fingerprint ?? host.fingerprint;
  const runs = usage?.runs ?? 0;
  const active = usage?.activeRuns ?? 0;

  return (
    <div className="dm-detail-body">
      <div className="dm-head">
        <StatusDot tone={CONN_TONES[s]} pulse={busy} title={CONN_LABELS[s]} />
        <span className="dm-head-name" title={host.label}>
          {host.label}
        </span>
        <Pill className="device-source">{manual ? '手动添加' : 'SSH 配置'}</Pill>
        {host.hidden && <Pill tone="warn">已隐藏</Pill>}
        <span className="dm-head-state">{CONN_LABELS[s]}</span>
        {s === 'connected' || s === 'reconnecting' ? (
          <Button size="sm" variant="ghost" disabled={working} onClick={disconnect}>
            断开
          </Button>
        ) : (
          <Button size="sm" variant="soft" disabled={busy || working || host.hidden} onClick={() => onConnect(host.id)}>
            {s === 'error' ? '重新连接' : '连接'}
          </Button>
        )}
      </div>
      {s === 'error' && status?.detail && <div className="device-why small">{status.detail}</div>}

      <div className="dm-section">
        <label className="dm-label" htmlFor="dm-name">
          名称
        </label>
        <div className="dm-inline">
          <input id="dm-name" value={label} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && labelDirty && saveLabel()} />
          {labelDirty && (
            <Button size="sm" variant="soft" disabled={working} onClick={saveLabel}>
              保存
            </Button>
          )}
        </div>
      </div>

      <div className="dm-section">
        <span className="dm-label">SSH 地址</span>
        {manual ? (
          <>
            <div className="dm-inline dm-addr">
              <input aria-label="SSH 地址" value={target} placeholder="me@192.168.1.20" onChange={(e) => setTarget(e.target.value)} />
              <input aria-label="端口" className="dm-port" value={port} inputMode="numeric" placeholder="22" onChange={(e) => setPort(e.target.value)} />
              {addrDirty && (
                <Button size="sm" variant="soft" disabled={working || !target.trim()} onClick={saveAddr}>
                  保存
                </Button>
              )}
            </div>
            {addrDirty && <div className="muted small">修改地址或端口会断开当前连接。</div>}
          </>
        ) : (
          <>
            <div className="dm-readonly" aria-label="SSH 地址（只读）">
              {host.target}
              {host.port ? `:${host.port}` : ''}
            </div>
            <div className="muted small">来自 SSH 配置，请在 ~/.ssh/config 中修改</div>
          </>
        )}
      </div>

      <dl className="dm-info">
        <dt>平台</dt>
        <dd>{platform ? PLATFORM_LABELS[platform] : '未知'}</dd>
        <dt>远程组件版本</dt>
        <dd>{version ?? '未安装或未知'}</dd>
        <dt>主机指纹</dt>
        <dd className="dm-fp">
          {fingerprint ? (
            <>
              <code>{fingerprint}</code>
              <CopyButton text={fingerprint} />
            </>
          ) : (
            '未记录'
          )}
        </dd>
        <dt>最近连接</dt>
        <dd>{formatTime(host.lastConnectedAt)}</dd>
        <dt>使用情况</dt>
        <dd>
          {usage ? (
            <>
              {runs} 个对话{active > 0 ? `，${active} 个正在运行` : ''}
              {usage.workspaces.length > 0 && (
                <ul className="dm-workspaces">
                  {usage.workspaces.map((w) => (
                    <li key={w} title={w}>
                      {w}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            '—'
          )}
        </dd>
      </dl>

      <div className="dm-actions">
        <Button size="sm" variant="secondary" icon="search" disabled={checking || host.hidden} onClick={check}>
          {checking ? '正在检测…' : '检测'}
        </Button>
        <Button size="sm" variant="secondary" icon="terminal" disabled={host.hidden} onClick={terminal}>
          打开 SSH 终端
        </Button>
      </div>
      {checks && (
        <ul className="dm-checks">
          {checks.map((c) => (
            <li key={c.id} className={c.ok ? 'is-ok' : 'is-fail'}>
              <StatusDot tone={c.ok ? 'ok' : 'danger'} />
              <span>{c.detail}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="dm-danger">
        <div className="dm-actions">
          <Button size="sm" variant="ghost" disabled={working || active > 0} title={active > 0 ? `该设备上有 ${active} 个对话正在运行，请先停止` : undefined} onClick={() => setConfirm('uninstall')}>
            卸载远程组件
          </Button>
          {manual ? (
            <Button size="sm" variant="danger" icon="trash" disabled={working} onClick={() => setConfirm('remove')}>
              删除设备
            </Button>
          ) : host.hidden ? (
            <Button size="sm" variant="soft" disabled={working} onClick={() => setHidden(false)}>
              取消隐藏
            </Button>
          ) : (
            <Button size="sm" variant="ghost" disabled={working} onClick={() => setConfirm('hide')}>
              隐藏
            </Button>
          )}
        </div>
        {confirm && (
          <div className="dm-confirm small" role="alertdialog" aria-label="确认操作">
            <div>
              {confirm === 'uninstall' && (
                <>卸载「{host.label}」上的远程组件会停止组件并删除安装目录。下次连接时会重新部署。</>
              )}
              {confirm === 'remove' && <>从设备列表中删除「{host.label}」？</>}
              {confirm === 'hide' && <>从设备列表中隐藏「{host.label}」？可在「显示已隐藏的设备」中恢复。</>}
              {confirm === 'remove' && runs > 0 && (
                <div className="dm-confirm-warn">此设备关联 {runs} 个对话。删除后，要打开这些对话需重新添加同名设备。</div>
              )}
              {confirm === 'hide' && runs > 0 && (
                <div className="dm-confirm-warn">此设备关联 {runs} 个对话。取消隐藏后，可重新连接设备并打开这些对话。</div>
              )}
            </div>
            <div className="dm-confirm-btns">
              <Button
                size="sm"
                variant="danger"
                onClick={confirm === 'uninstall' ? uninstall : confirm === 'remove' ? remove : () => setHidden(true)}
              >
                {confirm === 'uninstall' ? '卸载' : confirm === 'remove' ? '删除' : '隐藏'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                取消
              </Button>
            </div>
          </div>
        )}
      </div>

      {working && <div className="muted small">正在处理…</div>}
      {note && !error && <div className="muted small dm-note">{note}</div>}
      {error && (
        <div className="device-why small" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
