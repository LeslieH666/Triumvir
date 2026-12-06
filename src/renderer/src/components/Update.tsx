import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { UpdateSettings, UpdateStatus } from '@shared/types';
import { Button, Icon, IconButton, Pill, Section, Segmented } from '../ui';
import {
  CHANNEL_LABELS,
  checkUpdate,
  downloadUpdate,
  formatBytes,
  githubReleasesUrl,
  githubRepoOf,
  installUpdate,
  isBetaVersion,
  saveUpdateSettings,
  useUpdate,
  validateSource,
  type UpdateAction,
} from '../updateStore';
import { CopyButton } from './CopyButton';

// ================= 侧栏左下角的更新按钮 =================

type ButtonLook = { label: string; tone: 'quiet' | 'accent' | 'warn'; title: string };

/** 按钮在各阶段的文字与外观 */
export function updateButtonLook(s: UpdateStatus | null): ButtonLook {
  const ver = s?.currentVersion ? `v${s.currentVersion}` : '';
  if (!s) return { label: ver, tone: 'quiet', title: '应用更新' };
  switch (s.phase) {
    case 'available':
      return { label: '更新', tone: 'accent', title: `有新版本 v${s.version ?? ''}，点击查看` };
    case 'downloading':
      return { label: `${Math.round((s.progress ?? 0) * 100)}%`, tone: 'accent', title: `正在下载 v${s.version ?? ''}` };
    case 'ready':
      return { label: '重启以更新', tone: 'accent', title: `v${s.version ?? ''} 已下载，重启即可完成更新` };
    case 'installing':
      return { label: '正在更新…', tone: 'accent', title: '正在安装更新' };
    case 'error':
      return { label: '更新失败', tone: 'warn', title: s.error ? `更新失败：${s.error}` : '更新失败' };
    case 'checking':
      return { label: ver, tone: 'quiet', title: '正在检查更新…' };
    case 'unsupported':
      return { label: ver, tone: 'quiet', title: '开发模式不支持更新' };
    default:
      return { label: ver, tone: 'quiet', title: `当前版本 ${ver}，点击检查更新` };
  }
}

/** 下载进度环 */
export function ProgressRing({ value, size = 14 }: { value: number; size?: number }): React.JSX.Element {
  const r = (size - 3) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(1, value));
  return (
    <svg className="update-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="progressbar" aria-valuenow={Math.round(v * 100)} aria-valuemin={0} aria-valuemax={100}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={2} className="update-ring-track" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={2}
        strokeLinecap="round"
        className="update-ring-fill"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - v)}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

export function UpdateButtonView({
  status,
  open,
  onClick,
  buttonRef,
}: {
  status: UpdateStatus | null;
  open?: boolean;
  onClick(): void;
  buttonRef?: React.Ref<HTMLButtonElement>;
}): React.JSX.Element {
  const look = updateButtonLook(status);
  const phase = status?.phase;
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`update-btn tone-${look.tone} ${open ? 'is-open' : ''} ${phase ? `phase-${phase}` : ''}`}
      title={look.title}
      aria-label={look.label ? `${look.title}（${look.label}）` : look.title}
      aria-expanded={open}
      onClick={onClick}
    >
      {phase === 'downloading' ? (
        <ProgressRing value={status?.progress ?? 0} />
      ) : phase === 'error' ? (
        <Icon name="alert" size={13} />
      ) : phase === 'checking' || phase === 'installing' ? (
        <Icon name="rotate" size={13} className="update-spin" />
      ) : phase === 'available' || phase === 'ready' ? (
        <span className="update-dot" aria-hidden />
      ) : (
        <Icon name="arrowUp" size={13} className="update-idle-icon" />
      )}
      {look.label && <span className="update-btn-label">{look.label}</span>}
    </button>
  );
}

/** 连接到 updateStore 的按钮 + 弹出卡片 */
export function UpdateEntry(): React.JSX.Element {
  const { status, busy, error } = useUpdate();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <>
      <UpdateButtonView status={status} open={open} onClick={() => setOpen(!open)} buttonRef={btn} />
      {open && (
        <UpdatePopover anchor={btn} onClose={() => setOpen(false)}>
          <UpdateCardView
            status={status}
            busy={busy}
            error={error}
            onCheck={() => void checkUpdate()}
            onDownload={() => void downloadUpdate()}
            onInstall={() => void installUpdate()}
            onLater={() => setOpen(false)}
          />
        </UpdatePopover>
      )}
    </>
  );
}

/** 固定定位的弹层（侧栏 overflow 隐藏，不能用绝对定位） */
function UpdatePopover({ anchor, onClose, children }: { anchor: React.RefObject<HTMLElement | null>; onClose(): void; children: React.ReactNode }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  useLayoutEffect(() => {
    const place = (): void => {
      const r = anchor.current?.getBoundingClientRect();
      if (r) setPos({ left: Math.max(8, r.left), bottom: Math.max(8, window.innerHeight - r.top + 6) });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor]);
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.current?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => (window.removeEventListener('mousedown', onDown), window.removeEventListener('keydown', onKey));
  }, [anchor, onClose]);
  return (
    <div ref={ref} className="update-pop" style={pos ? { left: pos.left, bottom: pos.bottom } : { visibility: 'hidden' }}>
      {children}
    </div>
  );
}

// ================= 更新卡片 =================

const time = (ts?: number): string => (ts ? new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

const HEADLINES: Record<UpdateStatus['phase'], string> = {
  idle: '应用更新',
  checking: '正在检查更新…',
  'up-to-date': '已是最新版本',
  available: '有新版本可用',
  downloading: '正在下载更新…',
  ready: '更新已就绪',
  installing: '正在安装更新…',
  error: '更新失败',
  unsupported: '应用更新',
};

export function UpdateCardView({
  status,
  busy,
  error,
  onCheck,
  onDownload,
  onInstall,
  onLater,
  inline,
}: {
  status: UpdateStatus | null;
  busy?: UpdateAction | null;
  error?: string | null;
  onCheck(): void;
  onDownload(): void;
  onInstall(): void;
  onLater(): void;
  inline?: boolean;
}): React.JSX.Element {
  const phase = status?.phase ?? 'unsupported';
  const unsupported = !status || phase === 'unsupported';
  const hasNew = phase === 'available' || phase === 'downloading' || phase === 'ready' || phase === 'installing';
  const delta = formatBytes(status?.downloadBytes);
  const full = formatBytes(status?.fullBytes);
  const checking = phase === 'checking' || busy === 'check';

  return (
    <div className={`update-card ${inline ? 'is-inline' : ''}`} role="dialog" aria-label="应用更新">
      <div className="update-card-head">
        <span className="update-card-title">{HEADLINES[phase]}</span>
        {status && <Pill tone={status.channel === 'beta' ? 'warn' : 'neutral'}>{CHANNEL_LABELS[status.channel]}</Pill>}
      </div>

      <div className="update-versions">
        <span>
          当前 <b>{status?.currentVersion ? `v${status.currentVersion}` : '—'}</b>
        </span>
        {hasNew && status?.version && (
          <>
            <Icon name="arrowRight" size={12} />
            <span>
              新版本 <b className="update-new-ver">v{status.version}</b>
            </span>
          </>
        )}
      </div>

      {unsupported && (
        <div className="update-note muted small">开发模式不支持更新。请使用打包安装的 Triumvir（npm run dist 或安装包）。</div>
      )}

      {hasNew && (delta || full) && (
        <div className="update-sizes muted small">
          {delta && (
            <span>
              增量 <b>{delta}</b>
            </span>
          )}
          {delta && full && <span className="update-sep">·</span>}
          {full && <span>完整 {full}</span>}
          {status?.releasedAt ? <span className="update-sep">· {time(status.releasedAt)} 发布</span> : null}
        </div>
      )}

      {phase === 'downloading' && (
        <div className="update-progress" aria-label="下载进度">
          <div className="update-progress-bar">
            <span style={{ width: `${Math.round((status?.progress ?? 0) * 100)}%` }} />
          </div>
          <span className="small muted">{Math.round((status?.progress ?? 0) * 100)}%</span>
        </div>
      )}

      {hasNew && status?.notes?.trim() && (
        <div className="update-notes md">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => (
                <a href={href} onClick={(e) => (e.preventDefault(), href && void window.hub.openUrl?.(href))}>
                  {children}
                </a>
              ),
            }}
          >
            {status.notes}
          </ReactMarkdown>
        </div>
      )}

      {phase === 'ready' && <div className="update-note small">重启后完成更新。运行中的任务会在重启前请你确认。</div>}
      {phase === 'error' && status?.error && <div className="update-error small">{status.error}</div>}
      {error && error !== (phase === 'error' ? status?.error : undefined) && <div className="update-error small">{error}</div>}
      {!unsupported && !hasNew && status?.checkedAt ? <div className="muted small">上次检查：{time(status.checkedAt)}</div> : null}

      <div className="update-actions">
        {hasNew ? (
          <>
            <Button size="sm" variant="ghost" onClick={onLater}>
              稍后
            </Button>
            {phase === 'available' && (
              <Button size="sm" variant="primary" disabled={busy === 'download'} onClick={onDownload}>
                下载更新
              </Button>
            )}
            {phase === 'downloading' && (
              <Button size="sm" variant="primary" disabled>
                下载中…
              </Button>
            )}
            {(phase === 'ready' || phase === 'installing') && (
              <Button size="sm" variant="primary" disabled={busy === 'install' || phase === 'installing'} onClick={onInstall}>
                重启以更新
              </Button>
            )}
          </>
        ) : (
          <Button size="sm" variant={phase === 'error' ? 'primary' : 'secondary'} icon="rotate" disabled={unsupported || checking} onClick={onCheck}>
            {checking ? '检查中…' : phase === 'error' ? '重试' : '立即检查'}
          </Button>
        )}
      </div>
    </div>
  );
}

// ================= 配置页「更新」区块 =================

const INTERVALS = [
  { v: 0, label: '仅手动检查' },
  { v: 1, label: '每 1 小时' },
  { v: 4, label: '每 4 小时' },
  { v: 12, label: '每 12 小时' },
  { v: 24, label: '每天' },
];

export function UpdatePanel(): React.JSX.Element {
  const { status, settings, busy, error } = useUpdate();
  return (
    <UpdatePanelView
      status={status}
      settings={settings}
      busy={busy}
      error={error}
      onSave={(s) => void saveUpdateSettings(s)}
      onCheck={() => void checkUpdate()}
      onPick={() => window.hub.pickDirectory()}
    />
  );
}

export function UpdatePanelView({
  status,
  settings,
  busy,
  error,
  onSave,
  onCheck,
  onPick,
}: {
  status: UpdateStatus | null;
  settings: UpdateSettings | null;
  busy?: UpdateAction | null;
  error?: string | null;
  onSave(s: UpdateSettings): void;
  onCheck(): void;
  onPick(): Promise<string | null>;
}): React.JSX.Element {
  const [source, setSource] = useState(settings?.source ?? '');
  const [sourceError, setSourceError] = useState<string | null>(null);
  useEffect(() => setSource(settings?.source ?? ''), [settings?.source]);

  if (!settings) {
    return (
      <Section title="更新">
        <div className="muted small">{status?.phase === 'unsupported' ? '开发模式不支持更新。' : '正在读取更新设置…'}</div>
      </Section>
    );
  }
  const save = (patch: Partial<UpdateSettings>): void => onSave({ ...settings, ...patch });
  const commitSource = (value = source): void => {
    const v = value.trim();
    const bad = validateSource(v);
    setSourceError(bad);
    if (!bad && v !== settings.source) save({ source: v });
  };
  const intervals = INTERVALS.some((i) => i.v === settings.checkIntervalHours)
    ? INTERVALS
    : [...INTERVALS, { v: settings.checkIntervalHours, label: `每 ${settings.checkIntervalHours} 小时` }];
  const toStableFromBeta = settings.channel === 'stable' && isBetaVersion(status?.currentVersion);
  const checking = status?.phase === 'checking' || busy === 'check';
  // 生效来源按已保存的设置判断（输入框里未提交的草稿不算）
  const repo = githubRepoOf(settings.source);
  const sourceLabel = status?.sourceLabel?.trim();

  return (
    <Section title="更新" className="update-panel">
      <div className="form-row">
        <span className="form-label">通道</span>
        <div className="form-control">
          <Segmented<UpdateSettings['channel']>
            stretch
            value={settings.channel}
            onChange={(channel) => save({ channel })}
            options={[
              { value: 'stable', label: CHANNEL_LABELS.stable },
              { value: 'beta', label: CHANNEL_LABELS.beta },
            ]}
          />
        </div>
      </div>
      {toStableFromBeta && <div className="form-hint form-hint-warn">切换到正式版将在下一个正式版发布时生效。</div>}

      <div className="form-block">
        <label className="form-label" htmlFor="update-source">
          更新来源
        </label>
        <div className="form-inline">
          <input
            id="update-source"
            value={source}
            placeholder="留空使用官方 GitHub 发布（LeslieH666/Triumvir）"
            spellCheck={false}
            onChange={(e) => setSource(e.target.value)}
            onBlur={() => commitSource()}
            onKeyDown={(e) => e.key === 'Enter' && commitSource()}
          />
          <IconButton
            size="sm"
            icon="folder"
            label="选择本机文件夹"
            onClick={() =>
              void onPick().then((dir) => {
                if (dir) (setSource(dir), commitSource(dir));
              })
            }
          />
        </div>
        {sourceError ? (
          <div className="form-hint form-hint-error">{sourceError}</div>
        ) : (
          <div className="form-hint">可填写其他 GitHub 仓库的地址、共享更新地址，或选择本机的更新文件夹。</div>
        )}
        {repo ? (
          <div className="update-source-info small">
            <Icon name="box" size={12} />
            <span className="update-source-label" title={`来自 GitHub · ${repo}`}>
              来自 GitHub · {repo}
            </span>
            <a
              className="update-source-link"
              href={githubReleasesUrl(repo)}
              onClick={(e) => (e.preventDefault(), void window.hub?.openUrl?.(githubReleasesUrl(repo)))}
            >
              发布页
              <Icon name="external" size={11} />
            </a>
          </div>
        ) : sourceLabel ? (
          <div className="update-source-info small">
            <Icon name="box" size={12} />
            <span className="update-source-label" title={sourceLabel}>
              {sourceLabel}
            </span>
          </div>
        ) : null}
      </div>

      <div className="form-row">
        <label className="form-label" htmlFor="update-interval">
          自动检查
        </label>
        <div className="form-control">
          <select id="update-interval" value={settings.checkIntervalHours} onChange={(e) => save({ checkIntervalHours: Number(e.target.value) })}>
            {intervals.map((i) => (
              <option key={i.v} value={i.v}>
                {i.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <label className="form-check">
        <input type="checkbox" checked={settings.autoDownload} onChange={(e) => save({ autoDownload: e.target.checked })} />
        <span>发现新版本后自动在后台下载</span>
      </label>

      <label className="form-check">
        <input type="checkbox" checked={settings.serveOnLan} onChange={(e) => save({ serveOnLan: e.target.checked })} />
        <span>在局域网共享发布目录</span>
      </label>
      {settings.serveOnLan && (
        <div className="form-indent">
          {status?.lanUrl ? (
            <>
              <div className="copy-field">
                <code className="copy-field-text" title={status.lanUrl}>
                  {status.lanUrl}
                </code>
                <CopyButton text={status.lanUrl} label="复制地址" />
              </div>
              <div className="form-hint">在其他设备的「更新来源」里填写这个地址。</div>
            </>
          ) : (
            <div className="form-hint">共享已开启，正在获取本机局域网地址…</div>
          )}
        </div>
      )}

      {error && <div className="form-hint form-hint-error">{error}</div>}
      <div className="update-panel-foot">
        <span className="muted small update-panel-state">
          {status ? (
            <>
              v{status.currentVersion}
              {status.phase === 'available' || status.phase === 'ready' ? ` · 新版本 v${status.version ?? ''}` : status.phase === 'up-to-date' ? ' · 已是最新' : ''}
            </>
          ) : null}
        </span>
        <Button size="sm" variant="secondary" icon="rotate" disabled={checking || status?.phase === 'unsupported'} onClick={onCheck}>
          {checking ? '检查中…' : '立即检查'}
        </Button>
      </div>
    </Section>
  );
}
