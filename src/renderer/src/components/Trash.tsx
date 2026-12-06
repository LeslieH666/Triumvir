import { useCallback, useEffect, useState } from 'react';
import type { RunSummary, TrashItem } from '@shared/types';
import { Button, Dialog, Icon } from '../ui';
import { errText } from './RewindDialog';

/** 回收站：列表、恢复、彻底删除（删除的对话保留 7 天） */
export function TrashDialog({ onClose }: { onClose(): void }): React.JSX.Element {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(() => {
    window.hub.trashList().then(
      (l) => setItems([...l].sort((a, b) => b.deletedAt - a.deletedAt)),
      (e: unknown) => (setItems([]), setError(errText(e))),
    );
  }, []);
  useEffect(reload, [reload]);

  const act = async (id: string | null, fn: () => Promise<void>): Promise<void> => {
    setBusyId(id ?? '*');
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyId(null);
      reload();
    }
  };

  return (
    <TrashDialogView
      items={items}
      error={error}
      busyId={busyId}
      onClose={onClose}
      onRestore={(id) => void act(id, () => window.hub.trashRestore(id))}
      onPurge={(id) => void act(id, () => window.hub.trashPurge(id))}
      onPurgeAll={() => {
        if (confirm('清空回收站？里面的记录将被永久删除。')) void act(null, () => window.hub.trashPurge());
      }}
    />
  );
}

export function TrashDialogView({
  items,
  error,
  busyId,
  onClose,
  onRestore,
  onPurge,
  onPurgeAll,
  inline,
  now = Date.now(),
}: {
  items: TrashItem[] | null;
  error?: string | null;
  busyId?: string | null;
  onClose(): void;
  onRestore(id: string): void;
  onPurge(id: string): void;
  onPurgeAll(): void;
  inline?: boolean;
  now?: number;
}): React.JSX.Element {
  return (
    <Dialog
      inline={inline}
      title="回收站"
      onClose={onClose}
      width={480}
      className="trash"
      footer={
        <>
          <Button variant="danger" disabled={!items?.length || !!busyId} onClick={onPurgeAll}>
            清空回收站
          </Button>
          <span className="composer-spacer" />
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      <div className="muted small">回收站中的记录可在 7 天内恢复，到期后会自动清除。</div>
      {error && <div className="rewind-error" role="alert">{error}</div>}
      {items === null ? (
        <div className="muted">加载中…</div>
      ) : items.length === 0 ? (
        <div className="muted trash-empty">回收站是空的</div>
      ) : (
        <ul className="trash-list">
          {items.map((t) => (
            <li key={t.id} className="trash-item">
              <Icon name={t.kind === 'run' ? 'chat' : 'box'} size={14} />
              <div className="trash-text">
                <div className="trash-title">{t.title}</div>
                <div className="muted small">
                  {t.kind === 'run' ? '对话' : '上下文'} · {daysLeft(t.expiresAt, now)}
                </div>
              </div>
              <Button size="sm" variant="soft" disabled={!!busyId} onClick={() => onRestore(t.id)}>
                恢复
              </Button>
              <Button size="sm" variant="ghost" disabled={!!busyId} onClick={() => onPurge(t.id)}>
                彻底删除
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

function daysLeft(expiresAt: number, now: number): string {
  const d = Math.ceil((expiresAt - now) / 86_400_000);
  return d <= 0 ? '已到保留期限' : `${d} 天后清除`;
}

/** 删除对话：有分支时询问是否一起删除；不删的分支成为独立对话 */
export function DeleteRunDialog({
  run,
  branches,
  onCancel,
  onConfirm,
  inline,
}: {
  run: RunSummary;
  branches: RunSummary[];
  onCancel(): void;
  onConfirm(withBranches: boolean): void;
  inline?: boolean;
}): React.JSX.Element {
  return (
    <Dialog
      inline={inline}
      title={`删除「${run.title}」`}
      onClose={onCancel}
      width={440}
      footer={
        <>
          <Button onClick={onCancel}>取消</Button>
          {branches.length > 0 ? (
            <>
              <Button onClick={() => onConfirm(false)}>只删除此对话</Button>
              <Button variant="danger" onClick={() => onConfirm(true)}>
                连同 {branches.length} 个分支一起删除
              </Button>
            </>
          ) : (
            <Button variant="danger" onClick={() => onConfirm(false)}>
              删除
            </Button>
          )}
        </>
      }
    >
      <div>删除后可在回收站中恢复，保留 7 天。</div>
      {branches.length > 0 && (
        <div>
          此对话有 {branches.length} 个分支
          <ul className="rewind-list">
            {branches.slice(0, 6).map((b) => (
              <li key={b.id}>
                <Icon name="branch" size={12} /> {b.branchLabel ?? b.title}
              </li>
            ))}
            {branches.length > 6 && <li className="muted">…等 {branches.length} 个</li>}
          </ul>
          <span className="muted small">选择「只删除此对话」会将其直接分支转为独立对话。</span>
        </div>
      )}
    </Dialog>
  );
}

/** 侧栏底栏的回收站入口（按钮 + 对话框） */
export function TrashEntry(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="sidebar-foot-btn" title="回收站：删除的对话保留 7 天" onClick={() => setOpen(true)}>
        <Icon name="trash" size={13} />
        <span>回收站</span>
      </button>
      {open && <TrashDialog onClose={() => setOpen(false)} />}
    </>
  );
}
