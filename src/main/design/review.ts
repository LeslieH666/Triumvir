import { z } from 'zod';
import { isReviewableCard } from '@shared/design/review';
import type { Block, DesignProject, DesignReviewScores, ReviewableDesignCard } from '@shared/design/types';
import type { AgentId } from '@shared/types';
import { DesignFailure } from './errors';
import { sourceHash } from './paid-quote';
import { scoreDimensions } from './schema';

const short = (value?: string, limit = 180) => value?.replace(/\s+/g, ' ').slice(0, limit) ?? '';

function summarizeBlocks(blocks: Block[]) {
  return blocks.slice(0, 5).map(({ type, title, span, children, props }) => ({
    type, title: short(title, 72), span, childTypes: children?.slice(0, 4).map(({ type }) => type),
    text: typeof props?.text === 'string' ? short(props.text, 100) : undefined,
  }));
}

export function compactBrief(brief: DesignProject['brief']) {
  return {
    summary: short(brief?.summary, 700), audience: short(brief?.audience),
    keywords: brief?.keywords.slice(0, 8).map((item) => short(item, 60)) ?? [],
    avoid: brief?.avoid.slice(0, 8).map((item) => short(item, 60)) ?? [],
  };
}

function summarize(card: ReviewableDesignCard): unknown {
  switch (card.kind) {
    case 'candidate': return {
      theme: short(card.spec.name), density: card.spec.tokens.density, style: card.spec.components,
      pages: card.spec.pages.slice(0, 4).map(({ name, layout, blocks }) => ({ title: short(name), layout, hierarchy: summarizeBlocks(blocks) })),
    };
    case 'slides': return {
      theme: short(card.spec.name), ratio: card.spec.aspectRatio,
      pages: card.spec.slides.slice(0, 8).map(({ title, layout, blocks }) => ({ title: short(title), layout, hierarchy: summarizeBlocks(blocks) })),
    };
    case 'image': return {
      theme: short(card.name), canvas: [card.composition.width, card.composition.height], background: card.composition.background,
      layers: card.composition.layers.slice(0, 16).map((layer) => ({
        kind: layer.kind, box: [layer.x, layer.y, layer.width, layer.height], opacity: layer.opacity, blend: layer.blendMode,
        intent: layer.kind === 'ai' ? short(layer.prompt) : layer.kind === 'text' ? short(layer.text) : undefined,
      })),
    };
    case 'video': return {
      theme: short(card.name), ratio: card.timeline.aspectRatio,
      shots: card.timeline.shots.map((shot) => ({
        title: short(shot.name), durationFrames: shot.durationFrames, transition: shot.transitionToNext,
        intent: shot.kind === 'ai' ? short(shot.prompt) : undefined,
        overlays: shot.overlays.map(({ kind }) => kind).slice(0, 8),
      })),
    };
    case 'brand': return {
      theme: short(card.spec.name), logo: card.spec.logo.kind === 'asset' ? '矢量图形' :
        { shapes: [...new Set(card.spec.logo.svg.match(/<(?:path|circle|rect|ellipse|polygon|text)\b/g) ?? [])].map((tag) => tag.slice(1)) },
      palette: card.spec.palette, fonts: card.spec.fonts, applications: card.spec.examples.map(({ kind }) => kind),
    };
  }
}

export function reviewSourceHash(project: DesignProject, card: ReviewableDesignCard): string {
  const spec = card.kind === 'image' ? [card.name, card.composition] : card.kind === 'video'
    ? [card.name, { ...card.timeline, shots: card.timeline.shots.map(({ poster: _poster, clip: _clip, ...shot }) => shot) }]
    : [card.spec, card.kind === 'candidate' ? project.mockData : undefined];
  return sourceHash([project.brief, card.kind, spec]);
}

export type ReviewContributor = { cardId: string; agent: AgentId };
type ReviewAuthors = ReadonlyMap<string, readonly AgentId[]>;
const projectAuthors = new WeakMap<DesignProject, ReviewAuthors>();

// Authors are main-process metadata. New edges snapshot their sources and do not lose authors when removed.
export function recordReviewAuthors(project: DesignProject, prior: ReviewAuthors = new Map(),
  edges: DesignProject['edges'] = project.edges, contributor?: ReviewContributor): ReviewAuthors {
  const authors = new Map([...prior].map(([id, agents]) => [id, new Set(agents)]));
  const children = new Map<string, string[]>();
  for (const { from, to } of edges) {
    const targets = children.get(from) ?? [];
    targets.push(to);
    children.set(from, targets);
  }
  const add = (id: string, agent: AgentId) => {
    const agents = authors.get(id) ?? new Set<AgentId>();
    if (agents.has(agent)) return false;
    agents.add(agent);
    authors.set(id, agents);
    return true;
  };
  for (const card of project.cards) {
    if (isReviewableCard(card) && card.route) add(card.id, card.route.agent);
  }
  if (contributor) add(contributor.cardId, contributor.agent);
  const pending = [...children.keys()].flatMap((id) => [...(authors.get(id) ?? [])].map((agent) => ({ id, agent })));
  for (const { id, agent } of pending) {
    for (const child of children.get(id) ?? []) {
      if (add(child, agent)) pending.push({ id: child, agent });
    }
  }
  const snapshot = new Map([...authors].map(([id, agents]) => [id, [...agents].sort()]));
  projectAuthors.set(project, snapshot);
  return snapshot;
}

export function reviewAuthors(project: DesignProject): ReviewAuthors {
  return projectAuthors.get(project) ?? recordReviewAuthors(project);
}

export function reviewOwnership(project: DesignProject) {
  const authors = reviewAuthors(project);
  return (id: string, reviewer: AgentId) => authors.get(id)?.includes(reviewer) ?? false;
}

export function blindReviewInput(project: DesignProject, ids: string[], reviewer: AgentId) {
  const owns = reviewOwnership(project);
  const cards = ids.map((id) => {
    const card = project.cards.find((entry) => entry.id === id);
    if (!card || !isReviewableCard(card)) throw new DesignFailure('NOT_FOUND', '找不到可互评的方案');
    return card;
  }).filter((card) => !owns(card.id, reviewer));

  const aliases = new Map(cards.map((card, index) => [`C${index + 1}`, { id: card.id, sourceHash: reviewSourceHash(project, card) }]));
  return {
    aliases,
    input: { brief: compactBrief(project.brief), cards: cards.map((card, index) => ({
      alias: `C${index + 1}`, medium: card.kind === 'candidate' ? 'ui' : card.kind, summary: summarize(card),
    })) },
  };
}

const entry = z.strictObject({
  alias: z.string(), scores: scoreDimensions, suggestion: z.string().trim().min(1).max(500),
});
type ParsedReview = { alias: string; scores: DesignReviewScores; suggestion: string };

export function parseReviewScores(input: unknown, aliases: ReadonlySet<string>): ParsedReview[] {
  const { reviews } = z.strictObject({ reviews: z.array(z.unknown()).max(48) }).parse(input);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const valid: ParsedReview[] = [];
  for (const row of reviews) {
    const result = entry.safeParse(row);
    if (!result.success || !aliases.has(result.data.alias)) continue;
    const { alias, scores, suggestion } = result.data;
    if (seen.has(alias)) duplicates.add(alias);
    else {
      seen.add(alias);
      valid.push({ alias, scores: { ...scores, total: Math.round(Object.values(scores).reduce((sum, value) => sum + value, 0) / 4) }, suggestion });
    }
  }
  const unambiguous = valid.filter(({ alias }) => !duplicates.has(alias));
  if (!unambiguous.length) throw new DesignFailure('INVALID_OUTPUT', '评审未返回有效评分', true);
  return unambiguous;
}
