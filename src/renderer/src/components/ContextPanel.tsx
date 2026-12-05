import { useEffect, useState } from 'react';
import { contextUsage, estimateTokens, formatTokens } from '@shared/context';
import { Section } from '../ui';
import { AGENT_LABELS, type AgentId, type ContextEntry } from '@shared/types';

/** 共享上下文：由 Agent 自动维护，这里只读展示内容、占用和剩余额度 */
export function ContextPanel({ scope, label }: { scope: string; label: string }): React.JSX.Element {
  const [entries, setEntries] = useState<ContextEntry[]>([]);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    setEntries([]);
    void window.hub.contextList(scope).then(setEntries);
    return window.hub.onContextChanged((e) => e.scope === scope && setEntries(e.list));
  }, [scope]);

  const u = contextUsage(entries);
  const level = u.ratio >= 1 ? 'over' : u.ratio >= 0.8 ? 'warn' : 'ok';

  return (
    <Section title="共享上下文" action={<span className="context-scope">{label}</span>}>
      <div className="usage">
        <div className="usage-numbers">
          <span>
            约 <b>{formatTokens(u.tokens)}</b> / {formatTokens(u.budget)} tokens
          </span>
          <span className={`usage-remaining usage-${level}`}>
            {level === 'over' ? '已超出额度' : `剩余约 ${formatTokens(u.remaining)}`}
          </span>
        </div>
        <div className="usage-bar">
          <div className={`usage-fill usage-${level}`} style={{ width: `${Math.min(100, u.ratio * 100)}%` }} />
        </div>
        <div className="muted small">
          {u.entries} 条 · {u.chars.toLocaleString()} 字符 · 由 Agent 自动读写，超出额度时会提醒它们精简
        </div>
      </div>
      <div className="context-list">
        {entries.length === 0 && <div className="muted small">暂无内容。任务开始后，Agent 会在这里记录需求、约定和产出摘要。</div>}
        {entries.map((e) => (
          <div key={e.key} className="context-item">
            <div className="context-head" onClick={() => setOpen(open === e.key ? null : e.key)}>
              <span className="context-key">{e.key}</span>
              <span className="muted small">{authorLabel(e.author)}</span>
              <span className="muted small context-size">{formatTokens(estimateTokens(e.value))}</span>
            </div>
            {open === e.key && <pre className="context-value">{e.value}</pre>}
          </div>
        ))}
      </div>
    </Section>
  );
}

function authorLabel(author: string): string {
  if (author === 'user') return '你';
  if (author.startsWith('node:')) return author.slice(5);
  return AGENT_LABELS[author as AgentId] ?? author;
}
