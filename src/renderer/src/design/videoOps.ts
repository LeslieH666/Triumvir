import { compositionSource, shotSource } from '@shared/design/video-input';
/**
 * 视频卡片的本地修改（镜头时长、顺序、转场、字幕）：纯函数，生成相对项目根的 JSON Patch，
 * 由 designStore 先本地应用再 save，不调用任何 Agent，不消耗额度。
 *
 * 产物失效（与后端 shotHash / compositionHash 一致）：
 * - 改时长：该镜头的 poster、clip 和整片 composition 一起移除（时长参与镜头哈希）；
 * - 移动顺序 / 改转场 / 改字幕：只移除整片 composition。
 * 这样界面上的「已渲染 / 待渲染」与后端一致，撤销时补丁会把原产物引用还原。
 */
import type {
  DesignProject,
  Patch,
  VideoCard,
  VideoFormat,
  VideoOverlay,
  VideoShot,
  VideoTimeline,
  VideoTransition,
} from '@shared/design/types';
import { cardIndex, newId } from './ops';

export const VIDEO_CARD_W = 520;
/** 界面上醒目提示的付费说明 */
export const PAID_VIDEO_NOTICE = 'AI 视频只能走 API 按量付费';
export const FPS = 30;
export const CODE_MAX_FRAMES = 450;
export const AI_SECONDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
export const MAX_FADE = 60;
export const MAX_SHOTS = 12;

export const VIDEO_ORIGIN_LABELS: Record<VideoCard['origin'], string> = { diverge: '分镜', local: '本地调整' };
export const SHOT_KIND_LABELS: Record<VideoShot['kind'], string> = { code: '代码', ai: 'AI' };

export const videoDims = (f: Pick<VideoFormat, 'aspectRatio'>): { width: number; height: number } =>
  f.aspectRatio === '9:16' ? { width: 720, height: 1280 } : { width: 1280, height: 720 };

/** 帧 → 秒的显示：「2.5s」「3s」 */
export function fmtSec(frames: number): string {
  const s = Math.round((frames / FPS) * 10) / 10;
  return `${s}s`;
}

/** 帧 → 「0:02.5」时间码 */
export function timecode(frames: number): string {
  const total = Math.max(0, frames) / FPS;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

export function findVideo(p: DesignProject | null, id: string | null | undefined): VideoCard | undefined {
  const c = id ? p?.cards.find((x) => x.id === id) : undefined;
  return c?.kind === 'video' ? c : undefined;
}

const fadeOf = (s: VideoShot | undefined): number => (s?.transitionToNext?.kind === 'crossfade' ? s.transitionToNext.durationFrames : 0);

/** 时间轴布局：每个镜头的起点（下一镜头起点 = 起点 + 时长 − 出转场重叠）与总帧数 */
export function timelineLayout(t: VideoTimeline): { starts: number[]; total: number } {
  const starts: number[] = [];
  let at = 0;
  let total = 0;
  t.shots.forEach((s) => {
    starts.push(at);
    total = at + s.durationFrames;
    at = total - fadeOf(s);
  });
  return { starts, total };
}

/** 镜头状态：clip 已渲染 / 只有静帧 / 待渲染 */
export type ShotStatus = 'clip' | 'poster' | 'pending';
export const shotStatus = (s: VideoShot): ShotStatus => (s.clip ? 'clip' : s.poster ? 'poster' : 'pending');
export const SHOT_STATUS_LABELS: Record<ShotStatus, string> = { clip: '已渲染', poster: '已有静帧', pending: '待渲染' };

/** 镜头缩略图使用的资产：静帧 → ai 首张参考图 */
export const shotThumbAsset = (s: VideoShot): string | undefined => s.poster?.assetId ?? (s.kind === 'ai' ? s.referenceAssetIds[0] : undefined);

function locate(p: DesignProject, cardId: string, shotId: string): { ci: number; si: number; card: VideoCard; shot: VideoShot } {
  const ci = cardIndex(p, cardId);
  const card = p.cards[ci];
  if (card.kind !== 'video') throw new Error('不是视频卡片');
  const si = card.timeline.shots.findIndex((s) => s.id === shotId);
  if (si < 0) throw new Error(`镜头不存在：${shotId}`);
  return { ci, si, card, shot: card.timeline.shots[si] };
}

const shotPath = (ci: number, si: number): string => `/cards/${ci}/timeline/shots/${si}`;

const dropComposition = (card: VideoCard, ci: number): Patch => (card.composition ? [{ op: 'remove', path: `/cards/${ci}/composition` }] : []);

function dropShotArtifacts(shot: VideoShot, ci: number, si: number): Patch {
  const out: Patch = [];
  if (shot.poster) out.push({ op: 'remove', path: `${shotPath(ci, si)}/poster` });
  if (shot.clip) out.push({ op: 'remove', path: `${shotPath(ci, si)}/clip` });
  return out;
}

/** 镜头时长的合法范围：code 1–450 帧；ai 3–15 整秒 */
export function validDuration(shot: VideoShot, frames: number): string | null {
  if (!Number.isInteger(frames)) return '时长必须是整数帧';
  if (shot.kind === 'ai') {
    if (frames % FPS !== 0 || frames < 3 * FPS || frames > 15 * FPS) return 'AI 镜头时长只能是 3–15 整秒';
  } else if (frames < 1 || frames > CODE_MAX_FRAMES) return `代码镜头时长为 1–${CODE_MAX_FRAMES} 帧（最长 15 秒）`;
  return null;
}

/**
 * 改镜头时长。叠加层超出新时长的部分截断，完全落在外面的删除；转场重叠之和必须小于新时长。
 * 时长参与镜头哈希：移除该镜头的静帧、clip 与整片。
 */
export function setShotDurationPatch(p: DesignProject, cardId: string, shotId: string, frames: number): Patch {
  const { ci, si, card, shot } = locate(p, cardId, shotId);
  const bad = validDuration(shot, frames);
  if (bad) throw new Error(bad);
  if (frames === shot.durationFrames) return [];
  const incoming = fadeOf(card.timeline.shots[si - 1]);
  if (incoming + fadeOf(shot) >= frames) throw new Error('转场重叠过长：先缩短与相邻镜头的淡化转场');
  const base = shotPath(ci, si);
  const out: Patch = [];
  const removals: number[] = [];
  shot.overlays.forEach((o, k) => {
    if (o.startFrame >= frames) removals.push(k);
    else if (o.endFrame > frames) out.push({ op: 'replace', path: `${base}/overlays/${k}/endFrame`, value: frames });
  });
  // 从后往前删，前面的下标不变
  for (const k of removals.reverse()) out.push({ op: 'remove', path: `${base}/overlays/${k}` });
  out.push({ op: 'replace', path: `${base}/durationFrames`, value: frames });
  out.push(...dropShotArtifacts(shot, ci, si));
  out.push(...dropComposition(card, ci));
  return out;
}

/**
 * 移动镜头到 to（新顺序里的下标）。移动后修正转场：最后一个镜头不能有淡化；
 * 新邻居让重叠之和不小于镜头长度时，把该镜头的出转场改为硬切。只移除整片。
 */
export function moveShotPatch(p: DesignProject, cardId: string, shotId: string, to: number): Patch {
  const { ci, si, card, shot } = locate(p, cardId, shotId);
  const n = card.timeline.shots.length;
  const target = Math.min(n - 1, Math.max(0, Math.floor(to)));
  if (target === si) return [];
  const shots = [...card.timeline.shots];
  shots.splice(si, 1);
  shots.splice(target, 0, shot);
  const out: Patch = [
    { op: 'remove', path: shotPath(ci, si) },
    { op: 'add', path: shotPath(ci, target), value: shot },
  ];
  out.push(...fixTransitions(shots, ci));
  out.push(...dropComposition(card, ci));
  return out;
}

/** 按新顺序检查转场，返回把违规淡化改成硬切的补丁（路径基于新顺序） */
function fixTransitions(shots: VideoShot[], ci: number): Patch {
  const out: Patch = [];
  let incoming = 0;
  shots.forEach((s, i) => {
    let outgoing = fadeOf(s);
    if (outgoing && (i === shots.length - 1 || incoming + outgoing >= s.durationFrames || outgoing >= shots[i + 1].durationFrames)) {
      out.push({ op: 'remove', path: `${shotPath(ci, i)}/transitionToNext` });
      outgoing = 0;
    }
    incoming = outgoing;
  });
  return out;
}

/** 设置镜头到下一镜头的转场；cut 时移除字段。只移除整片 */
export function setTransitionPatch(p: DesignProject, cardId: string, shotId: string, t: VideoTransition): Patch {
  const { ci, si, card, shot } = locate(p, cardId, shotId);
  const shots = card.timeline.shots;
  const path = `${shotPath(ci, si)}/transitionToNext`;
  if (t.kind === 'cut') return shot.transitionToNext ? [{ op: 'remove', path }, ...dropComposition(card, ci)] : [];
  const d = t.durationFrames;
  if (!Number.isInteger(d) || d < 1 || d > MAX_FADE) throw new Error(`淡化时长为 1–${MAX_FADE} 帧`);
  const next = shots[si + 1];
  if (!next) throw new Error('最后一个镜头没有下一镜头，不能设置淡化');
  if (fadeOf(shots[si - 1]) + d >= shot.durationFrames) throw new Error('淡化过长：出入转场重叠之和必须小于本镜头长度');
  if (d + fadeOf(next) >= next.durationFrames) throw new Error('淡化过长：出入转场重叠之和必须小于下一镜头长度');
  if (shot.transitionToNext?.kind === 'crossfade' && shot.transitionToNext.durationFrames === d) return [];
  return [{ op: shot.transitionToNext ? 'replace' : 'add', path, value: { kind: 'crossfade', durationFrames: d } }, ...dropComposition(card, ci)];
}

/** 新字幕的默认位置：画面下方居中 */
export function defaultSubtitleRect(f: Pick<VideoFormat, 'aspectRatio'>): { x: number; y: number; width: number; height: number; fontSize: number } {
  return f.aspectRatio === '9:16'
    ? { x: 60, y: 1040, width: 600, height: 120, fontSize: 40 }
    : { x: 128, y: 600, width: 1024, height: 80, fontSize: 36 };
}

/** 在镜头的某帧添加一条字幕（默认 3 秒，不超出镜头） */
export function addSubtitlePatch(
  p: DesignProject,
  cardId: string,
  shotId: string,
  at = 0,
  text = '新字幕',
): { patch: Patch; overlayId: string } {
  const { ci, si, card, shot } = locate(p, cardId, shotId);
  if (shot.overlays.length >= 32) throw new Error('每个镜头最多 32 个叠加层');
  const start = Math.min(shot.durationFrames - 1, Math.max(0, Math.floor(at)));
  const { fontSize, ...rect } = defaultSubtitleRect(card.timeline);
  const overlayId = newId('sub');
  const value: VideoOverlay = {
    id: overlayId,
    kind: 'subtitle',
    ...rect,
    startFrame: start,
    endFrame: Math.min(shot.durationFrames, start + 3 * FPS),
    text,
    fontSize,
    color: '#ffffff',
    align: 'center',
  };
  return { patch: [{ op: 'add', path: `${shotPath(ci, si)}/overlays/-`, value }, ...dropComposition(card, ci)], overlayId };
}

export interface OverlayChanges {
  text?: string;
  startFrame?: number;
  endFrame?: number;
}

/** 修改字幕 / 文字叠加层的文字与帧区间（半开区间，start < end ≤ 镜头时长） */
export function setOverlayPatch(p: DesignProject, cardId: string, shotId: string, overlayId: string, changes: OverlayChanges): Patch {
  const { ci, si, card, shot } = locate(p, cardId, shotId);
  const k = shot.overlays.findIndex((o) => o.id === overlayId);
  if (k < 0) throw new Error(`叠加层不存在：${overlayId}`);
  const o = shot.overlays[k];
  const base = `${shotPath(ci, si)}/overlays/${k}`;
  const out: Patch = [];
  if (changes.text !== undefined) {
    if (o.kind === 'chart') throw new Error('图表没有文字');
    const text = changes.text.trim();
    if (!text) throw new Error('字幕不能为空');
    if (text.length > 2000) throw new Error('字幕最多 2000 字');
    if (text !== o.text) out.push({ op: 'replace', path: `${base}/text`, value: text });
  }
  const start = changes.startFrame ?? o.startFrame;
  const end = changes.endFrame ?? o.endFrame;
  if (![start, end].every(Number.isInteger)) throw new Error('帧区间必须是整数');
  if (start < 0 || end > shot.durationFrames || start >= end) throw new Error(`字幕区间必须在镜头内（0–${shot.durationFrames} 帧），且开始早于结束`);
  if (start !== o.startFrame) out.push({ op: 'replace', path: `${base}/startFrame`, value: start });
  if (end !== o.endFrame) out.push({ op: 'replace', path: `${base}/endFrame`, value: end });
  return out.length ? [...out, ...dropComposition(card, ci)] : [];
}

export function removeOverlayPatch(p: DesignProject, cardId: string, shotId: string, overlayId: string): Patch {
  const { ci, si, card, shot } = locate(p, cardId, shotId);
  const k = shot.overlays.findIndex((o) => o.id === overlayId);
  if (k < 0) throw new Error(`叠加层不存在：${overlayId}`);
  return [{ op: 'remove', path: `${shotPath(ci, si)}/overlays/${k}` }, ...dropComposition(card, ci)];
}

/** 整片导出格式：按整片资产的 mime（WebM 降级产物用 'webm'） */
export function compositionFormat(p: DesignProject, card: VideoCard): 'mp4' | 'webm' {
  const mime = card.composition ? p.assets.find((a) => a.id === card.composition!.assetId)?.mime : undefined;
  return mime === 'video/webm' ? 'webm' : 'mp4';
}

/** 已渲染（有 clip）的镜头数 */
export const readyShots = (card: VideoCard): number => card.timeline.shots.filter((s) => s.clip).length;

/** Drop artifacts issued while local edits were in flight, if replay changed their inputs. */
export function rebasedVideoArtifactRemovals(base: DesignProject, next: DesignProject): Patch {
  const original = new Map(base.cards.map((card) => [card.id, card]));
  const removals: Patch = [];
  const matches = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  for (const [cardIndex, card] of next.cards.entries()) {
    if (card.kind !== 'video') continue;
    const prior = original.get(card.id);
    if (prior?.kind !== 'video') continue;
    const priorShots = new Map(prior.timeline.shots.map((shot) => [shot.id, shot]));
    const path = `/cards/${cardIndex}`;
    for (const [shotIndex, shot] of card.timeline.shots.entries()) {
      const old = priorShots.get(shot.id);
      if (!old || matches(shotSource(prior.timeline, old), shotSource(card.timeline, shot))) continue;
      for (const artifact of ['poster', 'clip'] as const) {
        if (shot[artifact] && matches(shot[artifact], old[artifact])) {
          removals.push({ op: 'remove', path: `${path}/timeline/shots/${shotIndex}/${artifact}` });
        }
      }
    }
    if (!card.composition || !matches(card.composition, prior.composition)) continue;
    const source = (timeline: VideoCard['timeline']) => compositionSource(timeline, (shot) => shotSource(timeline, shot));
    if (!matches(source(prior.timeline), source(card.timeline))) removals.push({ op: 'remove', path: `${path}/composition` });
  }
  return removals;
}
