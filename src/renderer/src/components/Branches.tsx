import { useEffect, useState } from 'react';
import type { CheckoutResult, FileChange, RunSummary } from '@shared/types';
import { Banner, Button, Dialog, Icon, IconButton } from '../ui';
import { branchName } from '../run/branches';
import { errText } from './RewindDialog';

/** 对话顶部的分支切换器：‹ 2 / 3 ›，在同一根对话的所有分支之间切换 */
export function BranchSwitcher({
  family,
  currentId,
  onSelect,
}: {
  /** branchFamily() 的结果（先序：主线在前） */
  family: RunSummary[];
  currentId: string;
  onSelect(id: string): void;
}): React.JSX.Element | null {
  const i = family.findIndex((r) => r.id === currentId);
  if (family.length < 2 || i < 0) return null;
  const cur = family[i];
  const go = (d: number): void => onSelect(family[(i + d + family.length) % family.length].id);
  const list = family.map((r, k) => `${k + 1}. ${branchName(family, r)} · ${r.title}`).join('\n');
  return (
    <span className="branch-switcher" aria-label="切换分支">
      <IconButton size="sm" icon="chevronLeft" label="上一个分支" onClick={() => go(-1)} />
      <span className="branch-switcher-label" title={list}>
        <Icon name="branch" size={12} />
        <span className="branch-switcher-name">{branchName(family, cur)}</span>
        <span className="branch-switcher-count">
          {i + 1} / {family.length}
        </span>
      </span>
      <IconButton size="sm" icon="chevronRight" label="下一个分支" onClick={() => go(1)} />
    </span>
  );
}

/** 当前打开的分支与工作区文件不一致时的提示条 */
export function WorkspaceHeadBanner({
  headTitle,
  onCheckout,
  onClose,
}: {
  /** 工作区文件当前对应的对话 */
  headTitle?: string;
  onCheckout(): void;
  onClose?(): void;
}): React.JSX.Element {
  return (
    <Banner tone="warn" icon="branch" className="head-banner" onClose={onClose}>
      <span>
        工作区文件当前对应{headTitle ? `「${headTitle}」` : '另一个分支'}。切换前可先查看文件变更。
      </span>
      <Button size="sm" variant="soft" onClick={onCheckout}>
        切换文件
      </Button>
    </Banner>
  );
}

/** 切换文件：先 chatCheckoutPreview 确认，再 chatCheckout，并列出跳过的文件 */
export function CheckoutDialog({
  runId,
  title,
  onClose,
  onDone,
}: {
  runId: string;
  title: string;
  onClose(): void;
  onDone?(r: CheckoutResult): void;
}): React.JSX.Element {
  const [preview, setPreview] = useState<{ files: FileChange[]; conflicts: string[] } | null>(null);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let alive = true;
    window.hub.chatCheckoutPreview(runId).then(
      (p) => alive && setPreview(p),
      (e: unknown) => alive && setError(errText(e)),
    );
    return () => {
      alive = false;
    };
  }, [runId]);

  const confirm = async (): Promise<void> => {
    setSubmitting(true);
    setError(null);
    try {
      const r = await window.hub.chatCheckout(runId);
      setResult(r);
      onDone?.(r);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <CheckoutDialogView
      title={title}
      preview={preview}
      result={result}
      error={error}
      submitting={submitting}
      onClose={onClose}
      onConfirm={() => void confirm()}
    />
  );
}

export function CheckoutDialogView({
  title,
  preview,
  result,
  error,
  submitting,
  onClose,
  onConfirm,
  inline,
}: {
  title: string;
  preview: { files: FileChange[]; conflicts: string[] } | null;
  result: CheckoutResult | null;
  error?: string | null;
  submitting?: boolean;
  onClose(): void;
  onConfirm(): void;
  inline?: boolean;
}): React.JSX.Element {
  const MARK: Record<FileChange['status'], string> = { added: '+', modified: '~', deleted: '−' };
  return (
    <Dialog
      inline={inline}
      title={`切换到「${title}」的文件`}
      onClose={onClose}
      className="rewind"
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>
            完成
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>取消</Button>
            <Button variant="primary" disabled={!preview || submitting || preview.files.length === 0} onClick={onConfirm}>
              {submitting ? '正在切换…' : '切换文件'}
            </Button>
          </>
        )
      }
    >
      {error && <div className="rewind-error" role="alert">{error}</div>}
      {result ? (
        <>
          <div>已处理 {result.restored.length} 项文件变更。</div>
          {result.skipped.length > 0 && (
            <div className="rewind-conflicts">
              已跳过以下文件
              <ul className="rewind-list">
                {result.skipped.map((f) => (
                  <li key={f}>
                    <bdi className="rewind-path">{f}</bdi>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : !preview ? (
        !error && <div className="muted">正在比较工作区与分支快照…</div>
      ) : preview.files.length === 0 ? (
        <div className="muted">未发现需要切换的文件。</div>
      ) : (
        <>
          <div className="rewind-intro">切换将按此分支保存的文件快照应用以下变更。</div>
          <ul className="rewind-list rewind-files">
            {preview.files.map((f) => (
              <li key={f.path} className={`is-${f.status} ${preview.conflicts.includes(f.path) ? 'is-conflict' : ''}`}>
                <span className="rewind-mark">{MARK[f.status]}</span>
                <bdi className="rewind-path">{f.path}</bdi>
                {preview.conflicts.includes(f.path) && <span className="muted small">检测到冲突，将跳过</span>}
              </li>
            ))}
          </ul>
          {preview.conflicts.length > 0 && (
            <div className="rewind-conflicts small">检测到 {preview.conflicts.length} 个文件冲突，切换时会跳过。</div>
          )}
        </>
      )}
    </Dialog>
  );
}
