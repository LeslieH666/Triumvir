import { useEffect, useState } from 'react';
import { AGENT_LABELS, type AgentHealth } from '@shared/types';
import { Button, Card, Section, StatusDot } from '../ui';
import { AgentAvatar } from './AgentAvatar';
import { ModelRow } from './ModelPicker';

export function AgentPanel(): React.JSX.Element {
  const [health, setHealth] = useState<AgentHealth[]>([]);
  const [mcpUrl, setMcpUrl] = useState('');

  const refresh = (): void => {
    void window.hub.agentsHealth().then(setHealth);
  };

  useEffect(() => {
    refresh();
    void window.hub.appInfo().then((i) => setMcpUrl(i.mcpUrl));
  }, []);

  return (
    <Section
      title="Agent"
      action={
        <Button variant="link" onClick={refresh}>
          刷新
        </Button>
      }
    >
      {health.map((h) => {
        const ok = h.installed && h.loggedIn;
        return (
          <Card key={h.id} padding="sm" className="agent-card">
            <div className="agent-row" title={h.detail}>
              <span className="agent-avatar-wrap">
                <AgentAvatar agent={h.id} />
                <StatusDot tone={ok ? 'ok' : 'warn'} />
              </span>
              <span className="agent-name">{AGENT_LABELS[h.id]}</span>
              <span className="agent-state">{h.label ?? (!h.installed ? '未安装' : !h.loggedIn ? '未登录' : '就绪')}</span>
            </div>
            <ModelRow agent={h.id} compact />
          </Card>
        );
      })}
      <div className="agent-mcp" title="Agent 通过这个 MCP 地址读写共享上下文">共享上下文 MCP：{mcpUrl || '未启动'}</div>
    </Section>
  );
}
