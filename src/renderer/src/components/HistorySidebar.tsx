import { useMemo, useState } from 'react';
import { AGENT_LABELS, type RunStatus, type RunSummary } from '@shared/types';

interface Props {
  runs: RunSummary[];
  activeId: string | null;
  onSelect(id: string): void;
  onNew(): void;
  onRename(id: string, title: string): void;
  onDelete(id: string): void;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  running: '运行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

/** 主流 Agent 应用式的会话历史：按时间分组、搜索、重命名、删除 */
export function HistorySidebar({ runs, activeId, onSelect, onNew, onRename, onDelete }: Props): React.JSX.Element {
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const groups = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const filtered = kw
      ? runs.filter((r) => r.title.toLowerCase().includes(kw) || r.workflowName.toLowerCase().includes(kw))
      : runs;
    const map = new Map<string, RunSummary[]>();
    for (const r of filtered) {
      const g = groupOf(r.updatedAt);
      map.set(g, [...(map.get(g) ?? []), r]);
    }
    return [...map];
  }, [runs, q]);

  const commit = (id: string): void => {
    if (draft.trim()) onRename(id, draft.trim());
    setEditing(null);
  };

  return (
    <section className="history">
      <button className="new-run" onClick={onNew}>
        ＋ 新任务
      </button>
      <input className="history-search" placeholder="搜索历史…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="history-list">
        {runs.length === 0 && <div className="muted history-empty">还没有运行记录。点击右上角 ▶ 运行开始第一个任务。</div>}
        {runs.length > 0 && groups.length === 0 && <div className="muted history-empty">没有匹配的记录</div>}
        {groups.map(([label, items]) => (
          <div key={label} className="history-group">
            <div className="history-group-label">{label}</div>
            {items.map((r) => (
              <div
                key={r.id}
                className={`history-item ${r.id === activeId ? 'active' : ''}`}
                onClick={() => onSelect(r.id)}
                onDoubleClick={() => (setEditing(r.id), setDraft(r.title))}
                title={`${r.workflowName} · ${STATUS_LABEL[r.status]}`}
              >
                <span className={`status-dot status-${r.status}`} />
                <div className="history-text">
                  {editing === r.id ? (
                    <input
                      autoFocus
                      className="history-rename"
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={() => commit(r.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commit(r.id);
                        if (e.key === 'Escape') setEditing(null);
                      }}
                    />
                  ) : (
                    <div className="history-title">{r.title}</div>
                  )}
                  <div className="history-meta">
                    {r.agents.map((a) => AGENT_LABELS[a]).join(' · ') || r.workflowName}
                    <span> · {timeOf(r.updatedAt)}</span>
                  </div>
                </div>
                <div className="history-actions">
                  <button
                    className="icon"
                    title="重命名"
                    onClick={(e) => (e.stopPropagation(), setEditing(r.id), setDraft(r.title))}
                  >
                    ✎
                  </button>
                  <button
                    className="icon"
                    title="删除"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (confirm(`删除「${r.title}」的运行记录？此操作不可恢复（不会删除各 Agent 自己的原生会话）。`)) onDelete(r.id);
                    }}
                  >
                    🗑
                  </button>
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

function groupOf(ts: number): string {
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const day = 24 * 3600 * 1000;
  if (ts >= startOfToday) return '今天';
  if (ts >= startOfToday - day) return '昨天';
  if (ts >= startOfToday - 7 * day) return '7 天内';
  if (ts >= startOfToday - 30 * day) return '30 天内';
  return '更早';
}

function timeOf(ts: number): string {
  const d = new Date(ts);
  const today = new Date().setHours(0, 0, 0, 0);
  return ts >= today
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
