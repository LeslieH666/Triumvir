import { useEffect, useRef } from 'react';
import type { AgentEvent } from '@shared/types';

export interface LogLine {
  ts: number;
  nodeId: string;
  event: AgentEvent;
}

export function RunLog({ logs, titleOf }: { logs: LogLine[]; titleOf(id: string): string }): React.JSX.Element {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [logs]);

  return (
    <section className="panel runlog">
      <h3>运行日志</h3>
      <div className="runlog-body">
        {logs.length === 0 && <div className="muted">尚未运行。</div>}
        {logs.map((l, i) => (
          <div key={i} className={`log log-${l.event.kind}`}>
            {l.nodeId && <span className="log-node">[{titleOf(l.nodeId)}]</span>} {render(l.event)}
          </div>
        ))}
        <div ref={end} />
      </div>
    </section>
  );
}

function render(e: AgentEvent): string {
  switch (e.kind) {
    case 'session':
      return `会话 ${e.sessionId}`;
    case 'text':
      return e.text;
    case 'tool':
      return `🔧 ${e.name}${e.detail ? ` ${e.detail}` : ''}`;
    case 'status':
      return e.text;
    case 'error':
      return `⚠️ ${e.text}`;
    case 'done':
      return '✔ 节点完成';
  }
}
