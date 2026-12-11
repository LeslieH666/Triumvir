import { memo, useMemo } from 'react';
import type { Node, NodeProps } from '@xyflow/react';
import type { BrandCard, BrandSpec, SlidesCard, SlideSpec } from '@shared/design/types';
import { Pill } from '../../ui';
import { useAssetUrls } from '../assets';
import { ORIGIN_LABELS, routeLabel, useDesignCtx } from '../context';
import { MediaPreviewFrame } from '../MediaPreviewFrame';
import { cardWidth } from '../ops';
import { SLIDE_LAYOUT_LABELS } from '../p4Ops';
import { ReviewBadge } from '../Reviews';

export function SlideThumbnail({ spec, slideId, assets, width, lazy }: {
  spec: SlideSpec; slideId: string; assets: Record<string, string>; width: number; lazy?: boolean;
}): React.JSX.Element {
  const page = spec.slides.find((slide) => slide.id === slideId);
  const assetId = page?.imageAssetId;
  const assetUrl = assetId ? assets[assetId] : undefined;
  const message = useMemo(() => ({
    type: 'render-slides', mode: 'preview', spec, slideId, assets: assetId && assetUrl ? { [assetId]: assetUrl } : {},
  } as const), [spec, slideId, assetId, assetUrl]);
  return <MediaPreviewFrame message={message} width={width} height={width * (spec.aspectRatio === '4:3' ? 3 / 4 : 9 / 16)} title={page?.title ?? '幻灯片'} lazy={lazy} />;
}

export const SlidesCardNode = memo(function SlidesCardNode({ data: { card }, selected }: NodeProps<Node<{ card: SlidesCard }, 'slides'>>): React.JSX.Element {
  const { project, slideTarget, setSlideTarget, select } = useDesignCtx();
  const ids = useMemo(() => card.spec.slides.flatMap((page) => page.imageAssetId ? [page.imageAssetId] : []), [card.spec.slides]);
  const assets = useAssetUrls(project.id, ids, project.rev);
  const width = cardWidth(card);
  return (
    <div className={`dz-card ${selected ? 'is-selected' : ''}`} style={{ width }}>
      <div className="dz-card-head">
        <span className="dz-card-title">{card.spec.name}</span>
        <Pill tone="accent">{ORIGIN_LABELS[card.origin]}</Pill>
        <ReviewBadge card={card} />
        {card.route && <span className="dz-route">{routeLabel(card.route)}</span>}
      </div>
      <ol className="dz-storyboard dz-slide-grid nodrag" aria-label="幻灯片页面">
        {card.spec.slides.map((page, i) => {
          const on = selected && (slideTarget?.cardId === card.id ? slideTarget.slideId === page.id : i === 0);
          return (
            <li key={page.id}>
              <button type="button" className={`dz-shot ${on ? 'is-on' : ''}`} aria-pressed={on}
                onClick={() => { select(card.id); setSlideTarget?.({ cardId: card.id, slideId: page.id }); }}>
                <span className="dz-shot-frame">
                  <SlideThumbnail spec={card.spec} slideId={page.id} assets={assets} width={(width - 32) / 3} lazy />
                </span>
                <span className="dz-shot-cap">
                  <span className="dz-shot-name">{i + 1}. {page.title}</span>
                  <span className="muted">{SLIDE_LAYOUT_LABELS[page.layout]}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
});

function brandAssetIds(spec: BrandSpec): string[] {
  const layers = spec.examples.flatMap((example) => example.composition.layers);
  return [
    ...(spec.logo.kind === 'asset' ? [spec.logo.assetId] : []),
    ...layers.flatMap((layer) => layer.kind === 'image' ? [layer.assetId] : layer.kind === 'ai' && layer.resultAssetId ? [layer.resultAssetId] : []),
  ];
}

export const BrandCardNode = memo(function BrandCardNode({ data: { card }, selected }: NodeProps<Node<{ card: BrandCard }, 'brand'>>): React.JSX.Element {
  const { project, select } = useDesignCtx();
  const width = cardWidth(card);
  const ids = useMemo(() => brandAssetIds(card.spec), [card.spec]);
  const assets = useAssetUrls(project.id, ids, project.rev);
  const message = useMemo(() => ({ type: 'render-brand', spec: card.spec, assets } as const), [card.spec, assets]);
  return (
    <div className={`dz-card ${selected ? 'is-selected' : ''}`} style={{ width }}>
      <div className="dz-card-head">
        <span className="dz-card-title">{card.spec.name}</span>
        <Pill tone="accent">品牌</Pill>
        <ReviewBadge card={card} />
        {card.route && <span className="dz-route">{routeLabel(card.route)}</span>}
      </div>
      <div className="dz-card-body nodrag" onPointerDown={() => select(card.id)}>
        <MediaPreviewFrame message={message} width={width} height={width * 0.7} title={`品牌套件 · ${card.spec.name}`} />
      </div>
    </div>
  );
});
