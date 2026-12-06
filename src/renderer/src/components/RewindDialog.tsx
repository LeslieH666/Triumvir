import { useEffect, useState } from 'react';
import type { AttachmentDraft, FileChange, RewindPreview } from '@shared/types';
import { Button, Dialog, Icon } from '../ui';

/** branch：从这里分支（保留该轮）；edit：编辑并重新开始；retry：原文重试 */
export type RewindMode = 'branch' | 'edit' | 'retry';

export interface RewindRequest {
  runId: string;
  mode: RewindMode;
  /** 用户操作的那一轮 */
  turn: number;
  /** 新分支保留父对话的前几轮（branch = turn，edit / retry = turn - 1） */
  keepTurns: number;
  /** 新分支的第一条消息（edit / retry） */
  text?: string;
  attachments?: AttachmentDraft[];
}

const TITLES: Record<RewindMode, (turn: number) => string> = {
  branch: (t) => `从第 ${t} 轮后创建分支`,
  edit: (t) => `编辑第 ${t} 轮消息`,
  retry: (t) => `重试第 ${t} 轮`,
};

const CONFIRM: Record<RewindMode, string> = {
  branch: '创建分支',
  edit: '创建分支并发送',
  retry: '创建分支并重试',
};

const FILE_MARK: Record<FileChange['status'], string> = { added: '+', modified: '~', deleted: '−' };
/** preview.files 是分叉点到现在的变化 */
const FILE_LABEL: Record<FileChange['status'], string> = { added: '将补回', modified: '将还原', deleted: '将删除' };

/** 创建分支前的确认：读取 chatRewindPreview，确认后调用 chatFork 并打开新分支 */
export function RewindDialog({
  request,
  remote,
  onClose,
  onForked,
}: {
  request: RewindRequest;
  /** 远程工作区：暂不支持文件回滚，隐藏“同时恢复文件” */
  remote?: boolean;
  onClose(): void;
  onForked(newRunId: string): void;
}): React.JSX.Element {
  const [preview, setPreview] = useState<RewindPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let alive = true;
    setPreview(null);
    setError(null);
    window.hub.chatRewindPreview(request.runId, request.keepTurns).then(
      (p) => {
        if (!alive) return;
        setPreview(p);
        // 默认把文件一起恢复：编辑重来时工作区回到那一轮开始时的样子
        setRestoreFiles(!remote && p.filesRestorable && p.files.length > 0);
      },
      (e: unknown) => alive && setError(errText(e)),
    );
    return () => {
      alive = false;
    };
  }, [request.runId, request.keepTurns, remote]);

  const confirm = async (): Promise<void> => {
    setSubmitting(true);
    setError(null);
    try {
      const id = await window.hub.chatFork(request.runId, {
        keepTurns: request.keepTurns,
        text: request.text,
        attachments: request.attachments?.length ? request.attachments : undefined,
        restoreFiles: remote ? false : restoreFiles,
      });
      onForked(id);
    } catch (e) {
      setError(errText(e));
      setSubmitting(false);
    }
  };

  return (
    <RewindDialogView
      request={request}
      remote={remote}
      preview={preview}
      error={error}
      restoreFiles={restoreFiles}
      onRestoreFiles={setRestoreFiles}
      submitting={submitting}
      onCancel={onClose}
      onConfirm={() => void confirm()}
    />
  );
}

/** 纯展示部分（组件库与测试直接使用） */
export function RewindDialogView({
  request,
  preview,
  error,
  restoreFiles,
  onRestoreFiles,
  submitting,
  onCancel,
  onConfirm,
  inline,
  remote,
}: {
  request: Pick<RewindRequest, 'mode' | 'turn' | 'keepTurns' | 'text'>;
  remote?: boolean;
  preview: RewindPreview | null;
  error?: string | null;
  restoreFiles: boolean;
  onRestoreFiles(v: boolean): void;
  submitting?: boolean;
  onCancel(): void;
  onConfirm(): void;
  inline?: boolean;
}): React.JSX.Element {
  const p = preview;
  const noFiles = !!p && p.files.length === 0;
  const filesDisabled = !p || !p.filesRestorable || noFiles;
  const filesWhy = !p ? '' : !p.filesRestorable ? (p.filesReason ?? '此分支起点没有可用的文件快照') : noFiles ? '没有需要恢复的文件' : '';
  return (
    <Dialog
      inline={inline}
      title={TITLES[request.mode](request.turn)}
      onClose={onCancel}
      width={560}
      className="rewind"
      footer={
        <>
          <Button onClick={onCancel}>取消</Button>
          <Button variant="primary" icon="branch" disabled={!p || submitting} onClick={onConfirm}>
            {submitting ? '正在创建…' : CONFIRM[request.mode]}
          </Button>
        </>
      }
    >
      <div className="rewind-intro">
        {request.keepTurns > 0 ? `新分支保留前 ${request.keepTurns} 轮。` : '新分支从第一轮重新开始。'}
      </div>
      {request.mode === 'edit' && request.text !== undefined && (
        <div className="rewind-text">
          <span className="muted small">编辑后的消息</span>
          <div className="user-text">{request.text}</div>
        </div>
      )}
      {error && <div className="rewind-error" role="alert">{error}</div>}
      {!p && !error && <div className="muted">正在检查对话、上下文和文件…</div>}
      {p && (
        <>
          <RewindSection icon="chat" title="对话">
            {p.droppedTurns > 0
              ? `原对话的后 ${p.droppedTurns} 轮（${p.droppedMessages} 条用户消息）留在原对话中。`
              : '新分支将沿用现有对话记录。'}
          </RewindSection>
          <RewindSection icon="box" title="共享上下文">
            {p.contextChanges.length === 0 ? (
              '沿用当前对话的共享上下文'
            ) : (
              <ul className="rewind-list">
                {p.contextChanges.map((c) => (
                  <li key={c.key}>
                    <code>{c.key}</code> <span className="muted">{c.change === 'revert' ? '将尝试恢复到分支起点的版本' : '仅保留在原对话中'}</span>
                  </li>
                ))}
              </ul>
            )}
          </RewindSection>
          <RewindSection icon="file" title="文件">
            {remote ? (
              <span className="muted">新分支将使用远程工作区当前的文件。对话和共享上下文按所选分支起点恢复。</span>
            ) : p.files.length === 0 ? (
              <span className="muted">{p.filesRestorable ? '没有需要恢复的文件' : filesWhy}</span>
            ) : (
              <ul className="rewind-list rewind-files">
                {p.files.map((f) => (
                  <li key={f.path} className={`is-${f.status} ${p.conflicts.includes(f.path) ? 'is-conflict' : ''}`}>
                    <span className="rewind-mark">{FILE_MARK[f.status]}</span>
                    <bdi className="rewind-path">{f.path}</bdi>
                    <span className="muted small">{p.conflicts.includes(f.path) ? '检测到冲突，将跳过' : FILE_LABEL[f.status]}</span>
                  </li>
                ))}
              </ul>
            )}
            {!remote && p.conflicts.filter((c) => !p.files.some((f) => f.path === c)).length > 0 && (
              <div className="rewind-conflicts small">
                恢复时将跳过这些冲突文件：{p.conflicts.filter((c) => !p.files.some((f) => f.path === c)).join('、')}
              </div>
            )}
          </RewindSection>
          {p.irreversible.length > 0 && (
            <div className="rewind-irreversible" role="alert">
              <div className="rewind-irreversible-title">
                <Icon name="alert" size={14} /> 检测到无法通过文件恢复撤销的操作
              </div>
              <ul className="rewind-list">
                {p.irreversible.map((x, i) => (
                  <li key={i}>
                    <code>{x}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!remote && (
            <label className={`rewind-check ${filesDisabled ? 'is-disabled' : ''}`} title={filesWhy || undefined}>
              <input
                type="checkbox"
                checked={restoreFiles && !filesDisabled}
                disabled={filesDisabled}
                onChange={(e) => onRestoreFiles(e.target.checked)}
              />
              <span>
                同时恢复文件{!filesDisabled && `（${p.files.length - p.files.filter((f) => p.conflicts.includes(f.path)).length} 个）`}
                {filesDisabled ? (
                  <span className="muted small rewind-check-why">：{filesWhy}</span>
                ) : (
                  !restoreFiles && <span className="muted small rewind-check-why">取消勾选后，新分支将使用工作区现有文件。</span>
                )}
              </span>
            </label>
          )}
        </>
      )}
    </Dialog>
  );
}

function RewindSection({ icon, title, children }: { icon: 'chat' | 'box' | 'file'; title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="rewind-section">
      <div className="rewind-section-title">
        <Icon name={icon} size={13} /> {title}
      </div>
      <div className="rewind-section-body">{children}</div>
    </div>
  );
}

export const errText = (e: unknown): string =>
  String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
