import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteDirEntry } from '@shared/types';
import { Button, Dialog, Icon, IconButton } from '../ui';
import { formatWorkspace, normalizeRemotePath, remoteCrumbs, remoteParent } from '../workspaceUri';
import { errText } from './RewindDialog';

/**
 * 远程目录浏览（代替系统文件夹对话框）：面包屑、上一级、只列目录、选择当前目录。
 * 结果为工作区 URI：ssh://<hostId><path>（Windows 远程形如 ssh://win/D:/proj）。
 */
export function RemoteBrowser({
  hostId,
  hostLabel,
  initialPath,
  onClose,
  onPick,
}: {
  hostId: string;
  hostLabel: string;
  /** 省略为远程用户主目录 */
  initialPath?: string;
  onClose(): void;
  onPick(uri: string): void;
}): React.JSX.Element {
  const [path, setPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<RemoteDirEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const go = useCallback(
    (p?: string) => {
      const my = ++seq.current;
      setLoading(true);
      setError(null);
      window.hub.remoteList(hostId, p).then(
        (res) => {
          if (my !== seq.current) return;
          setPath(normalizeRemotePath(res.path));
          setEntries(res.entries.filter((e) => e.isDir).sort((a, b) => a.name.localeCompare(b.name)));
          setLoading(false);
        },
        (e: unknown) => {
          if (my !== seq.current) return;
          setError(errText(e));
          setLoading(false);
        },
      );
    },
    [hostId],
  );

  useEffect(() => go(initialPath), [go, initialPath]);

  return (
    <RemoteBrowserView
      hostLabel={hostLabel}
      path={path}
      entries={entries}
      loading={loading}
      error={error}
      onNavigate={go}
      onCancel={onClose}
      onPick={() => path && onPick(formatWorkspace(hostId, path))}
    />
  );
}

export function RemoteBrowserView({
  hostLabel,
  path,
  entries,
  loading,
  error,
  onNavigate,
  onCancel,
  onPick,
  inline,
}: {
  hostLabel: string;
  path: string | null;
  entries: RemoteDirEntry[];
  loading?: boolean;
  error?: string | null;
  onNavigate(path: string): void;
  onCancel(): void;
  onPick(): void;
  inline?: boolean;
}): React.JSX.Element {
  const [typed, setTyped] = useState<string | null>(null);
  const parent = path ? remoteParent(path) : null;
  const crumbs = path ? remoteCrumbs(path) : [];
  const dirs = entries.filter((e) => e.isDir);
  return (
    <Dialog
      inline={inline}
      title={`在 ${hostLabel} 上选择项目文件夹`}
      onClose={onCancel}
      width={560}
      className="remote-browser"
      footer={
        <>
          <span className="remote-browser-current muted small" title={path ?? undefined}>
            {path ? <bdi>{path}</bdi> : ''}
          </span>
          <Button onClick={onCancel}>取消</Button>
          <Button variant="primary" icon="check" disabled={!path || loading} onClick={onPick}>
            选择此文件夹
          </Button>
        </>
      }
    >
      <div className="remote-browser-bar">
        <IconButton icon="chevronLeft" label="上一级" disabled={!parent || loading} onClick={() => parent && onNavigate(parent)} />
        {typed === null ? (
          <nav className="remote-crumbs" aria-label="路径" onDoubleClick={() => setTyped(path ?? '')}>
            {crumbs.map((c, i) => (
              <span key={c.path} className="remote-crumb-wrap">
                {i > 0 && !crumbs[i - 1].label.endsWith('/') && <span className="remote-crumb-sep">/</span>}
                <button
                  type="button"
                  className={`remote-crumb ${i === crumbs.length - 1 ? 'is-current' : ''}`}
                  disabled={loading || i === crumbs.length - 1}
                  onClick={() => onNavigate(c.path)}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </nav>
        ) : (
          <form
            className="remote-path-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed.trim()) onNavigate(typed.trim());
              setTyped(null);
            }}
          >
            <input autoFocus aria-label="远程文件夹路径" value={typed} onChange={(e) => setTyped(e.target.value)} onBlur={() => setTyped(null)} />
          </form>
        )}
        <IconButton icon="pencil" label="前往指定路径" onClick={() => setTyped(typed === null ? (path ?? '') : null)} />
      </div>
      <div className="remote-list" role="listbox" aria-label="文件夹" aria-busy={loading}>
        {error ? (
          <div className="remote-list-error" role="alert">
            <Icon name="alert" size={13} /> 无法打开文件夹：{error}
          </div>
        ) : loading && !dirs.length ? (
          <div className="muted small remote-list-empty">正在读取文件夹…</div>
        ) : dirs.length === 0 ? (
          <div className="muted small remote-list-empty">没有子文件夹，可直接选择当前文件夹。</div>
        ) : (
          dirs.map((d) => (
            <button key={d.path} type="button" role="option" aria-selected={false} className="remote-entry" disabled={loading} onClick={() => onNavigate(d.path)}>
              <Icon name="folder" size={14} />
              <span className="remote-entry-name">{d.name}</span>
              <Icon name="chevronRight" size={12} className="remote-entry-go" />
            </button>
          ))
        )}
      </div>
    </Dialog>
  );
}
