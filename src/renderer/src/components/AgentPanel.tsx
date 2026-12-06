import { useEffect, useRef, useState } from 'react';
import { AGENT_LABELS, type AgentAvailability, type AgentHealth, type AgentId, type CliPathSettings } from '@shared/types';
import { Button, Card, Section, StatusDot } from '../ui';
import { AgentAvatar } from './AgentAvatar';
import { ModelRow } from './ModelPicker';
import { QuotaMeter } from './QuotaMeter';
import { refreshQuota } from '../quotaStore';
import { refreshModels } from '../agentStore';
import { availabilityShort, launchAgent, refreshAvailability, useAvailability } from '../availabilityStore';
import { CONN_LABELS, connState, hostLabel, useRemote } from '../remoteStore';
import { LOCAL_HOST } from '../workspaceUri';
import { CopyButton, maskMcpUrl } from './CopyButton';
import { CliSetup } from './CliSetup';
import { isCliAgent } from '../cliApi';

const AGENT_ORDER: AgentId[] = ['claude', 'codex', 'antigravity'];

export function AgentPanel(): React.JSX.Element {
  // null：尚未读到（加载中或失败）；失败时不保留旧数据，避免显示过时状态
  const [health, setHealth] = useState<AgentHealth[] | null>(null);
  const [healthError, setHealthError] = useState(false);
  const healthSeq = useRef(0);
  const [mcpUrl, setMcpUrl] = useState('');
  const [cliPaths, setCliPaths] = useState<CliPathSettings>({});
  const { map, launching } = useAvailability();
  const [launchError, setLaunchError] = useState<string | null>(null);
  // 运行位置为远程设备时，状态与额度来自该设备（§9）
  const { location, hosts, statuses } = useRemote();
  const remote = location !== LOCAL_HOST;
  const remoteState = connState(statuses[location]);

  /** 本机健康状态；只采用最后一次请求的结果 */
  const refreshLocal = (): void => {
    const seq = ++healthSeq.current;
    setHealthError(false);
    void window.hub.agentsHealth().then(
      (h) => {
        if (seq !== healthSeq.current) return;
        setHealth(h);
      },
      () => {
        if (seq !== healthSeq.current) return;
        setHealth(null);
        setHealthError(true);
      },
    );
    void window.hub.getCliPaths().then(setCliPaths, () => undefined);
  };
  // 手动刷新时连同额度一起强制重查；首次加载由额度存储自行完成。远程位置不探测本机
  const refreshAll = (): void => {
    if (!remote) refreshLocal();
    void refreshQuota();
    void refreshAvailability();
  };
  // 路径改动后本机 CLI 变了：状态、额度、可用性和模型列表都要重新读取
  const onCliChanged = (): void => {
    refreshAll();
    void refreshModels();
  };

  useEffect(() => {
    void window.hub.appInfo().then((i) => setMcpUrl(i.mcpUrl));
  }, []);
  // 首次加载、以及从远程切回本机时读取本机状态；远程位置不探测本机
  useEffect(() => {
    if (!remote) refreshLocal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote]);

  // 远程：按该设备的可用性列出（后端没有远程的版本 / 路径信息）；本机：按本机健康列表
  const rows: Row[] = remote
    ? AGENT_ORDER.map((id) => ({ id, avail: map?.[id] }))
    : (health ?? []).map((h) => ({ id: h.id, h, avail: map?.[h.id] }));

  return (
    <Section
      title={remote ? `Agent · ${hostLabel(hosts, location)}` : 'Agent'}
      action={
        <Button variant="link" onClick={refreshAll}>
          刷新
        </Button>
      }
    >
      {remote && (
        <div className="agent-remote-note muted small">
          {remoteState === 'connected'
            ? `显示 ${hostLabel(hosts, location)} 上的登录状态与额度（远程设备使用它自己的登录）。`
            : `${hostLabel(hosts, location)}${CONN_LABELS[remoteState]}，暂时无法读取远程的状态与额度。`}
        </div>
      )}
      {!remote && healthError && (
        <div className="agent-load-error small" role="alert">
          <span>状态获取失败。</span>
          <Button variant="link" onClick={refreshAll}>
            重试
          </Button>
        </div>
      )}
      {!remote && !health && !healthError && <div className="agent-why small">正在检测…</div>}
      {rows.map(({ id, h, avail }) => {
        const ok = remote ? avail?.state === 'ready' : avail ? avail.state === 'ready' : !!h && h.installed && h.loggedIn;
        // 本机 CLI 的路径设置只作用于本机；远程设备使用它自己的 CLI，不显示本机的安装引导
        const cli = !remote && h && isCliAgent(id) ? id : null;
        const missing = cli !== null && !h?.installed;
        return (
          <Card key={id} padding="sm" className={`agent-card ${ok ? '' : 'is-unavailable'}`}>
            <div className="agent-row" title={avail?.detail ?? h?.detail}>
              <span className="agent-avatar-wrap">
                <AgentAvatar agent={id} />
                <StatusDot tone={ok ? 'ok' : 'warn'} />
              </span>
              <span className="agent-name">{AGENT_LABELS[id]}</span>
              <span className="agent-state">{stateText(avail, h, remote)}</span>
              {avail?.canLaunch && avail.state === 'not-running' && (
                <Button
                  size="sm"
                  variant="soft"
                  disabled={launching !== null}
                  onClick={() => {
                    setLaunchError(null);
                    void launchAgent(id).catch((err: unknown) => setLaunchError(err instanceof Error ? err.message : String(err)));
                  }}
                >
                  {launching === id ? '启动中…' : '启动'}
                </Button>
              )}
            </div>
            {!missing && avail && avail.state !== 'ready' && avail.detail && <div className="agent-why small">{avail.detail}</div>}
            {cli && h && <CliSetup health={h} agent={cli} customPath={cliPaths[cli]} onChanged={onCliChanged} />}
            {!missing && <ModelRow agent={id} compact />}
            {!missing && <QuotaMeter agent={id} />}
          </Card>
        );
      })}
      {launchError && <div className="agent-why small">启动失败。请手动打开应用后刷新（{launchError}）</div>}
      <McpAddress url={mcpUrl} />
    </Section>
  );
}

interface Row {
  id: AgentId;
  h?: AgentHealth;
  avail?: AgentAvailability;
}

/** 卡片右侧的状态文字；远程只看该设备的可用性，不回退到本机的健康状态 */
export function stateText(avail: AgentAvailability | undefined, h: AgentHealth | undefined, remote: boolean): string {
  if (avail && avail.state !== 'ready') return availabilityShort(avail);
  if (remote) return avail ? '就绪' : '未知';
  if (!h) return '未知';
  return h.label ?? (!h.installed ? '未安装' : !h.loggedIn ? '未登录' : '就绪');
}

/** 共享上下文 MCP 地址：地址含主 token，只显示主机:端口与打码的 token，完整地址通过复制获取 */
export function McpAddress({ url }: { url: string }): React.JSX.Element {
  return (
    <div className="agent-mcp" title="成员用此 MCP 地址访问共享上下文（地址含访问凭证，已打码）">
      <div className="agent-mcp-head">
        <span className="agent-mcp-label">共享上下文 MCP</span>
        {url && <CopyButton text={url} label="复制完整地址" className="agent-mcp-copy" />}
      </div>
      <code className="agent-mcp-url">{url ? maskMcpUrl(url) : '未启动'}</code>
    </div>
  );
}
