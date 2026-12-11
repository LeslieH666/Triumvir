import { ReviewBadge } from '../Reviews';
import { memo, useState } from 'react';
import { useViewportStore, type Node, type NodeProps } from '@xyflow/react';
import type { CandidateCard as Candidate, DesignSpec } from '@shared/design/types';
import { Icon, Pill } from '../../ui';
import { AnnotationLayer } from '../AnnotationLayer';
import { useAssetUrl } from '../assets';
import { ORIGIN_LABELS, routeLabel, useDesignCtx } from '../context';
import { commit } from '../designStore';
import { addAnnotationPatch, cardWidth, extractComponentPatch, removeAnnotationPatch, togglePinPatch } from '../ops';
import { PreviewFrame } from '../PreviewFrame';

export type CandidateNode = Node<{ card: Candidate }, 'candidate'>;

/** 缩放比例低于该值时不加载 iframe，改显示缩略图或占位 */
export const THUMB_ZOOM = 0.4;
export const useSmallZoom = (): boolean => useViewportStore((s) => s.transform[2] < THUMB_ZOOM);

/** 缩略占位：方案名 + 主要配色 */
export function SpecPlaceholder({ spec, height }: { spec: DesignSpec; height: number }): React.JSX.Element {
  const c = spec.tokens.color;
  return (
    <div className="dz-placeholder" style={{ height, background: c.bg, color: c.text }}>
      <div className="dz-placeholder-name">{spec.name}</div>
      <div className="dz-swatches">
        {[c.primary, c.accent, c.positive, c.negative, c.surface].map((x, i) => (
          <i key={i} style={{ background: x }} />
        ))}
      </div>
    </div>
  );
}

export const CandidateCardNode = memo(function CandidateCardNode({ data, selected }: NodeProps<CandidateNode>): React.JSX.Element {
  const { card } = data;
  const { project, target, setTarget, select } = useDesignCtx();
  const small = useSmallZoom();
  const [pageId, setPageId] = useState<string | undefined>(undefined);
  const width = cardWidth(card);
  const thumb = useAssetUrl(project.id, small ? card.thumbnail : undefined, project.rev);
  const pick = target?.cardId === card.id ? target : null;
  const open = card.annotations.filter((a) => !a.resolved);
  const highlights = [...new Set(open.map((a) => a.path))];
  const page = card.spec.pages.find((p) => p.id === pageId) ?? card.spec.pages[0];
  const previewH = Math.round((800 * width) / 1280);

  return (
    <div className={`dz-card dz-candidate ${selected ? 'is-selected' : ''}`} style={{ width }}>
      <div className="dz-card-head">
        <span className="dz-card-title" title={card.spec.rationale ?? card.spec.name}>
          {card.spec.name}
        </span>
        <Pill tone={card.origin === 'local' || card.origin === 'mix' ? 'ok' : 'accent'}>{ORIGIN_LABELS[card.origin]}</Pill>
        <ReviewBadge card={card} />
        {card.route && (
          <span className="dz-route" title="生成通道">
            {routeLabel(card.route)}
          </span>
        )}
        {open.length > 0 && (
          <span className="dz-note-count" title={`${open.length} 条待处理批注`}>
            <Icon name="pencil" size={11} />
            {open.length}
          </span>
        )}
        <span className="dz-spacer" />
        {card.spec.pages.length > 1 && (
          <select
            className="dz-page-select nodrag"
            value={page?.id}
            aria-label="预览页面"
            onChange={(e) => {
              setPageId(e.target.value);
              if (pick) setTarget(null);
            }}
          >
            {card.spec.pages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className={`dz-pin nodrag ${card.pinned ? 'is-on' : ''}`}
          aria-label={card.pinned ? '取消标星' : '标星'}
          title={card.pinned ? '取消标星' : '标星'}
          onClick={() => commit(togglePinPatch(project, card.id), card.pinned ? '取消标星' : '标星')}
        >
          ★
        </button>
      </div>
      <div className="dz-card-body nodrag nowheel" onPointerDown={() => select(card.id)}>
        {small ? (
          thumb ? (
            <img className="dz-thumb" src={thumb} alt={card.spec.name} style={{ width, height: previewH }} />
          ) : (
            <SpecPlaceholder spec={card.spec} height={previewH} />
          )
        ) : (
          <PreviewFrame
            spec={card.spec}
            mockData={project.mockData}
            pageId={page?.id}
            highlights={highlights}
            pickable
            width={width}
            title={`预览：${card.spec.name}`}
            onPage={(id) => {
              setPageId(id);
              setTarget(null);
            }}
            onPick={(path, rect) => {
              select(card.id);
              setTarget({ cardId: card.id, path, rect, open: true });
            }}
          />
        )}
        {pick?.open && !small && (
          <AnnotationLayer
            spec={card.spec}
            path={pick.path}
            rect={pick.rect}
            bounds={width}
            annotations={card.annotations}
            onAdd={(text) => commit(addAnnotationPatch(project, card.id, pick.path, text).patch, '添加批注')}
            onRemove={(id) => commit(removeAnnotationPatch(project, card.id, id), '删除批注')}
            onExtract={() => {
              const r = extractComponentPatch(project, card.id, pick.path);
              commit(r.patch, '截取组件');
              setTarget({ ...pick, open: false });
            }}
            onClose={() => setTarget({ ...pick, open: false })}
          />
        )}
      </div>
    </div>
  );
});
