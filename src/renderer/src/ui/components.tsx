/**
 * Triumvir UI · 基础组件
 *
 * 所有界面都应从这里取控件，而不是手写 className：
 * 颜色、圆角、阴影统一来自 tokens.css 的语义令牌，浅色 / 深色自动适配。
 */
import { forwardRef, useEffect, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react';
import type { NodeRunState, RunStatus } from '@shared/types';
import { Icon, type IconName } from './Icon';

const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(' ');

/* ---------------- Button ---------------- */
export type ButtonVariant = 'primary' | 'secondary' | 'soft' | 'ghost' | 'danger' | 'link';
export type Size = 'sm' | 'md';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: Size;
  icon?: IconName;
  /** 胶囊形（如画布操作坞中的添加按钮） */
  pill?: boolean;
}

/** 按钮：primary 为品牌紫（代表“你”的主要操作），danger 为柔和红底 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, pill, className, children, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx('ui-btn', `ui-btn-${variant}`, `ui-btn-${size}`, pill && 'ui-btn-pill', className)}
      {...rest}
    >
      {icon && <Icon name={icon} size={size === 'sm' ? 13 : 14} />}
      {children}
    </button>
  );
});

/* ---------------- IconButton ---------------- */
interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName;
  /** 无障碍名称，同时作为悬停提示 */
  label: string;
  size?: Size;
  active?: boolean;
}

export function IconButton({ icon, label, size = 'md', active, className, ...rest }: IconButtonProps): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx('ui-icon-btn', `ui-icon-btn-${size}`, active && 'is-active', className)}
      {...rest}
    >
      <Icon name={icon} size={size === 'sm' ? 13 : 16} />
    </button>
  );
}

/* ---------------- RoundButton（发送 / 运行 / 停止） ---------------- */
interface RoundButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName;
  label: string;
  /** stop：墨色停止键；accent：品牌紫 */
  tone?: 'accent' | 'stop';
}

export function RoundButton({ icon, label, tone = 'accent', className, ...rest }: RoundButtonProps): React.JSX.Element {
  return (
    <button type="button" aria-label={label} title={label} className={cx('ui-round-btn', `ui-round-${tone}`, className)} {...rest}>
      <Icon name={icon} size={icon === 'stop' ? 12 : icon === 'play' ? 13 : 16} className={icon === 'play' ? 'ui-play' : undefined} />
    </button>
  );
}

/* ---------------- Segmented ---------------- */
export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: IconName;
  title?: string;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
  stretch,
  className,
}: {
  value: T | null;
  options: SegmentedOption<T>[];
  onChange(v: T): void;
  size?: Size;
  /** 平分整行宽度 */
  stretch?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <div role="tablist" className={cx('ui-segmented', `ui-segmented-${size}`, stretch && 'is-stretch', className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          title={o.title}
          className={cx(value === o.value && 'is-on')}
          onClick={() => onChange(o.value)}
        >
          {o.icon && <Icon name={o.icon} size={14} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ---------------- Chip ---------------- */
interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: IconName;
  /** 带下拉箭头 */
  caret?: boolean;
  /** 纯展示，不可点击 */
  readOnly?: boolean;
}

/** 输入框 / 操作坞顶部的轻量标签：运行位置、项目等 */
export function Chip({ icon, caret, readOnly, className, children, ...rest }: ChipProps): React.JSX.Element {
  const inner = (
    <>
      {icon && <Icon name={icon} size={13} />}
      <span className="ui-chip-text">{children}</span>
      {caret && <Icon name="chevron" size={12} className="ui-chip-caret" />}
    </>
  );
  if (readOnly) return <span className={cx('ui-chip', 'is-static', className)} title={rest.title}>{inner}</span>;
  return (
    <button type="button" className={cx('ui-chip', className)} {...rest}>
      {inner}
    </button>
  );
}

/* ---------------- Card ---------------- */
interface CardProps extends HTMLAttributes<HTMLDivElement> {
  padding?: 'none' | 'sm' | 'md';
  /** 悬停反馈（可点击的卡片） */
  interactive?: boolean;
  elevated?: boolean;
}

export function Card({ padding = 'md', interactive, elevated, className, ...rest }: CardProps): React.JSX.Element {
  return (
    <div
      className={cx('ui-card', `ui-card-pad-${padding}`, interactive && 'is-interactive', elevated && 'is-elevated', className)}
      {...rest}
    />
  );
}

/* ---------------- Menu ---------------- */
export function Menu({
  children,
  placement = 'top',
  width,
  className,
}: {
  children: ReactNode;
  /** top：在触发元素上方展开（输入框中使用） */
  placement?: 'top' | 'bottom';
  width?: number;
  className?: string;
}): React.JSX.Element {
  return (
    <div role="menu" className={cx('ui-menu', `ui-menu-${placement}`, className)} style={width ? { width } : undefined}>
      {children}
    </div>
  );
}

export function MenuLabel({ children, action }: { children: ReactNode; action?: ReactNode }): React.JSX.Element {
  return (
    <div className="ui-menu-label">
      <span>{children}</span>
      {action}
    </div>
  );
}

export function MenuItem({
  icon,
  children,
  hint,
  checked,
  onClick,
  title,
}: {
  icon?: IconName;
  children: ReactNode;
  /** 右侧的次要说明，如路径（过长时从左侧省略） */
  hint?: string;
  checked?: boolean;
  onClick?(): void;
  title?: string;
}): React.JSX.Element {
  return (
    <button type="button" role="menuitem" className={cx('ui-menu-item', checked && 'is-checked')} onClick={onClick} title={title}>
      <span className="ui-menu-icon">{icon && <Icon name={icon} size={14} />}</span>
      <span className="ui-menu-text">{children}</span>
      {hint && (
        <span className="ui-menu-hint">
          <bdi>{hint}</bdi>
        </span>
      )}
      <span className="ui-menu-check">{checked && <Icon name="check" size={14} />}</span>
    </button>
  );
}

export const MenuSeparator = (): React.JSX.Element => <div className="ui-menu-sep" role="separator" />;

/* ---------------- Pill / StatusDot ---------------- */
export type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger';

export function Pill({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }): React.JSX.Element {
  return <span className={cx('ui-pill', `ui-tone-${tone}`, className)}>{children}</span>;
}

export function StatusDot({ tone = 'neutral', pulse, title }: { tone?: Tone; pulse?: boolean; title?: string }): React.JSX.Element {
  return <span className={cx('ui-dot', `ui-tone-${tone}`, pulse && 'is-pulse')} title={title} />;
}

const NODE_TONE: Record<NodeRunState, Tone> = {
  pending: 'neutral',
  running: 'accent',
  waiting: 'warn',
  done: 'ok',
  failed: 'danger',
  skipped: 'neutral',
  interrupted: 'warn',
};
const RUN_TONE: Record<RunStatus, Tone> = {
  running: 'ok',
  done: 'ok',
  failed: 'danger',
  cancelled: 'warn',
  interrupted: 'warn',
};
/** 节点运行状态 → 色调 */
export const nodeTone = (s: NodeRunState | undefined): Tone => (s ? NODE_TONE[s] : 'neutral');
/** 整体运行状态 → 色调 */
export const runTone = (s: RunStatus): Tone => RUN_TONE[s];

/* ---------------- Banner ---------------- */
export function Banner({
  tone = 'danger',
  icon = 'alert',
  children,
  onClose,
  className,
}: {
  tone?: Tone;
  icon?: IconName;
  children: ReactNode;
  onClose?(): void;
  className?: string;
}): React.JSX.Element {
  return (
    <div role="alert" className={cx('ui-banner', `ui-tone-${tone}`, className)}>
      <Icon name={icon} size={14} />
      <div className="ui-banner-body">{children}</div>
      {onClose && (
        <button type="button" className="ui-banner-close" aria-label="关闭" onClick={onClose}>
          <Icon name="x" size={13} />
        </button>
      )}
    </div>
  );
}

/* ---------------- ActionCard（审批 / 权限） ---------------- */
/**
 * 需要你做决定的卡片：人工确认用品牌紫（你的决定），
 * Agent 请求权限用琥珀色（提醒注意风险）。
 */
export function ActionCard({
  tone = 'accent',
  icon,
  title,
  detail,
  children,
  className,
}: {
  tone?: 'accent' | 'warn';
  icon: IconName;
  title: ReactNode;
  /** 命令或路径等原文，等宽显示 */
  detail?: string;
  /** 操作按钮或处理结果 */
  children?: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cx('ui-action-card', `ui-tone-${tone}`, className)}>
      <div className="ui-action-title">
        <Icon name={icon} size={14} className="ui-action-icon" />
        <span>{title}</span>
      </div>
      {detail && <pre className="ui-action-detail">{detail}</pre>}
      {children && <div className="ui-action-footer">{children}</div>}
    </div>
  );
}

/* ---------------- Field / Section ---------------- */
export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }): React.JSX.Element {
  return (
    <label className="ui-field">
      <span className="ui-field-label">{label}</span>
      {children}
      {hint && <span className="ui-field-hint">{hint}</span>}
    </label>
  );
}

/** 侧栏 / 面板里的小节：小号标题 + 可选的右侧操作 */
export function Section({
  title,
  action,
  children,
  className,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <section className={cx('ui-section', className)}>
      <h3 className="ui-section-title">
        <span>{title}</span>
        {action}
      </h3>
      {children}
    </section>
  );
}

/* ---------------- Dialog ---------------- */
/**
 * 模态对话框：遮罩 + 居中卡片，Esc 或点遮罩关闭。
 * inline：不加遮罩，直接嵌在页面里（组件库展示用）。
 */
export function Dialog({
  title,
  children,
  footer,
  onClose,
  width = 520,
  inline,
  className,
}: {
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose?(): void;
  width?: number;
  inline?: boolean;
  className?: string;
}): React.JSX.Element {
  useEffect(() => {
    if (inline || !onClose) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inline, onClose]);
  const card = (
    <div
      role="dialog"
      aria-modal={!inline}
      aria-label={typeof title === 'string' ? title : undefined}
      className={cx('ui-dialog', className)}
      style={{ width }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ui-dialog-head">
        <span className="ui-dialog-title">{title}</span>
        {onClose && (
          <button type="button" className="ui-banner-close" aria-label="关闭" onClick={onClose}>
            <Icon name="x" size={13} />
          </button>
        )}
      </div>
      <div className="ui-dialog-body">{children}</div>
      {footer && <div className="ui-dialog-foot">{footer}</div>}
    </div>
  );
  if (inline) return card;
  return (
    <div className="ui-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      {card}
    </div>
  );
}
