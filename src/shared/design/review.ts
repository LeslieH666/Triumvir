import type { AdoptReviewSuggestionPatch, Annotation, DesignCard, ReviewableDesignCard } from './types';

export function isReviewableCard(card: DesignCard): card is ReviewableDesignCard {
  return card.kind === 'candidate' || card.kind === 'image' || card.kind === 'video' || card.kind === 'slides' || card.kind === 'brand';
}

export const adoptReviewSuggestionPatch: AdoptReviewSuggestionPatch = (card, reviewId, details) => {
  const review = card.reviews?.find(({ id }) => id === reviewId);
  if (!review || card.annotations?.some(({ sourceReviewId, id }) => sourceReviewId === reviewId || id === details.id)) return [];
  const annotation: Annotation = { ...details, path: '', text: review.suggestion, sourceReviewId: review.id };
  return card.annotations ? [{ op: 'add', path: '/annotations/-', value: { ...annotation } }]
    : [{ op: 'add', path: '/annotations', value: [{ ...annotation }] }];
};
