import { memo, useState } from 'react';
import { NodeResizer, type Node, type NodeProps } from '@xyflow/react';
import type { GroupCard } from '@shared/design/types';
import { useDesignCtx } from '../context';
import { cardIndex, renameGroupPatch } from '../ops';
import { commit } from '../designStore';

export type GroupNodeType = Node<{ card: GroupCard }, 'group'>;

/** 分组：拖入的卡片成为成员，随分组一起移动 */
export const GroupNode = memo(function GroupNode({ data, selected }: NodeProps<GroupNodeType>): React.JSX.Element {
  const { card } = data;
  const { project } = useDesignCtx();
  const [editing, setEditing] = useState(false);
  return (
    <div className={`dz-group ${selected ? 'is-selected' : ''}`}>
      <NodeResizer
        isVisible={selected}
        minWidth={240}
        minHeight={160}
        onResizeEnd={(_, p) => {
          const i = cardIndex(project, card.id);
          commit(
            [
              { op: card.w === undefined ? 'add' : 'replace', path: `/cards/${i}/w`, value: Math.round(p.width) },
              { op: card.h === undefined ? 'add' : 'replace', path: `/cards/${i}/h`, value: Math.round(p.height) },
              { op: 'replace', path: `/cards/${i}/x`, value: Math.round(p.x) },
              { op: 'replace', path: `/cards/${i}/y`, value: Math.round(p.y) },
            ],
            '调整分组大小',
          );
        }}
      />
      <div className="dz-group-head dz-card-head">
        {editing ? (
          <input
            className="dz-group-input nodrag"
            defaultValue={card.label}
            autoFocus
            aria-label="分组名称"
            onBlur={(e) => {
              setEditing(false);
              const v = e.target.value.trim();
              if (v && v !== card.label) commit(renameGroupPatch(project, card.id, v), '重命名分组');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') setEditing(false);
            }}
          />
        ) : (
          <span className="dz-card-title" onDoubleClick={() => setEditing(true)} title="双击重命名">
            {card.label}
          </span>
        )}
      </div>
    </div>
  );
});
