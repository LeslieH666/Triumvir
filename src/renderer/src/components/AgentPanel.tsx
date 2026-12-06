import { useEffect, useState } from 'react';
import { AGENT_LABELS, type AgentHealth } from '@shared/types';
import { Button, Card, Section, StatusDot } from '../ui';
import { AgentAvatar } from './AgentAvatar';
import { ModelRow } from './ModelPicker';
import { QuotaMeter } from './QuotaMeter';
import { refreshQuota } from '../quotaStore';
import { availabilityShort, launchAgent, refreshAvailability, useAvailability } from '../availabilityStore';
import { CONN_LABELS, connState, hostLabel, useRemote } from '../remoteStore';
import { LOCAL_HOST } from '../workspaceUri';
import { CopyButton, maskMcpUrl } from './CopyButton';

export function AgentPanel(): React.JSX.Element {
  const [health, setHealth] = useState<AgentHealth[]>([]);
  const [mcpUrl, setMcpUrl] = useState('');
  const { map, launching } = useAvailability();
  const [launchError, setLaunchError] = useState<string | null>(null);
  // 运行位置为远程设备时，状态与额度来自该设备（§9）
  const { location, hosts, statuses } = useRemote();
  const remote = location !== LOCAL_HOST;
  const remoteState = connState(statuses[location]);

  const refresh = (): void => {
    void window.hub.agentsHealth().then(setHealth);
  };
  // 手动刷新时连同额度一起强制重查；首次加载由额度存储自行完成
  const refreshAll = (): void => {
    refresh();
    void refreshQuota();
    void refreshAvailability();
  };

  useEffect(() => {
    refresh();
    void window.hub.appInfo().then((i) => setMcpUrl(i.mcpUrl));
  }, []);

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
      {health.map((h) => {
        const avail = map?.[h.id];
        const ok = avail ? avail.state === 'ready' : remote ? false : h.installed && h.loggedIn;
        return (
          <Card key={h.id} padding="sm" className={`agent-card ${ok ? '' : 'is-unavailable'}`}>
            <div className="agent-row" title={avail?.detail ?? h.detail}>
              <span className="agent-avatar-wrap">
                <AgentAvatar agent={h.id} />
                <StatusDot tone={ok ? 'ok' : 'warn'} />
              </span>
              <span className="agent-name">{AGENT_LABELS[h.id]}</span>
              <span className="agent-state">
                {avail && avail.state !== 'ready'
                  ? availabilityShort(avail)
                  : remote && !avail
                    ? '未知'
                    : (h.label ?? (!h.installed ? '未安装' : !h.loggedIn ? '未登录' : '就绪'))}
              </span>
              {avail?.canLaunch && avail.state === 'not-running' && (
                <Button
                  size="sm"
                  variant="soft"
                  disabled={launching !== null}
                  onClick={() => {
                    setLaunchError(null);
                    void launchAgent(h.id).catch((err: unknown) => setLaunchError(err instanceof Error ? err.message : String(err)));
                  }}
                >
                  {launching === h.id ? '启动中…' : '启动'}
                </Button>
              )}
            </div>
            {avail && avail.state !== 'ready' && avail.detail && <div className="agent-why small">{avail.detail}</div>}
            <ModelRow agent={h.id} compact />
            <QuotaMeter agent={h.id} />
          </Card>
        );
      })}
      {launchError && <div className="agent-why small">启动失败。请手动打开应用后刷新（{launchError}）</div>}
      <McpAddress url={mcpUrl} />
    </Section>
  );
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
