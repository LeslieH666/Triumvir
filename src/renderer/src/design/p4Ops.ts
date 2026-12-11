import { applyBrandPatch } from '@shared/design/brand';
import { adoptReviewSuggestionPatch, isReviewableCard } from '@shared/design/review';
import type {
  DesignOperation,
  DesignProject, Patch, ReviewableDesignCard, SlideLayout, SlidesCard,
} from '@shared/design/types';
import { cardIndex, newId, prefixPatch, specPatch } from './ops';

export const SLIDE_LAYOUT_LABELS: Record<SlideLayout, string> = {
  title: '标题页', bullets: '要点', 'image-text': '图文', chart: '数据图', comparison: '对比', closing: '结尾',
};

export { isReviewableCard as isReviewable };

export function isDivergence(kind: DesignOperation['kind']): boolean {
  return kind === 'diverge' || kind === 'image-diverge' || kind === 'video-diverge' || kind === 'slides-diverge' || kind === 'brand-diverge';
}

export function brandProjectPatch(project: DesignProject, brandId: string, targetId: string): Patch {
  const brand = project.cards.find((card) => card.id === brandId);
  const target = project.cards.find((card) => card.id === targetId);
  if (brand?.kind !== 'brand' || (target?.kind !== 'slides' && target?.kind !== 'candidate')) return [];
  return specPatch(project, targetId, applyBrandPatch(brand, target));
}

export function reviewAnnotationPatch(project: DesignProject, cardId: string, reviewId: string): Patch {
  const card = project.cards.find((item) => item.id === cardId);
  if (!card || !isReviewableCard(card)) return [];
  return prefixPatch(
    adoptReviewSuggestionPatch(card, reviewId, { id: newId('note'), createdAt: Date.now() }),
    `/cards/${cardIndex(project, card.id)}`,
  );
}

export function slidePagePatch(project: DesignProject, cardId: string, slideId: string, edits: Partial<Pick<SlidesCard['spec']['slides'][number], 'title' | 'layout'>> & { imageAssetId?: string | null }): Patch {
  const card = project.cards.find((item) => item.id === cardId);
  const index = card?.kind === 'slides' ? card.spec.slides.findIndex((page) => page.id === slideId) : -1;
  if (card?.kind !== 'slides' || index < 0) return [];
  const slide = card.spec.slides[index];
  const patch: Patch = [];
  const title = edits.title?.trim();
  if (title && title !== slide.title) patch.push({ op: 'replace', path: `/slides/${index}/title`, value: title });
  if (edits.layout && edits.layout !== slide.layout) patch.push({ op: 'replace', path: `/slides/${index}/layout`, value: edits.layout });
  const layout = edits.layout ?? slide.layout;
  const imagePath = `/slides/${index}/imageAssetId`;
  if (layout !== 'image-text' || edits.imageAssetId === null) {
    if (slide.imageAssetId !== undefined) patch.push({ op: 'remove', path: imagePath });
  } else if (edits.imageAssetId && edits.imageAssetId !== slide.imageAssetId) {
    patch.push({ op: slide.imageAssetId ? 'replace' : 'add', path: imagePath, value: edits.imageAssetId });
  }
  return specPatch(project, cardId, patch);
}

function reviewContent(project: DesignProject, card: ReviewableDesignCard): unknown {
  switch (card.kind) {
    case 'image': return [card.name, card.composition];
    case 'video': return [card.name, { ...card.timeline, shots: card.timeline.shots.map(({ poster, clip, ...shot }) => shot) }];
    case 'candidate': return [card.spec, project.mockData];
    default: return card.spec;
  }
}

/** save 只回传 rev，乐观编辑期间让旧评分立即从界面失效。 */
export function hideStaleReviews(before: DesignProject, after: DesignProject): DesignProject {
  const old = new Map(before.cards.filter(isReviewableCard).filter((card) => card.reviews?.length).map((card) => [card.id, card]));
  if (!old.size) return after;
  const briefChanged = JSON.stringify(before.brief) !== JSON.stringify(after.brief);
  return {
    ...after,
    cards: after.cards.map((card) => {
      if (!isReviewableCard(card) || !card.reviews?.length || !old.has(card.id)) return card;
      if (!briefChanged && JSON.stringify(reviewContent(before, old.get(card.id)!)) === JSON.stringify(reviewContent(after, card))) return card;
      return { ...card, reviews: [] };
    }),
  };
}
