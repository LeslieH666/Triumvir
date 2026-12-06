import { useState } from 'react';
import type { QueuedMessage } from '@shared/types';
import { Button } from '../ui';
import { INTENT_LABELS } from '../run/deriveChat';
import { AttachmentList } from './Attachments';

/** 运行中发送的消息：本轮成功后可自动发送；在此之前可以编辑或撤回 */
export function QueuedBubble({
  item,
  workspace,
  onEdit,
  onWithdraw,
}: {
  item: QueuedMessage;
  workspace?: string;
  onEdit(id: string, text: string): Promise<unknown> | void;
  onWithdraw(id: string): Promise<unknown> | void;
}): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const [pending, setPending] = useState(false);

  const run = async (fn: () => Promise<unknown> | void): Promise<void> => {
    setPending(true);
    try {
      await fn();
    } finally {
      setPending(false);
    }
  };

  const save = (): void => {
    const t = draft.trim();
    if (!t) return;
    if (t === item.text) return setEditing(false);
    void run(async () => {
      await onEdit(item.id, t);
      setEditing(false);
    });
  };

  return (
    <div className="msg-row right">
      <div className={`bubble queued ${item.intent === 'correction' ? 'is-correction' : ''}`} data-testid="queued-bubble">
        <div className="bubble-label queued-label">
          <span>已排队 · {INTENT_LABELS[item.intent]}</span>
          <span className="queued-hint">本轮成功后可自动发送</span>
        </div>
        {editing ? (
          <div className="queued-edit">
            <textarea
              aria-label="编辑队列中的消息"
              value={draft}
              rows={Math.min(6, Math.max(2, draft.split('\n').length))}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  save();
                }
                if (e.key === 'Escape') setEditing(false);
              }}
            />
            <div className="queued-actions">
              <Button size="sm" variant="ghost" onClick={() => (setEditing(false), setDraft(item.text))}>
                取消
              </Button>
              <Button size="sm" variant="primary" disabled={pending || !draft.trim()} onClick={save}>
                保存
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="md user-text">{item.text}</div>
            {item.attachments?.length ? <AttachmentList items={item.attachments} workspace={workspace} /> : null}
            <div className="queued-actions">
              <Button size="sm" variant="ghost" icon="pencil" disabled={pending} onClick={() => (setDraft(item.text), setEditing(true))}>
                编辑
              </Button>
              <Button size="sm" variant="ghost" icon="x" disabled={pending} onClick={() => void run(() => onWithdraw(item.id))}>
                撤回
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
