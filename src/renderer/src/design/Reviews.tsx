import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DesignEstimate, DesignOperation, DesignProject, DesignReviewScores, DesignRoute, ReviewableDesignCard } from '@shared/design/types';
import { Button, Dialog, Pill, Section } from '../ui';
import { isReady, useLocalAvailability } from '../availabilityStore';
import { designApi } from './api';
import { routeLabel } from './context';
import { commit, flush, getDesignState, useDesign } from './designStore';
import { estimateText } from './GenerateBar';
import { isDivergence, isReviewable, reviewAnnotationPatch } from './p4Ops';
import { useGenerateWithPrice } from './PriceConfirm';

const SCORE_LABELS: Record<keyof Omit<DesignReviewScores, 'total'>, string> = {
  briefFit: '简报契合', visualHierarchy: '视觉层级', coherence: '一致性', originality: '原创性',
};
const REVIEW_ROUTES: DesignRoute[] = [
  { agent: 'claude', provider: 'anthropic', channel: 'subscription' },
  { agent: 'codex', provider: 'openai', channel: 'subscription' },
  { agent: 'antigravity', provider: 'google', channel: 'subscription' },
];

export function ReviewBadge({ card }: { card: ReviewableDesignCard }): React.JSX.Element | null {
  if (!card.reviews?.length) return null;
  const score = Math.round(card.reviews.reduce((sum, review) => sum + review.scores.total, 0) / card.reviews.length);
  return <Pill tone="accent" className="dz-review-badge">互评 {score} · {card.reviews.length} 家</Pill>;
}

export function ReviewDetails({ project, card }: { project: DesignProject; card: ReviewableDesignCard }): React.JSX.Element | null {
  const [error, setError] = useState('');
  if (!card.reviews?.length) return null;
  return (
    <Section title="交叉审美">
      {card.reviews.map((review) => {
        const adopted = card.annotations?.some((note) => note.sourceReviewId === review.id);
        return (
          <div className="dz-note" key={review.id}>
            <div className="dz-row">
              <span className="muted small">{routeLabel(review.route)}</span>
              <Pill tone="accent">{review.scores.total} 分</Pill>
            </div>
            <dl className="dz-review-scores small">
              {(Object.keys(SCORE_LABELS) as (keyof typeof SCORE_LABELS)[]).map((key) => (
                <div key={key}><dt>{SCORE_LABELS[key]}</dt><dd>{review.scores[key]}</dd></div>
              ))}
            </dl>
            <p className="dz-note-text">{review.suggestion}</p>
            <Button size="sm" variant="soft" disabled={adopted || !review.suggestion.trim()} onClick={() => {
              try {
                commit(reviewAnnotationPatch(project, card.id, review.id), '采纳互评建议');
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            }}>
              {adopted ? '已采纳' : '采纳为批注'}
            </Button>
          </div>
        );
      })}
      {error && <div role="alert" className="small">{error}</div>}
    </Section>
  );
}

export function ReviewControl({ project }: { project: DesignProject }): React.JSX.Element {
  const { tasks, dirty } = useDesign();
  const { map } = useLocalAvailability();
  const [request, setRequest] = useState<Extract<DesignOperation, { kind: 'cross-review' }> | null>(null);
  const [quote, setQuote] = useState<{ key: string; estimates?: DesignEstimate[]; rev?: number; error?: string } | null>(null);
  const flow = useGenerateWithPrice();
  const candidates = project.cards.filter(isReviewable);
  const recent = Object.values(tasks).reverse().find((t) =>
    t.projectId === project.id && t.status === 'done' && t.cardIds?.length && isDivergence(t.kind));
  const recentIds = candidates.filter((card) => recent?.cardIds?.includes(card.id)).map((card) => card.id);
  const suggested = project.settings.crossReview && recentIds.length > 0 && !Object.values(tasks).some((t) =>
    t.projectId === project.id && t.status !== 'error' && t.operation?.kind === 'cross-review' && recentIds.every((id) =>
      t.operation?.kind === 'cross-review' && t.operation.cardIds.includes(id)));
  const running = Object.values(tasks).some((t) => t.projectId === project.id && t.status === 'running' && t.kind === 'cross-review');
  const key = request ? JSON.stringify(request) : '';
  const currentQuote = quote?.key === key && quote.rev === project.rev && !dirty ? quote : null;
  useEffect(() => {
    if (!key || !request?.cardIds.length) return;
    let alive = true;
    void (async () => {
      await flush();
      const current = getDesignState().project;
      if (!alive || current?.id !== project.id) return;
      const rev = current.rev;
      try {
        const result = await designApi().estimate(project.id, JSON.parse(key) as DesignOperation);
        if (alive) setQuote(result.ok ? { key, estimates: result.value, rev } : { key, error: result.error.message, rev });
      } catch (err) {
        if (alive) setQuote({ key, rev, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => { alive = false; };
  }, [key, project.id, project.rev, request?.cardIds.length]);

  const open = (): void => {
    const available = REVIEW_ROUTES.filter((route) => isReady(map?.[route.agent]));
    setRequest({ kind: 'cross-review', cardIds: recentIds.length ? recentIds : candidates.map((card) => card.id), routes: available.length ? available : REVIEW_ROUTES });
    setQuote(null);
  };
  return (
    <>
      <Button size="sm" variant={suggested ? 'soft' : 'ghost'} disabled={!candidates.length || running}
        title={suggested ? '为本轮发散方案预估互评用量' : '查看互评预估'} onClick={open}>
        {running ? '互评中…' : '请各家互评'}
      </Button>
      {request && createPortal(
        <Dialog title="交叉审美 · 盲评预估" onClose={() => setRequest(null)} footer={
          <Button variant="primary" disabled={!currentQuote?.estimates?.length || flow.busy} onClick={() => {
            setRequest(null);
            void flow.start(request, currentQuote?.rev);
          }}>开始互评</Button>
        }>
          <fieldset className="dz-review-targets">
            <legend>参与互评的卡片</legend>
            {candidates.map((card) => <label className="small" key={card.id}>
              <input type="checkbox" checked={request.cardIds.includes(card.id)} onChange={(event) => {
                const cardIds = event.target.checked ? [...request.cardIds, card.id] : request.cardIds.filter((id) => id !== card.id);
                setRequest({ ...request, cardIds });
              }} />
              {'spec' in card ? card.spec.name : card.name}
            </label>)}
          </fieldset>
          {!request.cardIds.length ? <p className="muted small">请至少选择一张参与互评的卡片</p> :
            currentQuote?.error ? <p role="alert">{currentQuote.error}</p> :
            currentQuote?.estimates ? (
              currentQuote.estimates.length ? <ul className="dz-p4-estimates">
                {currentQuote.estimates.map((estimate, index) => <li className="small" key={index}>{routeLabel(estimate.route)} · {estimateText(estimate)}</li>)}
              </ul> : <p className="muted small">所选卡片没有可参与盲评的 Agent（各家不会评审自己的方案）。</p>
            ) : <p className="muted small">正在预估…</p>}
        </Dialog>, document.body)}
      {flow.dialog}
    </>
  );
}
