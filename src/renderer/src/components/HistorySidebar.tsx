import { useMemo, useState } from 'react';
import { Button, Icon, IconButton, StatusDot, runTone } from '../ui';
import { baseName } from '../platform';
import { AGENT_LABELS, type RunStatus, type RunSummary } from '@shared/types';

interface Props {
  runs: RunSummary[];
  activeId: string | null;
  onSelect(id: string): void;
  /** 新对话；传入工作区则在该项目中新建 */
  onNew(workspace?: string): void;
  /** 新建项目（选择或创建一个文件夹） */
  onNewProject(): void;
  /** 用户新建、尚无对话的项目 */
  projects: string[];
  onRemoveProject(workspace: string): void;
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

/** 主流 Agent 应用式的会话历史：按项目（工作区）分组、搜索、重命名、删除 */
export function HistorySidebar({ runs, activeId, onSelect, onNew, onNewProject, projects, onRemoveProject, onRename, onDelete }: Props): React.JSX.Element {
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const groups = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const filtered = kw
      ? runs.filter((r) => r.title.toLowerCase().includes(kw) || r.workflowName.toLowerCase().includes(kw))
      : runs;
    // runs 已按更新时间倒序，项目顺序即最近活跃顺序
    let map = new Map<string, RunSummary[]>();
    for (const r of filtered) {
      const g = r.workspace ?? '未知项目';
      map.set(g, [...(map.get(g) ?? []), r]);
    }
    // 新建但还没有对话的项目放在最前
    if (!kw) for (const p of [...projects].reverse()) if (!map.has(p)) map = new Map([[p, []], ...map]);
    return [...map];
  }, [runs, q, projects]);

  const commit = (id: string): void => {
    if (draft.trim()) onRename(id, draft.trim());
    setEditing(null);
  };

  return (
    <section className="history">
      <Button className="new-run" icon="compose" onClick={() => onNew()}>
        新对话
      </Button>
      <label className="history-search">
        <Icon name="search" size={14} />
        <input placeholder="搜索历史" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <div className="history-list">
        {!q.trim() && (
          <div className="history-section-label history-section-head">
            <span>项目</span>
            <IconButton size="sm" icon="folderPlus" label="新建项目（选择或创建文件夹）" onClick={onNewProject} />
          </div>
        )}
        {runs.length === 0 && projects.length === 0 && (
          <div className="muted history-empty">还没有运行记录。在下方输入框描述需求，或到画布中运行工作流。</div>
        )}
        {runs.length > 0 && groups.length === 0 && <div className="muted history-empty">没有匹配的记录</div>}
        {groups.map(([ws, all]) => {
          const open = expanded[ws] || !!q.trim();
          const items = open ? all : all.slice(0, 5);
          return (
            <div key={ws} className="history-group">
              <div className="history-project" title={ws}>
                <Icon name="folder" size={14} className="history-folder" />
                <span className="history-project-name">{baseName(ws)}</span>
                <IconButton
                  size="sm"
                  icon="compose"
                  className="history-project-new"
                  label={`在「${baseName(ws)}」中新建对话`}
                  onClick={() => onNew(ws)}
                />
              </div>
              {all.length === 0 && (
                <div className="history-project-empty">
                  暂无对话
                  <Button variant="link" onClick={() => onRemoveProject(ws)}>
                    移除
                  </Button>
                </div>
              )}
              {items.map((r) => (
                <div
                  key={r.id}
                  className={`history-item ${r.id === activeId ? 'active' : ''}`}
                  onClick={() => onSelect(r.id)}
                  onDoubleClick={() => (setEditing(r.id), setDraft(r.title))}
                  title={`${r.workflowName} · ${STATUS_LABEL[r.status]}`}
                >
                  <StatusDot tone={runTone(r.status)} pulse={r.status === 'running'} />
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
                      {r.kind === 'workflow'
                        ? `工作流 · ${r.workflowName}`
                        : r.agents.map((a) => AGENT_LABELS[a]).join(' · ')}
                    </div>
                  </div>
                  <span className="history-time">{ago(r.updatedAt)}</span>
                  <div className="history-actions">
                    <IconButton
                      size="sm"
                      icon="pencil"
                      label="重命名"
                      onClick={(e) => (e.stopPropagation(), setEditing(r.id), setDraft(r.title))}
                    />
                    <IconButton
                      size="sm"
                      icon="trash"
                      label="删除"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (
                          confirm(`删除「${r.title}」的运行记录？此操作不可恢复（不会删除各 Agent 自己的原生会话）。`)
                        )
                          onDelete(r.id);
                      }}
                    />
                  </div>
                </div>
              ))}
              {all.length > 5 && !q.trim() && (
                <Button variant="link" className="history-more" onClick={() => setExpanded({ ...expanded, [ws]: !open })}>
                  {open ? '收起' : `展开显示（还有 ${all.length - 5} 条）`}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ago(ts: number): string {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
