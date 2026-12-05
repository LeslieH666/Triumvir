import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Chip, Menu, MenuItem, MenuLabel, MenuSeparator, RoundButton } from '../ui';
import { PermissionPicker } from './PermissionPicker';

export interface ComposerTarget {
  id: string;
  label: string;
}

interface Props {
  /** 当前工作区；locked 表示已开始的对话，不能再更换 */
  workspace: string;
  workspaceLocked: boolean;
  recentWorkspaces: string[];
  onWorkspaceChange?(dir: string): void;
  onPickWorkspace?(): void;
  busy: boolean;
  disabled?: boolean;
  placeholder: string;
  /** 底部左侧的说明，如“Claude 主导 · Codex · Gemini” */
  footer?: React.ReactNode;
  /** 工作流追问：可选择发给哪个节点 */
  targets?: ComposerTarget[];
  onSend(text: string, targetId?: string): void;
  onStop?(): void;
  autoFocus?: boolean;
}

export const baseName = (p: string): string => p.replace(/\/+$/, '').split('/').pop() || p;

/** 主流 Agent 应用式输入框：上方是运行位置与项目，下方是工具栏与圆形发送按钮 */
export function Composer(props: Props): React.JSX.Element {
  const { workspace, workspaceLocked, busy, targets } = props;
  const [text, setText] = useState('');
  const [target, setTarget] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const effectiveTarget = targets?.some((t) => t.id === target) ? target : targets?.[targets.length - 1]?.id;
  const blocked = busy || !!props.disabled || (targets !== undefined && !effectiveTarget);
  const canSend = !blocked && !!text.trim();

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

  const send = (): void => {
    if (!canSend) return;
    props.onSend(text.trim(), effectiveTarget);
    setText('');
  };

  return (
    <div className={`composer-card ${busy ? 'is-busy' : ''}`}>
      <div className="composer-chips">
        <Chip icon="monitor" readOnly title="Agent 在本机运行">
          此计算机
        </Chip>
        <div className="menu-anchor" ref={menu}>
          <Chip
            icon="folder"
            caret={!workspaceLocked}
            title={workspace}
            disabled={workspaceLocked}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {baseName(workspace)}
          </Chip>
          {menuOpen && (
            <Menu width={340}>
              <MenuLabel>选择项目</MenuLabel>
              {props.recentWorkspaces.map((w) => (
                <MenuItem
                  key={w}
                  icon="folder"
                  hint={w}
                  title={w}
                  checked={w === workspace}
                  onClick={() => (props.onWorkspaceChange?.(w), setMenuOpen(false))}
                >
                  {baseName(w)}
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem icon="plus" onClick={() => (props.onPickWorkspace?.(), setMenuOpen(false))}>
                打开其他文件夹…
              </MenuItem>
            </Menu>
          )}
        </div>
      </div>
      <div className="composer-body">
        <textarea
          ref={ta}
          rows={1}
          autoFocus={props.autoFocus}
          value={text}
          disabled={blocked && !busy}
          placeholder={props.placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="composer-toolbar">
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
          {busy && props.onStop ? (
            <RoundButton icon="stop" tone="stop" label="停止" onClick={props.onStop} />
          ) : (
            <RoundButton icon="arrowUp" label="发送（Enter）" disabled={!canSend} onClick={send} />
          )}
        </div>
      </div>
    </div>
  );
}
