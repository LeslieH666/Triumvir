import type { AgentEvent, RunEvent } from '@shared/types';
import { Section } from '../ui';

/**
 * 右栏的紧凑日志视图。高度由外层的 Capped（align="end"）限制：折叠时停在最新一行，
 * 不再 scrollIntoView，避免新日志把整个右栏滚走。
 */
export function RunLog({ events, titleOf }: { events: RunEvent[]; titleOf(id: string): string }): React.JSX.Element {
  const lines = events.flatMap((ev) => {
    if (ev.type === 'node-event') {
      if (ev.event.kind === 'session') return [];
      return [{ node: ev.nodeId, cls: ev.event.kind, text: render(ev.event) }];
    }
    if (ev.type === 'user-message') return [{ node: ev.nodeId, cls: 'user', text: `你：${ev.text}` }];
    if (ev.type === 'run-finished')
      return [{ node: '', cls: 'status', text: ev.ok ? '✓ 运行完成' : `✕ 运行结束：${ev.error ?? ''}` }];
    return [];
  });

  return (
    <Section title="运行日志" className="runlog">
      <div className="runlog-body">
        {lines.length === 0 && <div className="muted">尚未运行。</div>}
        {lines.map((l, i) => (
          <div key={i} className={`log log-${l.cls}`}>
            {l.node && <span className="log-node">[{titleOf(l.node)}]</span>} {l.text}
          </div>
        ))}
      </div>
    </Section>
  );
}

function render(e: AgentEvent): string {
  switch (e.kind) {
    case 'session':
      return `会话 ${e.sessionId}`;
    case 'text':
      return e.text;
    case 'tool':
      return `› ${e.name}${e.detail ? ` ${e.detail}` : ''}`;
    case 'status':
      return e.text;
    case 'error':
      return `! ${e.text}`;
    case 'done':
      return '✔ 节点完成';
  }
}
