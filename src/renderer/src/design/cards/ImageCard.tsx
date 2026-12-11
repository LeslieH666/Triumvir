import { ReviewBadge } from '../Reviews';
import { memo, useMemo, useRef } from 'react';
import type { Node, NodeProps } from '@xyflow/react';
import type { ImageCard as Image } from '@shared/design/types';
import { Icon, Pill } from '../../ui';
import { hasAssetDrag, readAssetDrag } from '../assetDrag';
import { useAssetUrls } from '../assets';
import { routeLabel, useDesignCtx } from '../context';
import { commit, knownAssets, setDesignError } from '../designStore';
import { IMAGE_ORIGIN_LABELS, addAssetLayerPatch, compositionAssetIds } from '../imageOps';
import { ImagePreviewFrame } from '../ImagePreviewFrame';
import { cardWidth } from '../ops';
import { useSmallZoom } from './CandidateCard';

export type ImageNode = Node<{ card: Image }, 'image'>;

/** 缩放过小时的占位：背景色 + 名称 + 图层数 */
function ImagePlaceholder({ card, width }: { card: Image; width: number }): React.JSX.Element {
  const { composition: c } = card;
  return (
    <div className="dz-placeholder dz-image-ph" style={{ height: (c.height * width) / Math.max(1, c.width), background: c.background ?? 'var(--bg-sunken)' }}>
      <div className="dz-placeholder-name">{card.name}</div>
      <div className="muted small">
        {c.width}×{c.height} · {c.layers.length} 个图层
      </div>
    </div>
  );
}

/** 图片卡片：分层构图在沙箱运行时里合成；选中后可点选图层、框选局部重绘区域，接受资产库拖入 */
export const ImageCardNode = memo(function ImageCardNode({ data, selected }: NodeProps<ImageNode>): React.JSX.Element {
  const { card } = data;
  const { project, select, selectedId, imageTarget, setImageTarget, imageTool } = useDesignCtx();
  const small = useSmallZoom();
  const width = cardWidth(card);
  const ids = useMemo(() => compositionAssetIds(card), [card]);
  const assets = useAssetUrls(project.id, ids, project.rev);
  const bodyRef = useRef<HTMLDivElement>(null);
  const active = selectedId === card.id;
  const target = imageTarget?.cardId === card.id ? imageTarget : null;

  const onDrop = (e: React.DragEvent): void => {
    if (!hasAssetDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const asset = readAssetDrag(e, knownAssets());
    if (!asset) return setDesignError('只能拖入本项目资产库里的图片');
    const r = bodyRef.current?.getBoundingClientRect();
    const scale = r?.width ? card.composition.width / r.width : 1;
    const at = r ? { x: (e.clientX - r.left) * scale, y: (e.clientY - r.top) * scale } : undefined;
    try {
      const { patch, layerId } = addAssetLayerPatch(project, card.id, asset, at);
      if (commit(patch, '添加素材图层')) {
        select(card.id);
        setImageTarget({ cardId: card.id, layerId, region: null });
      }
    } catch (err) {
      setDesignError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className={`dz-card dz-image ${selected ? 'is-selected' : ''}`} style={{ width }}>
      <div className="dz-card-head">
        <Icon name="image" size={13} />
        <span className="dz-card-title" title={card.name}>
          {card.name}
        </span>
        <Pill tone={card.origin === 'local' ? 'ok' : 'accent'}>{IMAGE_ORIGIN_LABELS[card.origin]}</Pill>
        <ReviewBadge card={card} />
        {card.route && (
          <span className="dz-route" title="生成通道">
            {routeLabel(card.route)}
          </span>
        )}
      </div>
      <div
        ref={bodyRef}
        className="dz-card-body nodrag nowheel"
        data-testid={`image-body-${card.id}`}
        onPointerDown={() => select(card.id)}
        onDragOver={(e) => {
          if (!hasAssetDrag(e)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={onDrop}
      >
        {small ? (
          <ImagePlaceholder card={card} width={width} />
        ) : (
          <ImagePreviewFrame
            composition={card.composition}
            assets={assets}
            width={width}
            tool={active ? imageTool : 'pick'}
            selectedLayerId={target?.layerId ?? null}
            region={target?.region ?? null}
            title={`图片：${card.name}`}
            onPickLayer={(layerId) => {
              select(card.id);
              setImageTarget({ cardId: card.id, layerId, region: null });
            }}
            onRegion={(layerId, rect) => {
              select(card.id);
              setImageTarget({ cardId: card.id, layerId, region: rect });
            }}
          />
        )}
      </div>
    </div>
  );
});
