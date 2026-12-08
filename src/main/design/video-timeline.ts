import { compositionSource, shotSource } from '@shared/design/video-input';
import type { VideoCard, VideoFormat, VideoShot, VideoTimeline } from '@shared/design/types';
import { sourceHash } from './paid-quote';

export function videoSize({ aspectRatio }: VideoFormat): { width: number; height: number } {
  return aspectRatio === '16:9' ? { width: 1280, height: 720 } : { width: 720, height: 1280 };
}

export function videoTimeline(timeline: VideoTimeline) {
  let totalFrames = 0;
  const shots = timeline.shots.map((shot) => {
    const start = totalFrames;
    const end = start + shot.durationFrames;
    const fade = shot.transitionToNext?.kind === 'crossfade' ? shot.transitionToNext.durationFrames : 0;
    totalFrames = end - fade;
    return { shot, start, end, fade };
  });
  return { shots, totalFrames };
}

export function shotHash(format: VideoFormat, shot: VideoShot): string {
  return sourceHash(shotSource(format, shot));
}

export function compositionHash(timeline: VideoTimeline): string {
  return sourceHash(compositionSource(timeline, (shot) => shotHash(timeline, shot)));
}

export function hasStaleVideoArtifacts(card: VideoCard): boolean {
  return card.timeline.shots.some((shot) => {
    const hash = shotHash(card.timeline, shot);
    return (shot.poster !== undefined && shot.poster.sourceHash !== hash) ||
      (shot.clip !== undefined && shot.clip.sourceHash !== hash);
  }) || (card.composition !== undefined && card.composition.sourceHash !== compositionHash(card.timeline));
}

export function renderedVideoTimeline(timeline: VideoTimeline): VideoTimeline {
  const shots = timeline.shots.flatMap((shot, index) => {
    if (!shot.clip) return [];
    if (timeline.shots[index + 1]?.clip || shot.transitionToNext?.kind !== 'crossfade') return [shot];
    // A crossfade belongs to this pair of neighbors, so it cannot cross an omitted shot.
    const { transitionToNext, ...remaining } = shot;
    return [remaining];
  });
  return { ...timeline, shots };
}
