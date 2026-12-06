import { useCallback, useEffect, useRef, useState } from 'react';
import { AGENT_LABELS, AVAILABILITY_LABELS, type AgentId, type RemoteCheck, type RemoteHost, type RemoteStatus } from '@shared/types';
import { Button, Dialog, Icon, type IconName } from '../ui';
import { applyStatus, useRemote } from '../remoteStore';
import { errText } from './RewindDialog';

export const CHECK_LABELS: Record<RemoteCheck['id'], string> = {
  ssh: 'SSH 连接',
  platform: '操作系统',
  node: 'Node.js 20 或更高版本',
  npm: 'npm',
  disk: '磁盘空间',
  deploy: '部署远程组件',
  claude: 'Claude 登录状态',
  codex: 'Codex 登录状态',
};

const STEPS = ['建立 SSH 连接', '核对主机指纹', '部署远程组件', '连接就绪'] as const;
const STEP_OF: Partial<Record<RemoteStatus['state'], number>> = { connecting: 0, 'needs-trust': 1, deploying: 2, connected: 3 };
const LOGIN_AGENTS: AgentId[] = ['claude', 'codex'];

/** 远程 Claude / Codex 未登录的成员（来自连接后的可用性或检测项） */
export function loginIssues(status: RemoteStatus | null, checks: RemoteCheck[] | null): AgentId[] {
  const fromAvail = LOGIN_AGENTS.filter((a) => status?.availability?.[a]?.state === 'not-logged-in');
  const fromChecks = LOGIN_AGENTS.filter((a) => checks?.some((c) => c.id === a && !c.ok));
  return [...new Set([...fromAvail, ...fromChecks])];
}

/** 连接向导：调用 remoteConnect，跟随状态推送显示步骤；首次连接确认指纹；失败时逐项检测 */
export function ConnectWizard({
  hostId,
  onClose,
  onConnected,
}: {
  hostId: string;
  onClose(): void;
  /** 连接成功后用户点击「完成」 */
  onConnected(hostId: string): void;
}): React.JSX.Element {
  const { hosts } = useRemote();
  const host = hosts.find((h) => h.id === hostId) ?? { id: hostId, label: hostId, target: hostId };
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<RemoteCheck[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [reached, setReached] = useState(0);
  const [trusting, setTrusting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const checkedFor = useRef(-1);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const update = useCallback(
    (s: RemoteStatus) => {
      if (s.hostId !== hostId || !alive.current) return;
      applyStatus(s);
      setStatus(s);
      const step = STEP_OF[s.state];
      if (step !== undefined) setReached((r) => Math.max(r, step));
    },
    [hostId],
  );

  const runChecks = useCallback(
    (forAttempt: number) => {
      if (checkedFor.current === forAttempt) return;
      checkedFor.current = forAttempt;
      setChecking(true);
      window.hub.remoteCheck(hostId).then(
        (list) => alive.current && (setChecks(list), setChecking(false)),
        (e: unknown) => alive.current && (setChecks([{ id: 'ssh', ok: false, detail: errText(e) }]), setChecking(false)),
      );
    },
    [hostId],
  );

  useEffect(() => window.hub.onRemoteStatus(update), [update]);

  useEffect(() => {
    setError(null);
    setChecks(null);
    setReached(0);
    setStatus({ hostId, state: 'connecting' });
    window.hub.remoteConnect(hostId).then(update, (e: unknown) => {
      if (!alive.current) return;
      setError(errText(e));
      runChecks(attempt);
    });
  }, [hostId, attempt, update, runChecks]);

  // 连接出错：自动逐项检测
  const state = status?.state;
  useEffect(() => {
    if (state === 'error') runChecks(attempt);
  }, [state, attempt, runChecks]);

  const trust = (): void => {
    const fp = status?.fingerprint ?? status?.detail;
    if (!fp) return;
    setTrusting(true);
    window.hub.remoteTrust(hostId, fp).then(
      (s) => (setTrusting(false), update(s)),
      (e: unknown) => alive.current && (setTrusting(false), setError(errText(e)), runChecks(attempt)),
    );
  };

  const cancel = (): void => {
    if (state && state !== 'connected' && state !== 'disconnected') void window.hub.remoteDisconnect(hostId).catch(() => undefined);
    onClose();
  };

  return (
    <ConnectWizardView
      host={host}
      status={status}
      error={error}
      checks={checks}
      checking={checking}
      reached={reached}
      trusting={trusting}
      onTrust={trust}
      onRetry={() => setAttempt((n) => n + 1)}
      onOpenTerminal={() => void window.hub.remoteOpenTerminal(hostId).catch((e: unknown) => setError(errText(e)))}
      onCancel={cancel}
      onDone={() => onConnected(hostId)}
    />
  );
}

/** 纯展示部分（组件库与测试直接使用） */
export function ConnectWizardView({
  host,
  status,
  error,
  checks,
  checking,
  reached = 0,
  trusting,
  onTrust,
  onRetry,
  onOpenTerminal,
  onCancel,
  onDone,
  inline,
}: {
  host: Pick<RemoteHost, 'label' | 'target'> & { port?: number };
  status: RemoteStatus | null;
  error?: string | null;
  checks?: RemoteCheck[] | null;
  checking?: boolean;
  /** 已到达的最远步骤（出错时据此标出失败的步骤） */
  reached?: number;
  trusting?: boolean;
  onTrust(): void;
  onRetry(): void;
  onOpenTerminal(): void;
  onCancel(): void;
  onDone(): void;
  inline?: boolean;
}): React.JSX.Element {
  const state = status?.state ?? 'connecting';
  const failed = state === 'error' || !!error;
  const connected = state === 'connected' && !error;
  // 后端在信任 / 部署后会再进入 connecting（建立通道），步骤不倒退
  const current = failed ? reached : Math.max(reached, STEP_OF[state] ?? 0);
  const logins = loginIssues(status, checks ?? null);
  const fingerprint = status?.fingerprint ?? (state === 'needs-trust' ? status?.detail : undefined);

  const stepIcon = (i: number): { icon: IconName | null; cls: string } => {
    if (connected || i < current) return { icon: 'check', cls: 'is-done' };
    if (i === current) return failed ? { icon: 'x', cls: 'is-failed' } : { icon: null, cls: 'is-active' };
    return { icon: null, cls: 'is-todo' };
  };

  return (
    <Dialog
      inline={inline}
      title={`连接 ${host.label}`}
      onClose={onCancel}
      width={520}
      className="connect-wizard"
      footer={
        connected ? (
          <Button variant="primary" icon="check" onClick={onDone}>
            完成
          </Button>
        ) : state === 'needs-trust' && !failed ? (
          <>
            <Button onClick={onCancel}>取消</Button>
            <Button variant="primary" icon="shieldCheck" disabled={trusting || !fingerprint} onClick={onTrust}>
              {trusting ? '正在确认…' : '信任并继续'}
            </Button>
          </>
        ) : failed ? (
          <>
            <Button onClick={onCancel}>关闭</Button>
            <Button variant="primary" icon="rotate" onClick={onRetry}>
              重试
            </Button>
          </>
        ) : (
          <Button onClick={onCancel}>取消</Button>
        )
      }
    >
      <div className="connect-target muted small">
        <Icon name="server" size={13} /> {host.target}
        {host.port ? `:${host.port}` : ''} · 使用 SSH 密钥或 ssh-agent 登录
      </div>
      <ol className="connect-steps">
        {STEPS.map((label, i) => {
          const s = stepIcon(i);
          return (
            <li key={label} className={`connect-step ${s.cls}`} aria-current={i === current && !connected ? 'step' : undefined}>
              <span className="connect-step-mark">{s.icon ? <Icon name={s.icon} size={11} /> : i + 1}</span>
              <span className="connect-step-label">{label}</span>
              {i === current && !failed && !connected && state !== 'needs-trust' && status?.detail && (
                <span className="connect-step-detail muted small">{status.detail}</span>
              )}
            </li>
          );
        })}
      </ol>

      {state === 'deploying' && !failed && (
        <div className="connect-progress" role="status">
          <span className="connect-progress-bar" />
          <span className="muted small">首次连接需要安装远程运行组件，请稍候。</span>
        </div>
      )}

      {state === 'connecting' && !failed && reached === 0 && (
        <div className="muted small" role="status">
          {status?.detail ?? '正在通过 SSH 连接…'}
        </div>
      )}

      {state === 'needs-trust' && !failed && (
        <div className="connect-trust">
          <div className="connect-trust-title">
            <Icon name="key" size={14} /> 首次连接这台设备，请核对 SSH 主机指纹
          </div>
          <code className="connect-fingerprint">{fingerprint ?? '（未取得指纹）'}</code>
          <div className="muted small">
            请通过可信渠道获取设备的 SSH 主机指纹，核对一致后再继续。可在设备上运行 <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>
            （Windows：<code>ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub</code>）查看指纹。确认后，主机公钥将保存到此计算机的 known_hosts。
          </div>
        </div>
      )}

      {failed && (
        <div className="connect-failed" role="alert">
          <div className="connect-failed-title">
            <Icon name="alert" size={14} /> 连接失败{error || status?.detail ? `：${error ?? status?.detail}` : ''}
          </div>
          {checking && <div className="muted small">正在检查连接和远程环境…</div>}
          {checks && checks.length > 0 && (
            <ul className="connect-checks">
              {checks.map((c) => (
                <li key={c.id} className={`connect-check ${c.ok ? 'is-ok' : 'is-fail'}`}>
                  <span className="connect-check-mark">
                    <Icon name={c.ok ? 'check' : 'x'} size={12} />
                  </span>
                  <span className="connect-check-label">{CHECK_LABELS[c.id] ?? c.id}</span>
                  <span className="connect-check-detail">{c.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {connected && (
        <div className="connect-done">
          <Icon name="check" size={14} /> 已连接{status?.platform ? ` · ${PLATFORM_LABEL[status.platform]}` : ''}
          {status?.hostVersion ? ` · triumvir-host ${status.hostVersion}` : ''}
          {status?.availability && (
            <div className="muted small">
              {(['claude', 'codex', 'antigravity'] as AgentId[])
                .map((a) => `${AGENT_LABELS[a]} ${status.availability![a] ? AVAILABILITY_LABELS[status.availability![a].state] : '未知'}`)
                .join(' · ')}
              {status.availability.antigravity?.state !== 'ready' && '（分工会自动跳过不可用的成员）'}
            </div>
          )}
        </div>
      )}

      {logins.length > 0 && (
        <div className="connect-login">
          <div>
            请在 SSH 终端检查 {logins.map((a) => AGENT_LABELS[a]).join('、')} 的登录状态。需要登录时，运行{' '}
            {logins.map((a, i) => (
              <span key={a}>
                {i > 0 && '、'}
                <code>{a === 'claude' ? 'claude auth login' : 'codex login'}</code>
              </span>
            ))}{' '}
            完成登录。
          </div>
          <Button size="sm" variant="soft" icon="terminal" onClick={onOpenTerminal}>
            打开 SSH 终端
          </Button>
        </div>
      )}
    </Dialog>
  );
}

const PLATFORM_LABEL = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' } as const;
