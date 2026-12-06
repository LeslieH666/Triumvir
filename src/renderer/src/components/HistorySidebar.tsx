import { useMemo, useState } from 'react';
import { Button, Icon, IconButton, Pill, StatusDot, runTone } from '../ui';
import { baseName } from '../platform';
import { LOCAL_HOST, hostOf, isRemote, parseWorkspace } from '../workspaceUri';
import { CONN_LABELS, CONN_TONES, connState, hostLabel, useRemote } from '../remoteStore';
import { AGENT_LABELS, type RunStatus, type RunSummary } from '@shared/types';
import { descendants, flattenForest, groupProjectTree, lifecycleOf, type BranchNode } from '../run/branches';
import { DeleteRunDialog, TrashDialog } from './Trash';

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
  /** 删除进回收站；withBranches 同时删除其分支 */
  onDelete(id: string, withBranches: boolean): void;
  /** 恢复归档对话 */
  onUnarchive?(id: string): void;
  /** 工作区失效后重新定位文件夹 */
  onRelocate?(workspace: string): void;
  /** 回收站入口由外部（侧栏底栏）提供时设为 false */
  showTrash?: boolean;
}

const STATUS_LABEL: Record<RunStatus, string> = {
  running: '运行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

/** 主流 Agent 应用式的会话历史：按项目（工作区）分组、搜索、重命名、删除 */
export function HistorySidebar({
  runs,
  activeId,
  onSelect,
  onNew,
  onNewProject,
  projects,
  onRemoveProject,
  onRename,
  onDelete,
  onUnarchive,
  onRelocate,
  showTrash = true,
}: Props): React.JSX.Element {
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [olderOpen, setOlderOpen] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState<RunSummary | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);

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

  // 设备 → 项目：本机在前，其余按最近活跃；旧记录没有 host 时视为本机
  const { hosts, statuses } = useRemote();
  const devices = useMemo(() => {
    const byHost = new Map<string, [string, RunSummary[]][]>([[LOCAL_HOST, []]]);
    for (const g of groups) {
      const h = g[1][0]?.host ?? hostOf(g[0] === '未知项目' ? '' : g[0]);
      byHost.set(h, [...(byHost.get(h) ?? []), g]);
    }
    return [...byHost].filter(([h, gs]) => h === LOCAL_HOST || gs.length > 0);
  }, [groups]);
  const showDevices = devices.length > 1;
  const [collapsedHosts, setCollapsedHosts] = useState<Record<string, boolean>>({});

  const commit = (id: string): void => {
    if (draft.trim()) onRename(id, draft.trim());
    setEditing(null);
  };

  const renderItem = ({ run: r, depth }: BranchNode): React.JSX.Element => {
    const life = lifecycleOf(r);
    return (
      <div
        key={r.id}
        className={`history-item ${r.id === activeId ? 'active' : ''} ${depth ? 'is-branch' : ''} is-${life}`}
        style={depth ? { paddingLeft: 24 + Math.min(depth, 3) * 14 } : undefined}
        onClick={() => onSelect(r.id)}
        onDoubleClick={() => (setEditing(r.id), setDraft(r.title))}
        title={`${r.workflowName} · ${STATUS_LABEL[r.status]}${life === 'archived' ? ' · 已归档（只读）' : life === 'missing' ? ' · 找不到项目文件夹' : ''}`}
      >
        {depth ? <Icon name="branch" size={12} className="history-branch-icon" /> : <StatusDot tone={runTone(r.status)} pulse={r.status === 'running'} />}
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
            {life === 'archived' && <Pill className="history-mark">已归档</Pill>}
            {life === 'missing' && (
              <Pill tone="danger" className="history-mark">
                文件夹缺失
              </Pill>
            )}
            {depth > 0 && `${r.branchLabel ?? '分支'}${r.forkedAtTurn !== undefined ? ` · 第 ${r.forkedAtTurn} 轮后创建` : ''} · `}
            {r.kind === 'workflow' ? `工作流 · ${r.workflowName}` : r.agents.map((a) => AGENT_LABELS[a]).join(' · ')}
            {r.queued ? ` · ${r.queued} 条待发送` : ''}
          </div>
        </div>
        <span className="history-time">{ago(r.updatedAt)}</span>
        <div className="history-actions">
          {life === 'archived' && onUnarchive && (
            <IconButton size="sm" icon="rotate" label="恢复对话" onClick={(e) => (e.stopPropagation(), onUnarchive(r.id))} />
          )}
          <IconButton size="sm" icon="pencil" label="重命名" onClick={(e) => (e.stopPropagation(), setEditing(r.id), setDraft(r.title))} />
          <IconButton size="sm" icon="trash" label="删除" onClick={(e) => (e.stopPropagation(), setDeleting(r))} />
        </div>
      </div>
    );
  };

  const renderGroup = ([ws, all]: [string, RunSummary[]]): React.JSX.Element => {
    const searching = !!q.trim();
    const tree = groupProjectTree(all, activeId);
    // 搜索时不折叠；否则闲置 / 归档的对话收进“较早”
    const recent = searching ? [...tree.recent, ...tree.older] : tree.recent;
    const open = expanded[ws] || searching;
    const shown = open ? recent : recent.slice(0, 5);
    const showOlder = !searching && tree.older.length > 0;
    const olderShown = !!olderOpen[ws];
    const missingAll = tree.missing > 0 && tree.missing === all.length;
    return (
      <div key={ws} className={`history-group ${missingAll ? 'is-missing' : ''}`}>
        <div className="history-project" title={isRemote(ws) ? `${hostLabel(hosts, hostOf(ws))}：${parseWorkspace(ws).path}` : ws}>
          <Icon name="folder" size={14} className="history-folder" />
          <span className="history-project-name">{baseName(ws)}</span>
          {tree.missing > 0 && onRelocate && (
            <IconButton
              size="sm"
              icon="search"
              className="history-project-relocate"
              label="找不到项目文件夹：重新定位文件夹"
              onClick={() => onRelocate(ws)}
            />
          )}
          <IconButton
            size="sm"
            icon="compose"
            className="history-project-new"
            label={`在「${baseName(ws)}」中新建对话`}
            onClick={() => onNew(ws)}
          />
        </div>
        {tree.missing > 0 && (
          <div className="history-project-missing">
            <Icon name="alert" size={12} /> 找不到项目文件夹
            {onRelocate && (
              <Button variant="link" onClick={() => onRelocate(ws)}>
                重新定位
              </Button>
            )}
          </div>
        )}
        {all.length === 0 && (
          <div className="history-project-empty">
            暂无对话
            <Button variant="link" onClick={() => onRemoveProject(ws)}>
              移除
            </Button>
          </div>
        )}
        {flattenForest(shown).map((n) => renderItem(n))}
        {recent.length > 5 && !searching && (
          <Button variant="link" className="history-more" onClick={() => setExpanded({ ...expanded, [ws]: !open })}>
            {open ? '收起' : `展开显示（还有 ${recent.length - 5} 条）`}
          </Button>
        )}
        {showOlder && (
          <>
            <button
              type="button"
              className={`history-older ${olderShown ? 'is-open' : ''}`}
              aria-expanded={olderShown}
              onClick={() => setOlderOpen({ ...olderOpen, [ws]: !olderShown })}
            >
              <Icon name="chevron" size={12} />
              较早（{flattenForest(tree.older).length}）
            </button>
            {olderShown && flattenForest(tree.older).map((n) => renderItem(n))}
          </>
        )}
      </div>
    );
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
        {showDevices
          ? devices.map(([h, gs]) => {
              const st = connState(statuses[h]);
              const collapsed = !!collapsedHosts[h] && !q.trim();
              return (
                <div key={h} className={`history-device ${h === LOCAL_HOST ? 'is-local' : 'is-remote'}`}>
                  <button
                    type="button"
                    className={`history-device-head ${collapsed ? '' : 'is-open'}`}
                    aria-expanded={!collapsed}
                    title={h === LOCAL_HOST ? 'Agent 在此计算机上运行的对话' : `${hostLabel(hosts, h)} · ${CONN_LABELS[st]}`}
                    onClick={() => setCollapsedHosts({ ...collapsedHosts, [h]: !collapsed })}
                  >
                    <Icon name="chevron" size={11} className="history-device-caret" />
                    <Icon name={h === LOCAL_HOST ? 'monitor' : 'server'} size={13} />
                    <span className="history-device-name">{hostLabel(hosts, h)}</span>
                    {h !== LOCAL_HOST && <StatusDot tone={CONN_TONES[st]} title={CONN_LABELS[st]} />}
                  </button>
                  {!collapsed && (gs.length ? gs.map(renderGroup) : <div className="history-project-empty">暂无项目</div>)}
                </div>
              );
            })
          : groups.map(renderGroup)}
      </div>
      {showTrash && (
        <button type="button" className="history-trash" onClick={() => setTrashOpen(true)}>
          <Icon name="trash" size={13} /> 回收站
        </button>
      )}
      {deleting && (
        <DeleteRunDialog
          run={deleting}
          branches={descendants(runs, deleting.id)}
          onCancel={() => setDeleting(null)}
          onConfirm={(withBranches) => {
            onDelete(deleting.id, withBranches);
            setDeleting(null);
          }}
        />
      )}
      {trashOpen && <TrashDialog onClose={() => setTrashOpen(false)} />}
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
