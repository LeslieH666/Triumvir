import { useEffect, useState } from 'react';
import { AGENT_LABELS, type AgentHealth } from '@shared/types';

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
          <div key={h.id} className="agent-row" title={h.detail}>
            <span className={`dot ${ok ? 'ok' : 'bad'}`} />
            <span className="agent-name">{AGENT_LABELS[h.id]}</span>
            <span className="muted">{!h.installed ? '未安装' : !h.loggedIn ? '未登录' : '就绪'}</span>
          </div>
        );
      })}
      <div className="muted small">共享上下文 MCP：{mcpUrl || '未启动'}</div>
    </section>
  );
}
