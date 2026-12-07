import { memo, useMemo } from 'react';
import type { Node, NodeProps } from '@xyflow/react';
import type { ComponentCard } from '@shared/design/types';
import { Icon } from '../../ui';
import { useDesignCtx } from '../context';
import { blockLabel, cardWidth, componentSpec, findCandidate } from '../ops';
import { PreviewFrame } from '../PreviewFrame';
import { SpecPlaceholder, useSmallZoom } from './CandidateCard';

/** 组件卡片的预览高度（区块高度未知，取常见区块的大致高度，超出部分在卡片内滚动） */
const COMPONENT_H = 180;

export type ComponentNode = Node<{ card: ComponentCard }, 'component'>;

/** 组件卡片：从方案卡片中截取的单个区块 */
export const ComponentCardNode = memo(function ComponentCardNode({ data, selected }: NodeProps<ComponentNode>): React.JSX.Element {
  const { card } = data;
  const { project } = useDesignCtx();
  const small = useSmallZoom();
  const src = findCandidate(project, card.sourceCardId);
  const spec = useMemo(() => (src ? componentSpec(src, card.path) : null), [src, card.path]);
  const width = cardWidth(card);
  return (
    <div className={`dz-card dz-component ${selected ? 'is-selected' : ''}`} style={{ width }}>
      <div className="dz-card-head">
        <Icon name="box" size={13} />
        <span className="dz-card-title">{src ? blockLabel(src.spec, card.path) : '组件'}</span>
        {src && <span className="dz-route">来自 {src.spec.name}</span>}
      </div>
      <div className="dz-card-body nodrag nowheel">
        {!spec ? (
          <div className="dz-missing">来源区块已不存在</div>
        ) : small ? (
          <SpecPlaceholder spec={spec} height={COMPONENT_H} />
        ) : (
          <PreviewFrame spec={spec} mockData={project.mockData} bare width={width} height={COMPONENT_H} title="组件预览" />
        )}
      </div>
    </div>
  );
});
