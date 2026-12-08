import type { VideoFormat, VideoShot, VideoTimeline } from './types';

export function shotSource({ aspectRatio, fps }: VideoFormat, shot: VideoShot): unknown[] {
  const content = shot.kind === 'code' ? [shot.html, shot.css] : [shot.prompt, shot.referenceAssetIds];
  return [aspectRatio, fps, shot.kind, shot.durationFrames, content];
}

export function compositionSource(timeline: VideoTimeline, shotSourceKey: (shot: VideoShot) => unknown): unknown[] {
  return [timeline.aspectRatio, timeline.fps, timeline.shots.map((shot) => [
    shotSourceKey(shot), shot.clip?.assetId, shot.overlays,
    shot.transitionToNext?.kind === 'crossfade' ? shot.transitionToNext.durationFrames : 0,
  ])];
}
