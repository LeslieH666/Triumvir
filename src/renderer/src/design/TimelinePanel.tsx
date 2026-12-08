/**
 * 时间轴面板（选中视频卡片时显示在右侧）：
 * - 镜头条与镜头列表：调整时长、顺序、转场，编辑字幕——全部本地补丁，不调用 Agent，不消耗额度；
 * - 单镜头：沙箱逐帧预览（虚拟时钟）/ 成片镜头预览、重做（切到底部操作坞）、渲染；
 *   代码镜头本地渲染；AI 镜头只能走 Gemini API 按量付费，没有 Key 时显示「去设置」，有 Key 时每次渲染都经价格确认弹窗；
 * - 整片：合成进度、预览播放、导出。
 */
import { useEffect, useMemo, useState } from 'react';
import type { DesignOp, DesignProject, GeminiVideoRoute, Patch, VideoCard, VideoOverlay, VideoShot } from '@shared/design/types';
import { Banner, Button, Icon, IconButton, Pill, Section, Segmented } from '../ui';
import { designApi, IMAGE_API_CONFIG_CHANGED } from './api';
import { useAssetUrl, useAssetUrls } from './assets';
import type { VideoTarget } from './context';
import { runningVideoTasks, useDesign, type TaskInfo } from './designStore';
import { useGenerateWithPrice } from './PriceConfirm';
import { VideoPreviewFrame } from './VideoPreviewFrame';
import {
  AI_SECONDS,
  FPS,
  MAX_FADE,
  PAID_VIDEO_NOTICE,
  SHOT_KIND_LABELS,
  SHOT_STATUS_LABELS,
  addSubtitlePatch,
  compositionFormat,
  fmtSec,
  moveShotPatch,
  readyShots,
  removeOverlayPatch,
  setOverlayPatch,
  setShotDurationPatch,
  setTransitionPatch,
  shotStatus,
  shotThumbAsset,
  timecode,
  timelineLayout,
} from './videoOps';
import { ZeroQuota } from './ZeroQuota';

/** AI 镜头唯一的渲染通道：Gemini Developer API（按量付费） */
export const GEMINI_VIDEO_ROUTE: GeminiVideoRoute = { agent: 'antigravity', channel: 'api', provider: 'google', model: 'gemini-omni-1.2-flash' };

export { PAID_VIDEO_NOTICE };

/** 是否已配置 Gemini API Key（复用设置 → 图片 API 的 Google 密钥）；保存配置或窗口重新获得焦点时刷新 */
export function useGeminiKey(): boolean | null {
  const [has, setHas] = useState<boolean | null>(null);
  useEffect(() => {
    let generation = 0;
    const load = async () => {
      const request = ++generation;
      let configured = false;
      try {
        const result = await designApi().listImageApiConfigs();
        configured = result.ok && result.value.some((config) => config.provider === 'google' && config.hasApiKey);
      } catch { /* Keep the paid action disabled when configuration cannot be read. */ }
      if (request === generation) setHas(configured);
    };
    void load();
    window.addEventListener('focus', load);
    window.addEventListener(IMAGE_API_CONFIG_CHANGED, load);
    return () => {
      generation++;
      window.removeEventListener('focus', load);
      window.removeEventListener(IMAGE_API_CONFIG_CHANGED, load);
    };
  }, []);
  return has;
}

/** 镜头渲染操作：code 本地（不带 route），ai 必须带 Gemini API 路线 */
export function renderShotOp(cardId: string, shot: VideoShot): DesignOp {
  return shot.kind === 'ai'
    ? { kind: 'video-render-shot', cardId, shotId: shot.id, route: GEMINI_VIDEO_ROUTE }
    : { kind: 'video-render-shot', cardId, shotId: shot.id };
}

const PHASE_LABELS = { storyboard: '生成分镜', poster: '截取静帧', render: '逐帧渲染', provider: '等待 Gemini 生成视频', compose: '合成' } as const;

function progressText(t: TaskInfo | undefined): string | null {
  if (!t) return null;
  const v = t.video;
  if (!v) return '排队中…';
  const label = PHASE_LABELS[v.phase] ?? v.phase;
  if (!v.progress || v.progress.total <= 0) return `${label}…`;
  const pct = Math.min(100, Math.round((v.progress.completed / v.progress.total) * 100));
  return `${label} ${pct}%（${v.progress.completed}/${v.progress.total} ${v.progress.unit === 'frame' ? '帧' : '个镜头'}）`;
}

/** 失焦或回车时才提交的秒数输入（code 镜头时长、字幕起止） */
function SecondsField({ label, frames, min, max, onCommit }: { label: string; frames: number; min: number; max: number; onCommit(frames: number): void }): React.JSX.Element {
  const show = (f: number): string => String(Math.round((f / FPS) * 100) / 100);
  const [draft, setDraft] = useState(show(frames));
  useEffect(() => setDraft(show(frames)), [frames]);
  const commitDraft = (): void => {
    const v = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(v)) return setDraft(show(frames));
    const f = Math.min(max, Math.max(min, Math.round(v * FPS)));
    if (f !== frames) onCommit(f);
    else setDraft(show(frames));
  };
  return (
    <label className="dz-num dz-sec">
      <span>{label}</span>
      <input
        type="number"
        aria-label={label}
        step={0.1}
        min={min / FPS}
        max={max / FPS}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitDraft}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <i>s</i>
    </label>
  );
}

function SubtitleRow({
  overlay,
  shot,
  onChange,
  onRemove,
  onSeek,
}: {
  overlay: Extract<VideoOverlay, { kind: 'subtitle' | 'text' }>;
  shot: VideoShot;
  onChange(changes: { text?: string; startFrame?: number; endFrame?: number }, label: string): void;
  onRemove(): void;
  onSeek(frame: number): void;
}): React.JSX.Element {
  const [text, setText] = useState(overlay.text);
  useEffect(() => setText(overlay.text), [overlay.text]);
  return (
    <li className="dz-sub">
      <div className="dz-sub-head">
        <Pill tone="neutral">{overlay.kind === 'subtitle' ? '字幕' : '文字'}</Pill>
        <button type="button" className="dz-note-target" title="预览定位到字幕开始" onClick={() => onSeek(overlay.startFrame)}>
          {timecode(overlay.startFrame)}–{timecode(overlay.endFrame)}
        </button>
        <span className="dz-spacer" />
        <IconButton size="sm" icon="trash" label="删除字幕" onClick={onRemove} />
      </div>
      <textarea
        aria-label="字幕内容"
        rows={2}
        value={text}
        maxLength={2000}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (!text.trim()) return setText(overlay.text);
          if (text.trim() !== overlay.text) onChange({ text }, '编辑字幕');
        }}
      />
      <div className="dz-num-grid">
        <SecondsField label="开始" frames={overlay.startFrame} min={0} max={shot.durationFrames - 1} onCommit={(f) => onChange({ startFrame: f }, '调整字幕时间')} />
        <SecondsField label="结束" frames={overlay.endFrame} min={1} max={shot.durationFrames} onCommit={(f) => onChange({ endFrame: f }, '调整字幕时间')} />
      </div>
    </li>
  );
}

interface Props {
  project: DesignProject;
  card: VideoCard;
  target: VideoTarget | null;
  onSelectShot(shotId: string): void;
  /** 本地修改：生成补丁后 commit（抛错时由调用方显示） */
  onCommit(f: () => Patch, label: string): void;
  onRedoShot(shotId: string): void;
  onExport(format: 'mp4' | 'webm'): void;
  openApiSettings?(): void;
}

export function TimelinePanel({ project, card, target, onSelectShot, onCommit, onRedoShot, onExport, openApiSettings }: Props): React.JSX.Element {
  const { tasks } = useDesign();
  const { timeline } = card;
  const shots = timeline.shots;
  const shot = shots.find((s) => s.id === (target?.cardId === card.id ? target.shotId : undefined)) ?? shots[0];
  const si = shot ? shots.indexOf(shot) : -1;
  const { starts, total } = useMemo(() => timelineLayout(timeline), [timeline]);
  const hasKey = useGeminiKey();
  const flow = useGenerateWithPrice();
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState<'spec' | 'clip'>('spec');
  useEffect(() => {
    setFrame(0);
    setPlaying(false);
    setView(shot?.clip ? 'clip' : 'spec');
    // 只在切换镜头时重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shot?.id]);
  useEffect(() => {
    if (shot && frame >= shot.durationFrames) setFrame(shot.durationFrames - 1);
  }, [shot, frame]);

  const assetIds = useMemo(() => (shot ? [shotThumbAsset(shot)].filter((x): x is string => !!x) : []), [shot]);
  const assets = useAssetUrls(project.id, assetIds, project.rev);
  const clipUrl = useAssetUrl(project.id, shot?.clip?.assetId, project.rev);
  const filmUrl = useAssetUrl(project.id, card.composition?.assetId, project.rev);

  const shotTask = shot ? runningVideoTasks(tasks, card.id, shot.id)[0] : undefined;
  const composeTask = runningVideoTasks(tasks, card.id).find((t) => t.kind === 'video-compose');
  const ready = readyShots(card);
  const needsKey = shot?.kind === 'ai' && hasKey === false;
  const fade = shot?.transitionToNext?.kind === 'crossfade' ? shot.transitionToNext.durationFrames : 0;
  const subtitles = (shot?.overlays ?? []).filter((o): o is Extract<VideoOverlay, { kind: 'subtitle' | 'text' }> => o.kind !== 'chart');
  const charts = (shot?.overlays ?? []).filter((o) => o.kind === 'chart');

  return (
    <div className="dz-timeline">
      <Banner tone="warn" icon="alert" className="dz-paid-notice">
        <b>{PAID_VIDEO_NOTICE}</b>：AI 镜头通过 Gemini API（gemini-omni-1.2-flash）生成，每次渲染前会单独报价并由你确认；代码镜头在本机渲染，不消耗额度。
      </Banner>

      <Section title={`镜头条 · ${timecode(total)}`} action={<ZeroQuota />}>
        <div className="dz-ribbon" role="tablist" aria-label="镜头条">
          {shots.map((s, i) => {
            const f = s.transitionToNext?.kind === 'crossfade' ? s.transitionToNext.durationFrames : 0;
            return (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={s.id === shot?.id}
                className={`dz-ribbon-seg is-${s.kind} ${s.id === shot?.id ? 'is-on' : ''}`}
                style={{ flexGrow: Math.max(1, s.durationFrames - f) }}
                title={`${i + 1}. ${s.name} · ${timecode(starts[i])} 起 · ${fmtSec(s.durationFrames)}${f ? ` · 淡化 ${fmtSec(f)}` : ''}`}
                onClick={() => onSelectShot(s.id)}
              >
                <span>{i + 1}</span>
                {f > 0 && <i className="dz-ribbon-fade" />}
              </button>
            );
          })}
        </div>
        <ol className="dz-shot-list" aria-label="镜头">
          {shots.map((s, i) => {
            const status = shotStatus(s);
            const busy = runningVideoTasks(tasks, card.id, s.id).length > 0;
            return (
              <li
                key={s.id}
                className={`dz-shot-row ${s.id === shot?.id ? 'is-selected' : ''}`}
                aria-selected={s.id === shot?.id}
                onClick={() => onSelectShot(s.id)}
              >
                <span className="dz-shot-row-idx">{i + 1}</span>
                <span className={`dz-layer-kind ${s.kind === 'ai' ? 'is-ai' : ''}`}>{SHOT_KIND_LABELS[s.kind]}</span>
                <span className="dz-layer-name" title={s.name}>
                  {s.name}
                </span>
                <i className={`dz-shot-dot is-${status}`} title={busy ? '渲染中' : SHOT_STATUS_LABELS[status]} />
                <span className="dz-shot-row-dur">{fmtSec(s.durationFrames)}</span>
                <span className="dz-layer-ops" onClick={(e) => e.stopPropagation()}>
                  <IconButton size="sm" icon="chevron" label="上移镜头" className="dz-up" disabled={i === 0} onClick={() => onCommit(() => moveShotPatch(project, card.id, s.id, i - 1), '调整镜头顺序')} />
                  <IconButton size="sm" icon="chevron" label="下移镜头" disabled={i === shots.length - 1} onClick={() => onCommit(() => moveShotPatch(project, card.id, s.id, i + 1), '调整镜头顺序')} />
                </span>
              </li>
            );
          })}
        </ol>
      </Section>

      {shot && (
        <Section title={`镜头 ${si + 1} · ${shot.name}`}>
          {shot.clip && (
            <Segmented<'spec' | 'clip'>
              size="sm"
              stretch
              value={view}
              onChange={(v) => {
                setPlaying(false);
                setView(v);
              }}
              options={[
                { value: 'clip', label: '已渲染镜头', title: '播放已渲染的视频片段（字幕与图表在合成整片时叠加）' },
                { value: 'spec', label: '逐帧预览', title: '按规格逐帧渲染，含字幕与图表' },
              ]}
            />
          )}
          <div className="dz-shot-preview">
            {view === 'clip' && shot.clip ? (
              clipUrl ? (
                <video key={clipUrl} className="dz-video-el" src={clipUrl} controls muted loop playsInline aria-label="镜头视频" />
              ) : (
                <div className="dz-missing">正在读取镜头视频…</div>
              )
            ) : (
              <VideoPreviewFrame
                format={timeline}
                shot={shot}
                assets={assets}
                width={276}
                frame={frame}
                playing={playing}
                title={`镜头预览：${shot.name}`}
                onFrame={(f, p) => {
                  if (p) setFrame(f);
                }}
              />
            )}
            {needsKey && (
              <div className="dz-key-hint" role="note">
                <Icon name="key" size={14} />
                <span>尚未配置 Gemini API Key，AI 镜头暂以占位显示。配置后按量付费生成，每次渲染前均需确认报价。</span>
                <Button size="sm" variant="primary" onClick={() => openApiSettings?.()} disabled={!openApiSettings}>
                  去设置
                </Button>
              </div>
            )}
          </div>
          {!(view === 'clip' && shot.clip) && (
            <div className="dz-scrub">
              <IconButton size="sm" icon={playing ? 'stop' : 'play'} label={playing ? '暂停' : '播放'} onClick={() => setPlaying((v) => !v)} />
              <input
                type="range"
                aria-label="帧"
                min={0}
                max={Math.max(0, shot.durationFrames - 1)}
                value={Math.min(frame, shot.durationFrames - 1)}
                onChange={(e) => {
                  setPlaying(false);
                  setFrame(Number(e.target.value));
                }}
              />
              <span className="dz-slider-value">{timecode(frame)}</span>
            </div>
          )}
          {shot.kind === 'ai' && <p className="dz-layer-prompt muted small">{shot.prompt}</p>}

          <div className="dz-shot-props">
            {shot.kind === 'code' ? (
              <SecondsField label="时长" frames={shot.durationFrames} min={1} max={450} onCommit={(f) => onCommit(() => setShotDurationPatch(project, card.id, shot.id, f), '调整镜头时长')} />
            ) : (
              <label className="dz-num">
                <span>时长</span>
                <select
                  aria-label="时长"
                  value={shot.durationFrames / FPS}
                  onChange={(e) => onCommit(() => setShotDurationPatch(project, card.id, shot.id, Number(e.target.value) * FPS), '调整镜头时长')}
                >
                  {AI_SECONDS.map((s) => (
                    <option key={s} value={s}>
                      {s} 秒
                    </option>
                  ))}
                </select>
              </label>
            )}
            {si < shots.length - 1 && (
              <label className="dz-num">
                <span>转场</span>
                <select
                  aria-label="转场"
                  value={fade}
                  onChange={(e) => {
                    const d = Number(e.target.value);
                    onCommit(() => setTransitionPatch(project, card.id, shot.id, d ? { kind: 'crossfade', durationFrames: d } : { kind: 'cut' }), '调整转场');
                  }}
                >
                  <option value={0}>硬切</option>
                  {[10, 15, 30, 45, MAX_FADE].map((d) => (
                    <option key={d} value={d}>
                      淡化 {fmtSec(d)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {shot.kind === 'ai' && shot.clip && <div className="muted small">调整时长会使已渲染片段失效，需重新按量付费渲染。</div>}

          <div className="dz-panel-actions">
            <Button size="sm" variant="soft" title="用订阅通道重写这个镜头的规格，不影响其他镜头" onClick={() => onRedoShot(shot.id)}>
              重做镜头…
            </Button>
            <Button
              size="sm"
              variant={shot.kind === 'ai' ? 'secondary' : 'soft'}
              disabled={flow.busy || !!shotTask || needsKey || (shot.kind === 'ai' && hasKey === null)}
              title={shot.kind === 'ai' ? 'AI 视频只能走 Gemini API 按量付费：先报价，经你确认后才会扣费发起' : '在本机逐帧渲染，不消耗额度'}
              onClick={() => void flow.start(renderShotOp(card.id, shot))}
            >
              {shot.kind === 'ai' ? (shot.clip ? '重新渲染（付费）…' : '渲染（付费）…') : shot.clip ? '重新渲染' : '渲染镜头'}
            </Button>
            {shot.kind === 'code' ? <ZeroQuota /> : <Pill tone="warn">API 按量付费</Pill>}
          </div>
          {shotTask && <div className="dz-gen-running small">{progressText(shotTask)}</div>}

          <div className="dz-subs">
            <div className="dz-sub-title">
              <span>字幕</span>
              <span className="dz-spacer" />
              <Button
                size="sm"
                variant="ghost"
                icon="plus"
                onClick={() => onCommit(() => addSubtitlePatch(project, card.id, shot.id, frame).patch, '添加字幕')}
              >
                添加字幕
              </Button>
            </div>
            {subtitles.length === 0 ? (
              <div className="muted small">暂无字幕。字幕会在合成整片时叠加，修改字幕无需重新渲染镜头。</div>
            ) : (
              <ul className="dz-sub-list">
                {subtitles.map((o) => (
                  <SubtitleRow
                    key={o.id}
                    overlay={o}
                    shot={shot}
                    onSeek={(f) => {
                      setPlaying(false);
                      setView('spec');
                      setFrame(f);
                    }}
                    onChange={(changes, label) => onCommit(() => setOverlayPatch(project, card.id, shot.id, o.id, changes), label)}
                    onRemove={() => onCommit(() => removeOverlayPatch(project, card.id, shot.id, o.id), '删除字幕')}
                  />
                ))}
              </ul>
            )}
            {charts.length > 0 && <div className="muted small">另有 {charts.length} 个图表叠加层（由分镜生成，可用「重做镜头」修改）。</div>}
          </div>
        </Section>
      )}

      <Section title="整片">
        <div className="dz-film-status small">
          <span>
            {timecode(total)} · 已渲染 {ready}/{shots.length} 个镜头
          </span>
          {card.composition ? <Pill tone="ok">已合成</Pill> : <span className="muted">未合成</span>}
        </div>
        {ready < shots.length && <div className="muted small">仅合成已渲染的镜头，未渲染的镜头会自动跳过。</div>}
        {composeTask && (
          <div className="dz-progress" role="progressbar" aria-label="合成进度" aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={composeTask.video?.progress ? Math.round((composeTask.video.progress.completed / Math.max(1, composeTask.video.progress.total)) * 100) : undefined}>
            <i style={{ width: composeTask.video?.progress ? `${Math.min(100, (composeTask.video.progress.completed / Math.max(1, composeTask.video.progress.total)) * 100)}%` : '30%' }} className={composeTask.video?.progress ? '' : 'is-indeterminate'} />
            <span className="small">{progressText(composeTask)}</span>
          </div>
        )}
        {card.composition &&
          (filmUrl ? (
            <video key={filmUrl} className="dz-video-el" src={filmUrl} controls muted playsInline aria-label="整片预览" />
          ) : (
            <div className="dz-missing">正在读取整片…</div>
          ))}
        <div className="dz-panel-actions">
          <Button
            size="sm"
            variant="soft"
            disabled={flow.busy || !!composeTask || ready === 0}
            title={ready === 0 ? '先渲染至少一个镜头' : '在本机拼接镜头并叠加字幕、转场，不消耗额度'}
            onClick={() => void flow.start({ kind: 'video-compose', cardId: card.id })}
          >
            {card.composition ? '重新合成' : '合成整片'}
          </Button>
          <Button size="sm" variant="ghost" disabled={!card.composition} onClick={() => onExport(compositionFormat(project, card))}>
            导出 {compositionFormat(project, card) === 'webm' ? 'WebM' : 'MP4'}
          </Button>
          <ZeroQuota />
        </div>
      </Section>
      {flow.dialog}
    </div>
  );
}
