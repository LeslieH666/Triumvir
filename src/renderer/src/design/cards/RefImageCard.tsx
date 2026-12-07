import { memo } from 'react';
import type { Node, NodeProps } from '@xyflow/react';
import type { ReferenceCard } from '@shared/design/types';
import { Icon } from '../../ui';
import { baseName } from '../../platform';
import { useAssetUrl } from '../assets';
import { useDesignCtx } from '../context';
import { cardWidth } from '../ops';

export type RefNode = Node<{ card: ReferenceCard }, 'reference'>;

/** 参考图卡片（拖入本地图片生成） */
export const RefImageCardNode = memo(function RefImageCardNode({ data, selected }: NodeProps<RefNode>): React.JSX.Element {
  const { card } = data;
  const { project } = useDesignCtx();
  const url = useAssetUrl(project.id, card.asset.id, project.rev);
  return (
    <div className={`dz-card dz-ref ${selected ? 'is-selected' : ''}`} style={{ width: cardWidth(card) }}>
      <div className="dz-card-head">
        <Icon name="image" size={13} />
        <span className="dz-card-title">{card.note || baseName(card.asset.file)}</span>
      </div>
      <div className="dz-ref-body">{url ? <img src={url} alt={card.note ?? '参考图'} draggable={false} /> : <span className="muted small">加载中…</span>}</div>
    </div>
  );
});
