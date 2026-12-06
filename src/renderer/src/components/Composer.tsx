import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { AttachmentDraft, MessageIntent } from '@shared/types';
import { Chip, Icon, IconButton, Menu, MenuItem, MenuLabel, MenuSeparator, RoundButton, Segmented } from '../ui';
import { PermissionPicker } from './PermissionPicker';
import { AttachmentBar, addDrafts, fileToDraft, revokePreview, type DraftItem } from './Attachments';
import { AvailabilityNotice } from './AvailabilityNotice';
import { displayName, isRemote, parseWorkspace } from '../workspaceUri';
import { useAgentStore } from '../agentStore';

export interface ComposerTarget {
  id: string;
  label: string;
}

export interface ComposerSendOptions {
  /** 只在运行中发送（排队）时有值 */
  intent?: MessageIntent;
  attachments: AttachmentDraft[];
}

export interface ComposerHandle {
  /** 忽略 holdSend 立即发送当前内容（用于「仍然发送」） */
  submit(): void;
}

/** 要放回输入框的内容（排队消息被退回时） */
export interface ComposerRestore {
  id: string;
  text: string;
  drafts: DraftItem[];
  reason: string;
}

interface Props {
  /** 当前工作区；locked 表示已开始的对话，不能再更换 */
  workspace: string;
  workspaceLocked: boolean;
  recentWorkspaces: string[];
  onWorkspaceChange?(dir: string): void;
  onPickWorkspace?(): void;
  /** 运行位置选择（DevicePicker）；不传时显示只读的「此计算机」 */
  device?: React.ReactNode;
  /** 运行位置为远程设备时的设备名（用于“全部放行”提示与文案） */
  remoteLabel?: string;
  busy: boolean;
  disabled?: boolean;
  placeholder: string;
  /** 底部左侧的说明，如“Claude 主导 · Codex · Gemini” */
  footer?: React.ReactNode;
  /** 工作流追问：可选择发给哪个节点 */
  targets?: ComposerTarget[];
  /** 返回 false 表示发送失败：内容会放回输入框 */
  onSend(text: string, opts: ComposerSendOptions, targetId?: string): Promise<boolean> | void;
  onStop?(): void;
  autoFocus?: boolean;
  /** 运行中也能发送（进入排队），并显示补充 / 纠正选择 */
  allowQueue?: boolean;
  allowAttachments?: boolean;
  /** 输入框上方的提示（如成员不可用） */
  notice?: React.ReactNode;
  /** 禁止发送的原因（如没有可用成员） */
  sendBlockedReason?: string | null;
  /** 暂不发送，等用户处理上方提示 */
  holdSend?: boolean;
  restore?: ComposerRestore | null;
  handleRef?: React.Ref<ComposerHandle>;
}

/** 菜单与悬停提示里显示的路径：远程只显示设备上的路径 */
const pathOf = (w: string): string => (isRemote(w) ? parseWorkspace(w).path : w);

const INTENT_TITLE = '补充和纠正都会排队。纠正会在下一轮标记给统筹。';

/** 主流 Agent 应用式输入框：上方是运行位置与项目，下方是工具栏与圆形发送按钮 */
export function Composer(props: Props): React.JSX.Element {
  const { workspace, workspaceLocked, busy, targets, allowQueue, allowAttachments } = props;
  const [text, setText] = useState('');
  const [target, setTarget] = useState('');
  const [intent, setIntent] = useState<MessageIntent>('supplement');
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [problems, setProblems] = useState<{ errors: string[]; warnings: string[] }>({ errors: [], warnings: [] });
  const [restoredNote, setRestoredNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const { permission } = useAgentStore();
  const remoteFull = !!props.remoteLabel && permission === 'full';

  const effectiveTarget = targets?.some((t) => t.id === target) ? target : targets?.[targets.length - 1]?.id;
  const noTarget = targets !== undefined && !effectiveTarget;
  const queueing = busy && !!allowQueue;
  const blocked = (busy && !allowQueue) || !!props.disabled || noTarget || !!props.sendBlockedReason;
  const hasContent = !!text.trim() || drafts.length > 0;
  const canSend = !blocked && hasContent;
  // 工具栏只放一个圆形主按钮：运行中输入框为空（或不允许排队）时是停止，有内容时是发送（排队）
  const showStop = busy && !!props.onStop && (!allowQueue || !hasContent);

  // 输入框随内容增高
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent): void => {
      if (!menu.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menuOpen]);

  // 卸载时释放缩略图
  useEffect(() => () => draftsRef.current.forEach(revokePreview), []);

  // 排队消息被退回：放回输入框并说明原因
  // 同一条退回只回填一次（切换对话再切回时 restore 会重新出现）
  const restoreId = props.restore?.id;
  const appliedRestores = useRef(new Set<string>());
  useEffect(() => {
    const r = props.restore;
    if (!r || appliedRestores.current.has(r.id)) return;
    appliedRestores.current.add(r.id);
    setText((cur) => (cur.trim() ? `${r.text}\n\n${cur}` : r.text));
    if (r.drafts.length) {
      const res = addDrafts(draftsRef.current, r.drafts);
      setDrafts(res.list);
      setProblems(res);
    }
    setRestoredNote(r.reason);
    ta.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoreId]);

  const addFiles = async (files: File[]): Promise<void> => {
    if (!files.length) return;
    try {
      const incoming = await Promise.all(files.map((f) => fileToDraft(f)));
      const res = addDrafts(draftsRef.current, incoming);
      incoming.filter((x) => !res.list.includes(x)).forEach(revokePreview);
      setDrafts(res.list);
      setProblems(res);
    } catch (err) {
      setProblems({ errors: [`读取附件失败：${err instanceof Error ? err.message : String(err)}`], warnings: [] });
    }
  };

  const removeDraft = (id: string): void => {
    const it = drafts.find((d) => d.id === id);
    if (it) revokePreview(it);
    setDrafts(drafts.filter((d) => d.id !== id));
    setProblems({ errors: [], warnings: [] });
  };

  const submit = (force = false): void => {
    if (!canSend || (props.holdSend && !force)) return;
    const sentText = text.trim() || '请查看附件。';
    const sentDrafts = drafts;
    const sentIntent = queueing ? intent : undefined;
    setText('');
    setDrafts([]);
    setIntent('supplement');
    setProblems({ errors: [], warnings: [] });
    setRestoredNote(null);
    const r = props.onSend(sentText, { intent: sentIntent, attachments: sentDrafts.map((d) => d.draft) }, effectiveTarget);
    if (!r) return sentDrafts.forEach(revokePreview);
    void r.then((ok) => {
      if (ok) return sentDrafts.forEach(revokePreview);
      // 发送失败：放回输入框（用户已经开始输入新内容时追加在前面）
      setText((cur) => (cur.trim() ? `${text}\n\n${cur}` : text));
      setDrafts((cur) => [...sentDrafts, ...cur]);
    });
  };

  useImperativeHandle(props.handleRef, () => ({ submit: () => submit(true) }));

  const isFileDrag = (e: React.DragEvent): boolean => !!allowAttachments && e.dataTransfer.types.includes('Files');
  const sendTitle = props.sendBlockedReason
    ? props.sendBlockedReason
    : props.holdSend
      ? '请先选择上方的处理方式'
      : queueing
        ? '发送到队列（Enter）'
        : '发送（Enter）';
  const messages = [...problems.errors, ...problems.warnings];

  return (
    <div className="composer-stack">
      {props.notice}
      {restoredNote && (
        <AvailabilityNotice
          tone="neutral"
          icon="rotate"
          actions={<IconButton size="sm" icon="x" label="知道了" onClick={() => setRestoredNote(null)} />}
        >
          {restoredNote}
        </AvailabilityNotice>
      )}
      {messages.length > 0 && (
        <AvailabilityNotice
          tone={problems.errors.length ? 'danger' : 'warn'}
          actions={<IconButton size="sm" icon="x" label="关闭" onClick={() => setProblems({ errors: [], warnings: [] })} />}
        >
          {messages.join('；')}
        </AvailabilityNotice>
      )}
      <div
        className={`composer-card ${busy ? 'is-busy' : ''} ${dragging ? 'is-dragging' : ''}`}
        onDragOver={(e) => {
          if (!isFileDrag(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          if (!isFileDrag(e)) return;
          e.preventDefault();
          setDragging(false);
          void addFiles([...e.dataTransfer.files]);
        }}
      >
        <div className="composer-chips">
          {props.device ?? (
            <Chip icon="monitor" readOnly title="Agent 在本机运行">
              此计算机
            </Chip>
          )}
          <div className="menu-anchor" ref={menu}>
            <Chip
              icon="folder"
              caret={!workspaceLocked}
              title={workspace ? pathOf(workspace) : '选择项目文件夹'}
              disabled={workspaceLocked}
              className={workspace ? undefined : 'is-placeholder'}
              onClick={() => (!workspace && !props.recentWorkspaces.length ? props.onPickWorkspace?.() : setMenuOpen(!menuOpen))}
            >
              {workspace ? displayName(workspace) : '选择文件夹…'}
            </Chip>
            {menuOpen && (
              <Menu width={340}>
                <MenuLabel>选择项目</MenuLabel>
                {props.recentWorkspaces.map((w) => (
                  <MenuItem
                    key={w}
                    icon="folder"
                    hint={pathOf(w)}
                    title={pathOf(w)}
                    checked={w === workspace}
                    onClick={() => (props.onWorkspaceChange?.(w), setMenuOpen(false))}
                  >
                    {displayName(w)}
                  </MenuItem>
                ))}
                {props.recentWorkspaces.length > 0 && <MenuSeparator />}
                <MenuItem icon="plus" onClick={() => (props.onPickWorkspace?.(), setMenuOpen(false))}>
                  {isRemote(workspace) || props.remoteLabel ? '浏览远程文件夹…' : '打开其他文件夹…'}
                </MenuItem>
              </Menu>
            )}
          </div>
          {(dragging || remoteFull || queueing) && (
            <div className="composer-head-end">
              {dragging && <span className="composer-drop-hint">松开即可添加附件</span>}
              {remoteFull && !dragging && (
                <span className="composer-remote-warn" title={`完全访问。Agent 将在 ${props.remoteLabel} 上直接执行命令，无需确认。`}>
                  <Icon name="unlock" size={12} />
                  <span className="composer-remote-warn-text">命令无需确认</span>
                </span>
              )}
              {queueing && (
                <div className="composer-intent" role="group" aria-label="消息类型" title={INTENT_TITLE}>
                  <Segmented<MessageIntent>
                    size="sm"
                    value={intent}
                    onChange={setIntent}
                    options={[
                      { value: 'supplement', label: '补充', title: INTENT_TITLE },
                      { value: 'correction', label: '纠正', title: INTENT_TITLE },
                    ]}
                  />
                </div>
              )}
            </div>
          )}
        </div>
        <div className="composer-body">
          <AttachmentBar items={drafts} onRemove={removeDraft} />
          <textarea
            ref={ta}
            rows={1}
            autoFocus={props.autoFocus}
            value={text}
            disabled={!!props.disabled || noTarget}
            placeholder={
              remoteFull && !props.disabled
                ? `完全访问。Agent 将在 ${props.remoteLabel} 上直接执行命令，无需确认。`
                : queueing
                  ? '补充或纠正本轮任务…'
                  : props.placeholder
            }
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              if (!allowAttachments) return;
              const files = [...e.clipboardData.files];
              if (!files.length) return;
              e.preventDefault();
              void addFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="composer-toolbar">
            {allowAttachments && (
              <>
                <IconButton icon="paperclip" label="添加附件（支持拖放和粘贴）" onClick={() => fileInput.current?.click()} />
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  data-testid="attach-input"
                  onChange={(e) => {
                    void addFiles([...(e.target.files ?? [])]);
                    e.target.value = '';
                  }}
                />
              </>
            )}
            {targets ? (
              <select
                className="composer-target"
                value={effectiveTarget ?? ''}
                disabled={blocked}
                onChange={(e) => setTarget(e.target.value)}
              >
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    发给 {t.label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="composer-footer">{props.footer}</span>
            )}
            <div className="composer-spacer" />
            <PermissionPicker />
            {showStop ? (
              <RoundButton icon="stop" tone="stop" label="停止本轮" onClick={props.onStop} />
            ) : (
              <RoundButton icon="arrowUp" label={sendTitle} disabled={!canSend || !!props.holdSend} onClick={() => submit()} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
