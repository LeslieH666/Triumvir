import { useEffect, useState } from 'react';
import { AGENT_LABELS, type AgentHealth } from '@shared/types';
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
    <section className="panel">
      <h3>
        Agent <button className="link" onClick={refresh}>刷新</button>
      </h3>
      {health.map((h) => {
        const ok = h.installed && h.loggedIn;
        return (
          <div key={h.id} className="agent-card">
            <div className="agent-row" title={h.detail}>
              <span className="agent-avatar-wrap">
                <AgentAvatar agent={h.id} />
                <span className={`dot ${ok ? 'ok' : 'bad'}`} />
              </span>
              <span className="agent-name">{AGENT_LABELS[h.id]}</span>
              <span className="muted">{h.label ?? (!h.installed ? '未安装' : !h.loggedIn ? '未登录' : '就绪')}</span>
            </div>
            <ModelRow agent={h.id} compact />
          </div>
        );
      })}
      <div className="muted small">共享上下文 MCP：{mcpUrl || '未启动'}</div>
    </section>
  );
}
