import { useEffect, useRef, useState } from 'react';
import type { PermissionMode } from '@shared/types';
import { setPermissionMode, useAgentStore } from '../agentStore';
import { Icon, Menu, MenuLabel, type IconName } from '../ui';

export const PERMISSION_OPTIONS: { value: PermissionMode; label: string; icon: IconName; desc: string }[] = [
  {
    value: 'ask',
    label: '始终询问',
    icon: 'shield',
    desc: '修改文件、运行命令前都请你批准。Codex 限制在工作区内且不联网',
  },
  {
    value: 'auto',
    label: '自动审批',
    icon: 'shieldCheck',
    desc: '工作区内的常规操作自动放行；删除、推送、sudo、写入工作区外等高风险操作仍会询问',
  },
  {
    value: 'full',
    label: '完全访问',
    icon: 'unlock',
    desc: '不再询问，Agent 可以执行任何操作、访问工作区以外的文件。只在信任的任务中使用',
  },
];

/** 输入框右下角的权限审批模式切换；对新的操作立即生效（包括正在运行的任务） */
export function PermissionPicker(): React.JSX.Element {
  const { permission } = useAgentStore();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const cur = PERMISSION_OPTIONS.find((o) => o.value === permission) ?? PERMISSION_OPTIONS[1];

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <div className="menu-anchor" ref={wrap}>
      <button
        type="button"
        className={`permission-btn permission-${cur.value}`}
        title={`权限：${cur.label}（点击切换）`}
        onClick={() => setOpen(!open)}
      >
        <Icon name={cur.icon} size={13} />
        {cur.label}
        <Icon name="chevron" size={11} className="ui-chip-caret" />
      </button>
      {open && (
        <Menu width={300} className="permission-menu">
          <MenuLabel>权限审批</MenuLabel>
          {PERMISSION_OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={o.value === permission}
              className={`permission-option permission-${o.value} ${o.value === permission ? 'is-checked' : ''}`}
              onClick={() => (void setPermissionMode(o.value), setOpen(false))}
            >
              <Icon name={o.icon} size={15} className="permission-option-icon" />
              <span className="permission-option-text">
                <span className="permission-option-label">{o.label}</span>
                <span className="permission-option-desc">{o.desc}</span>
              </span>
              <span className="permission-option-check">{o.value === permission && <Icon name="check" size={14} />}</span>
            </button>
          ))}
        </Menu>
      )}
    </div>
  );
}
