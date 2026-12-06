import { useState } from 'react';
import type { RemoteHost, RemoteStatus } from '@shared/types';
import { Button, Card, Dialog, Field, IconButton, Pill, Section, StatusDot } from '../ui';
import { CONN_LABELS, CONN_TONES, applyStatus, connState, refreshHosts, useRemote, visibleHosts } from '../remoteStore';
import { errText } from './RewindDialog';

/** 解析“user@host”“host:port”“ssh 别名”，端口优先取单独填写的值 */
export function parseTarget(raw: string, portText: string): { target: string; port?: number } | { error: string } {
  let target = raw.trim();
  if (!target) return { error: '请输入 SSH 主机地址或配置中的 Host 别名' };
  if (/\s/.test(target)) return { error: '地址含空格。请在 SSH 配置中为该设备设置 Host 别名，再填写别名。' };
  if (/^ssh:\/\//i.test(target)) target = target.replace(/^ssh:\/\//i, '');
  let port: number | undefined;
  const m = /^(.*[^:]):(\d+)$/.exec(target);
  if (m && !m[1].includes(']') && !m[1].includes(':')) {
    target = m[1];
    port = Number(m[2]);
  }
  if (portText.trim()) {
    const n = Number(portText.trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) return { error: '请输入 1–65535 之间的端口号' };
    port = n;
  }
  if (port !== undefined && (port < 1 || port > 65535)) return { error: '请输入 1–65535 之间的端口号' };
  return { target, port: port === 22 ? undefined : port };
}

/** 添加设备：名称、user@host 或 ssh 别名、端口。只支持密钥 / ssh-agent 登录，不保存密码 */
export function AddDeviceDialog({
  onClose,
  onAdded,
  inline,
}: {
  onClose(): void;
  /** 添加成功：通常接着打开连接向导 */
  onAdded?(host: RemoteHost): void;
  inline?: boolean;
}): React.JSX.Element {
  const [label, setLabel] = useState('');
  const [target, setTarget] = useState('');
  const [port, setPort] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (): Promise<void> => {
    const parsed = parseTarget(target, port);
    if ('error' in parsed) return setError(parsed.error);
    setSaving(true);
    setError(null);
    try {
      const host = await window.hub.remoteAddHost({ label: label.trim() || parsed.target, target: parsed.target, port: parsed.port });
      await refreshHosts();
      onAdded?.(host);
    } catch (e) {
      setError(errText(e));
      setSaving(false);
    }
  };

  return (
    <Dialog
      inline={inline}
      title="添加设备"
      onClose={onClose}
      width={460}
      className="add-device"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={saving || !target.trim()} onClick={() => void submit()}>
            {saving ? '正在添加…' : '添加并连接'}
          </Button>
        </>
      }
    >
      <form
        className="add-device-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="名称" hint="留空时使用 SSH 地址作为设备名称">
          <input value={label} placeholder="例如，公司开发机" onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Field label="SSH 地址" hint="填写 user@host、IP 地址或 ~/.ssh/config 中的 Host 别名。别名沿用 SSH 配置中的密钥和跳板机设置。">
          <input autoFocus value={target} placeholder="me@192.168.1.20" onChange={(e) => setTarget(e.target.value)} />
        </Field>
        <Field label="端口" hint="留空时沿用 SSH 配置，未配置时使用 22">
          <input value={port} inputMode="numeric" placeholder="22" onChange={(e) => setPort(e.target.value)} />
        </Field>
        <div className="add-device-note muted small">
          请先配置 SSH 密钥登录。连接未受信任的设备时，需要核对主机指纹。
        </div>
        {error && (
          <div className="add-device-error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** 配置页：设备管理（列表、状态、连接 / 断开、删除手动添加的设备） */
export function DevicePanel({
  onAdd,
  onConnect,
  onManage,
  hosts: hostsProp,
  statuses: statusesProp,
}: {
  onAdd(): void;
  /** 打开设备管理（hostId：直接选中该设备） */
  onManage?(hostId?: string): void;
  /** 打开连接向导 */
  onConnect(hostId: string): void;
  hosts?: RemoteHost[];
  statuses?: Record<string, RemoteStatus>;
}): React.JSX.Element {
  const store = useRemote();
  const hosts = visibleHosts(hostsProp ?? store.hosts);
  const statuses = statusesProp ?? store.statuses;
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const disconnect = (id: string): void => {
    setError(null);
    window.hub.remoteDisconnect(id).then(
      () => applyStatus({ hostId: id, state: 'disconnected' }),
      (e: unknown) => setError(errText(e)),
    );
  };
  const remove = (id: string): void => {
    setConfirmRemove(null);
    setError(null);
    window.hub.remoteRemoveHost(id).then(
      () => void refreshHosts(),
      (e: unknown) => setError(errText(e)),
    );
  };

  return (
    <Section
      title="远程设备"
      action={
        <span className="device-panel-actions">
          <Button variant="link" onClick={onAdd}>
            添加
          </Button>
          {onManage && (
            <Button variant="link" onClick={() => onManage()}>
              管理
            </Button>
          )}
        </span>
      }
      className="device-panel"
    >
      {hosts.length === 0 && (
        <div className="muted small device-empty">
          还没有远程设备。可手动添加，或在 ~/.ssh/config 中配置设备别名。
        </div>
      )}
      {hosts.map((h) => {
        const st = statuses[h.id];
        const s = connState(st);
        const busy = s === 'connecting' || s === 'deploying' || s === 'reconnecting' || s === 'needs-trust';
        return (
          <Card key={h.id} padding="sm" className={`device-card is-${s}`}>
            <div className="device-row">
              <StatusDot tone={CONN_TONES[s]} pulse={busy} title={CONN_LABELS[s]} />
              {onManage ? (
                <button type="button" className="device-name is-link" title={`管理「${h.label}」`} onClick={() => onManage(h.id)}>
                  {h.label}
                </button>
              ) : (
                <span className="device-name" title={h.label}>
                  {h.label}
                </span>
              )}
              {h.source === 'ssh-config' && <Pill className="device-source">SSH 配置</Pill>}
              <span className="device-state">{CONN_LABELS[s]}</span>
              {s === 'connected' || s === 'reconnecting' ? (
                <Button size="sm" variant="ghost" onClick={() => disconnect(h.id)}>
                  断开
                </Button>
              ) : (
                <Button size="sm" variant="soft" disabled={busy} onClick={() => onConnect(h.id)}>
                  {s === 'error' ? '重新连接' : '连接'}
                </Button>
              )}
              {h.source === 'manual' && (
                <IconButton size="sm" icon="trash" label={`删除设备「${h.label}」`} onClick={() => setConfirmRemove(h.id)} />
              )}
            </div>
            <div className="device-meta muted small">
              {h.target}
              {h.port ? `:${h.port}` : ''}
              {st?.platform ? ` · ${{ linux: 'Linux', darwin: 'macOS', win32: 'Windows' }[st.platform]}` : ''}
              {st?.hostVersion ? ` · 远程组件 ${st.hostVersion}` : ''}
            </div>
            {s === 'error' && st?.detail && <div className="device-why small">{st.detail}</div>}
            {confirmRemove === h.id && (
              <div className="device-confirm small">
                从设备列表中删除「{h.label}」？
                <Button size="sm" variant="danger" onClick={() => remove(h.id)}>
                  删除
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(null)}>
                  取消
                </Button>
              </div>
            )}
          </Card>
        );
      })}
      {error && <div className="device-why small">{error}</div>}
    </Section>
  );
}
