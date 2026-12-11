import { ReviewBadge } from '../Reviews';
import { memo } from 'react';
import type { Node, NodeProps } from '@xyflow/react';
import type { VideoCard as Video, VideoShot } from '@shared/design/types';
import { Icon, Pill } from '../../ui';
import { useAssetUrl } from '../assets';
import { routeLabel, useDesignCtx } from '../context';
import { runningVideoTasks, useDesign } from '../designStore';
import { cardWidth, storyboardCols } from '../ops';
import {
  SHOT_KIND_LABELS,
  SHOT_STATUS_LABELS,
  VIDEO_ORIGIN_LABELS,
  fmtSec,
  readyShots,
  shotStatus,
  shotThumbAsset,
  timecode,
  timelineLayout,
} from '../videoOps';

export type VideoNode = Node<{ card: Video }, 'video'>;

/** 分镜缩略：静帧 → AI 首张参考图 → 占位（显示镜头类型） */
function ShotThumb({ projectId, rev, shot }: { projectId: string; rev: number; shot: VideoShot }): React.JSX.Element {
  const url = useAssetUrl(projectId, shotThumbAsset(shot), rev);
  if (url) return <img className="dz-shot-img" src={url} alt="" draggable={false} />;
  return (
    <div className={`dz-shot-ph is-${shot.kind}`}>
      <Icon name={shot.kind === 'ai' ? 'image' : 'compose'} size={14} />
      <span>{shot.kind === 'ai' ? 'AI 待生成（付费）' : '代码镜头'}</span>
    </div>
  );
}

/** 视频卡片：画布上显示分镜缩略条；点镜头选中卡片并在右侧时间轴里定位到该镜头 */
export const VideoCardNode = memo(function VideoCardNode({ data, selected }: NodeProps<VideoNode>): React.JSX.Element {
  const { card } = data;
  const { project, select, videoTarget, setVideoTarget } = useDesignCtx();
  const { tasks } = useDesign();
  const width = cardWidth(card);
  const { timeline } = card;
  const cols = storyboardCols(timeline.aspectRatio);
  const { total } = timelineLayout(timeline);
  const running = runningVideoTasks(tasks, card.id);
  const ready = readyShots(card);

  return (
    <div className={`dz-card dz-video ${selected ? 'is-selected' : ''}`} style={{ width }}>
      <div className="dz-card-head">
        <Icon name="film" size={13} />
        <span className="dz-card-title" title={card.name}>
          {card.name}
        </span>
        <Pill tone={card.origin === 'local' ? 'ok' : 'accent'}>{VIDEO_ORIGIN_LABELS[card.origin]}</Pill>
        <span className="dz-route">{timeline.aspectRatio}</span>
        <ReviewBadge card={card} />
        {card.route && (
          <span className="dz-route" title="分镜作者">
            {routeLabel(card.route)}
          </span>
        )}
      </div>
      <div className="dz-card-body nodrag" onPointerDown={() => select(card.id)}>
        <ol className="dz-storyboard" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }} aria-label="分镜">
          {timeline.shots.map((shot, i) => {
            const status = shotStatus(shot);
            const on = videoTarget?.cardId === card.id && videoTarget.shotId === shot.id;
            const busy = running.some((t) => t.target?.shotId === shot.id);
            return (
              <li key={shot.id}>
                <button
                  type="button"
                  className={`dz-shot ${on ? 'is-on' : ''}`}
                  title={`${i + 1}. ${shot.name} · ${SHOT_KIND_LABELS[shot.kind]} · ${fmtSec(shot.durationFrames)} · ${SHOT_STATUS_LABELS[status]}`}
                  onClick={() => {
                    select(card.id);
                    setVideoTarget?.({ cardId: card.id, shotId: shot.id });
                  }}
                >
                  <span className="dz-shot-frame" style={{ aspectRatio: timeline.aspectRatio === '9:16' ? '9 / 16' : '16 / 9' }}>
                    <ShotThumb projectId={project.id} rev={project.rev} shot={shot} />
                    <span className="dz-shot-idx">{i + 1}</span>
                    <span className={`dz-shot-kind is-${shot.kind}`}>{SHOT_KIND_LABELS[shot.kind]}</span>
                    {busy && <span className="dz-shot-busy">渲染中</span>}
                  </span>
                  <span className="dz-shot-cap">
                    <i className={`dz-shot-dot is-${status}`} aria-label={SHOT_STATUS_LABELS[status]} />
                    <span className="dz-shot-name">{shot.name}</span>
                    <span className="dz-shot-dur">{fmtSec(shot.durationFrames)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="dz-video-foot small">
          <span>
            {timecode(total)} · {timeline.shots.length} 个镜头
          </span>
          <span className="muted">
            已渲染 {ready}/{timeline.shots.length}
          </span>
          <span className="dz-spacer" />
          {running.length > 0 ? (
            <span className="dz-gen-running">处理中…</span>
          ) : card.composition ? (
            <Pill tone="ok">整片已合成</Pill>
          ) : (
            <span className="muted">未合成</span>
          )}
        </div>
      </div>
    </div>
  );
});
