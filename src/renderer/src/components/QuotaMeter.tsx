import { AGENT_LABELS, type AgentId, type AgentQuota, type QuotaWindow } from '@shared/types';
import { useQuotaStore } from '../quotaStore';

type Tone = 'ok' | 'warn' | 'danger';

/** 剩余百分比（取整，限制在 0–100） */
export function remainingPercent(w: QuotaWindow): number {
  const used = Number.isFinite(w.usedPercent) ? w.usedPercent : 0;
  return Math.round(100 - Math.min(100, Math.max(0, used)));
}

function toneOf(remaining: number): Tone {
  if (remaining > 50) return 'ok';
  if (remaining >= 20) return 'warn';
  return 'danger';
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** 重置时间：当天只显示 HH:mm，明天显示“明天 HH:mm”，更远显示 M/D HH:mm */
export function formatReset(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(now);
  const dayDiff = Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() -
      new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) /
      86_400_000,
  );
  if (dayDiff === 0) return hm;
  if (dayDiff === 1) return `明天 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function windowText(w: QuotaWindow | undefined): string {
  if (!w) return '暂无数据';
  const reset = w.resetsAt ? ` · ${w.resetsAt <= Date.now() ? '已到重置时间' : `${formatReset(w.resetsAt)} 重置`}` : '';
  return `剩余 ${remainingPercent(w)}%${reset}`;
}

/** 悬停提示：完整详情 */
export function quotaTitle(agent: AgentId, q: AgentQuota | undefined): string {
  const name = AGENT_LABELS[agent];
  if (!q) return `${name} 剩余额度：加载中…`;
  if (!q.ok) return `${name} 剩余额度不可用：${q.error ?? '请稍后点击刷新重试'}`;
  const lines = [`${name} 剩余额度${q.activeGroup ? `（${q.activeGroup}）` : ''}`];
  lines.push(`5 小时：${windowText(q.fiveHour)}`);
  lines.push(`本周：${windowText(q.weekly)}`);
  if (q.stale) lines.push('来自本地会话记录，可能不是最新，可点击刷新');
  lines.push(`更新于 ${formatReset(q.fetchedAt)}`);
  return lines.join('\n');
}

function Bar({ w, className }: { w: QuotaWindow | undefined; className: string }): React.JSX.Element {
  const r = w ? remainingPercent(w) : null;
  return (
    <span className={`${className}${r === null ? ' empty' : ` quota-${toneOf(r)}`}`}>
      <span className="quota-fill" style={{ width: `${r ?? 0}%` }} />
    </span>
  );
}

interface Props {
  agent: AgentId;
  /**
   * detail：两条细进度条 + 文字（配置页卡片）
   * compact：一行文字“5h 33% · 周 66%”（模型菜单）
   * pill：模型名后的紧凑数字“26% · 65%”（输入框 Agent 栏）；输入框过窄时由样式回退为 mini
   * mini：两条叠放的迷你条（宽 12px）
   */
  variant?: 'detail' | 'compact' | 'pill' | 'mini';
}

export function QuotaMeter({ agent, variant = 'detail' }: Props): React.JSX.Element {
  const { quota } = useQuotaStore();
  const q = quota?.[agent];
  const title = quotaTitle(agent, q);

  if (variant === 'pill') {
    const num = (w: QuotaWindow | undefined): React.JSX.Element => {
      const r = w ? remainingPercent(w) : null;
      return <span className={r === null ? 'quota-num empty' : `quota-num quota-${toneOf(r)}`}>{r === null ? '—' : `${r}%`}</span>;
    };
    const off = !!q && !q.ok;
    return (
      <span className={`quota-pill${q?.stale ? ' stale' : ''}${off ? ' off' : ''}`} title={title}>
        <span className="quota-pill-nums">
          {off ? (
            '—'
          ) : (
            <>
              {num(q?.fiveHour)}
              <span className="quota-pill-dot">·</span>
              {num(q?.weekly)}
            </>
          )}
        </span>
        {/* 窄输入框下显示迷你条，宽输入框下隐藏 */}
        <span className="quota-mini">
          {off ? '—' : (
            <>
              <Bar w={q?.fiveHour} className="quota-mini-bar" />
              <Bar w={q?.weekly} className="quota-mini-bar" />
            </>
          )}
        </span>
      </span>
    );
  }

  if (variant === 'mini') {
    if (q && !q.ok) {
      return (
        <span className="quota-mini off" title={title}>
          —
        </span>
      );
    }
    return (
      <span className={`quota-mini${q?.stale ? ' stale' : ''}`} title={title}>
        <Bar w={q?.fiveHour} className="quota-mini-bar" />
        <Bar w={q?.weekly} className="quota-mini-bar" />
      </span>
    );
  }

  if (variant === 'compact') {
    const num = (w: QuotaWindow | undefined): React.JSX.Element => {
      const r = w ? remainingPercent(w) : null;
      return <span className={r === null ? 'quota-num empty' : `quota-num quota-${toneOf(r)}`}>{r === null ? '—' : `${r}%`}</span>;
    };
    return (
      <span className={`quota-compact${q?.stale ? ' stale' : ''}`} title={title}>
        {q && !q.ok ? (
          <span className="quota-compact-off">剩余额度 —</span>
        ) : (
          <>
            剩余 5 小时 {num(q?.fiveHour)} · 本周 {num(q?.weekly)}
          </>
        )}
      </span>
    );
  }

  // detail
  if (q && !q.ok) {
    return (
      <div className="quota-detail" title={title}>
        <div className="quota-error">额度：{q.error ?? '暂不可用，请点击刷新重试'}</div>
      </div>
    );
  }
  const row = (label: string, w: QuotaWindow | undefined): React.JSX.Element => (
    <div className="quota-line">
      <div className="quota-line-text">
        <span className="quota-line-label">{label}</span>
        <span className="quota-line-value">{q ? windowText(w) : '加载中…'}</span>
      </div>
      <Bar w={w} className="quota-bar" />
    </div>
  );
  return (
    <div className="quota-detail" title={title}>
      {row('5 小时', q?.fiveHour)}
      {row('本周', q?.weekly)}
      {(q?.activeGroup || q?.stale) && (
        <div className="quota-meta">
          {q.activeGroup && <span>{q.activeGroup}</span>}
          {q.stale && <span className="quota-stale">来自本地记录，可刷新</span>}
        </div>
      )}
    </div>
  );
}
