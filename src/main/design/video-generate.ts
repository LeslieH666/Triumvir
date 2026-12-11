import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { sanitizeCss, sanitizeCustomHtml } from '@shared/design/sanitize';
import type {
  DesignEstimate, DesignProgress, DesignProject, DesignRoute, VideoCard, VideoDesignOp, VideoFormat, VideoShot,
} from '@shared/design/types';
import { DesignFailure, designAgentFailure, designError } from './errors';
import type { ImageApiSettings } from './image-api';
import type { RasterImage } from './image-bytes';
import { PaidQuotes } from './paid-quote';
import { videoOpSchema, videoShotSchema, videoTimelineSchema } from './schema';
import type { DesignStore } from './store';
import { requestGeminiVideo, videoEstimate, type GeminiVideoReference } from './video-api';
import type { VideoBytes } from './video-bytes';
import { compositionHash, renderedVideoTimeline, shotHash } from './video-timeline';

type CodeShot = Extract<VideoShot, { kind: 'code' }>;
type Send = (event: DesignProgress) => void;
type UpdateFrames = (completed: number, total: number) => void;
export interface TextJob<T> {
  route: DesignRoute;
  prompt: string;
  prefix: string;
  outputTokens: number;
  parse: (value: unknown) => T;
}
type Ask = <T>(job: TextJob<T>, signal: AbortSignal, onRoute: (route: DesignRoute) => void) => Promise<T>;
type EstimateText = (job: TextJob<unknown>) => DesignEstimate;
export interface VideoRenderer {
  poster(format: VideoFormat, shot: CodeShot, signal: AbortSignal): Promise<RasterImage>;
  render(format: VideoFormat, shot: CodeShot, signal: AbortSignal, progress: UpdateFrames): Promise<{ video: VideoBytes; poster: RasterImage }>;
  compose(card: VideoCard, urls: string[], signal: AbortSignal, progress: UpdateFrames): Promise<VideoBytes>;
}

const promptPrefix = `你是短片分镜设计师。只返回一个 JSON 对象，不用 Markdown，不使用工具。
镜头字段：id、name、kind、durationFrames、overlays（可为 []）。code 补充 html、css（不使用 JS、外链、图片 URL 或自定义字体，CSS 动画用 @keyframes）；ai 补充 prompt、referenceAssetIds（仅用输入中的图片 ID，可为空，最多 6 张），时长 90–450 帧且是 30 的倍数。
code 的 HTML 挂载在 shadow root 的 .shot-root 中。CSS 用 .shot-root 或其子元素选择器设背景、尺寸和排版；body 和 :root 选择器不会命中。
视频 30 fps，code 时长 1–450 帧。可选 transitionToNext 为 {"kind":"cut"} 或 {"kind":"crossfade","durationFrames":整数1至60}，结尾不要淡化，单镜头出入转场之和须小于镜头时长。
叠加层字段：id、kind（subtitle 或 text）、startFrame、endFrame（镜头内半开帧区间）、x、y、width、height（像素矩形，位于画布内）、text、fontSize、color（#RRGGBB）、可选 align（left、center、right）。不要写 poster 或 clip。`;
const storyboardResponse = z.strictObject({
  name: z.string().trim().min(1).max(160), shots: z.array(videoShotSchema).min(1).max(12),
});

export function isVideoOperation(op: { kind?: unknown } | null | undefined): op is VideoDesignOp {
  return op?.kind === 'video-diverge' || op?.kind === 'video-redo-shot' ||
    op?.kind === 'video-render-shot' || op?.kind === 'video-compose';
}

function inputOf(op: unknown): VideoDesignOp {
  const parsed = videoOpSchema.safeParse(op);
  if (!parsed.success) throw new DesignFailure('INVALID_INPUT', '视频操作参数无效');
  return parsed.data;
}

function cardOf(project: DesignProject, id: string): VideoCard {
  const card = project.cards.find((item) => item.id === id);
  if (card?.kind !== 'video') throw new DesignFailure('NOT_FOUND', '找不到该视频卡片，可能已被删除');
  return card;
}

function shotOf(card: VideoCard, id: string): VideoShot {
  const shot = card.timeline.shots.find((item) => item.id === id);
  if (!shot) throw new DesignFailure('NOT_FOUND', '找不到该镜头，可能已被删除');
  return shot;
}

function formatOf({ timeline: { aspectRatio, fps } }: VideoCard): VideoFormat {
  return { aspectRatio, fps };
}

function cleanShot(shot: VideoShot, project: DesignProject): VideoShot {
  delete shot.clip;
  delete shot.poster;
  if (shot.kind === 'code') {
    const html = sanitizeCustomHtml(shot.html);
    if (!html.trim()) throw new DesignFailure('INVALID_SPEC', '分镜中的代码镜头缺少可渲染的 HTML 内容');
    return { ...shot, html, css: sanitizeCss(shot.css) };
  }
  for (const id of shot.referenceAssetIds) {
    if (!project.assets.some((asset) => asset.id === id && asset.mime.startsWith('image/'))) {
      throw new DesignFailure('INVALID_ASSET', '镜头引用了当前项目资产库中不存在的参考图');
    }
  }
  return { ...shot, referenceAssetIds: [...new Set(shot.referenceAssetIds)] };
}

function replaceCard(project: DesignProject, card: VideoCard): DesignProject {
  return { ...project, cards: project.cards.map((item) => item.id === card.id ? card : item) };
}

function replaceTimeline(card: VideoCard, shots: VideoShot[]): VideoCard {
  const timeline = { ...card.timeline, shots };
  const composition = card.composition?.sourceHash === compositionHash(timeline) ? card.composition : undefined;
  return { ...card, timeline, composition };
}

function sameShot(current: VideoCard, initial: VideoCard, shot: VideoShot): VideoShot {
  const live = shotOf(current, shot.id);
  if (shotHash(current.timeline, live) !== shotHash(initial.timeline, shot)) throw conflict();
  return live;
}

function conflict(): DesignFailure {
  return new DesignFailure('CONFLICT', '视频分镜或素材在操作期间已变化，请刷新后再试', true);
}

export class VideoGenerator {
  private readonly inFlightPaidShots = new Set<string>();
  private readonly quotes = new PaidQuotes('视频');

  constructor(private readonly store: DesignStore, private readonly renderer?: VideoRenderer,
    private readonly settings?: Pick<ImageApiSettings, 'resolveGoogleCredential'>,
    private readonly requestVideo = requestGeminiVideo,
    private readonly prepareReference?: (url: string) => Promise<GeminiVideoReference>,
  ) {}

  estimate(project: DesignProject, input: unknown, estimateText: EstimateText, issueConfirmation = true): DesignEstimate[] {
    const op = inputOf(input);
    if (op.kind === 'video-diverge') return this.storyboardJobs(project, op).map(estimateText);
    if (op.kind === 'video-redo-shot') return [estimateText(this.redoJob(project, op))];
    const card = cardOf(project, op.cardId);
    if (op.kind === 'video-compose') return [];
    const shot = this.renderShot(card, op);
    if (shot.kind !== 'ai' || !op.route) return [];
    this.assertPaidShotAvailable(JSON.stringify([project.id, card.id, shot.id]));
    const { estimate, credentialVersion } = this.price(shot, op.route);
    if (!issueConfirmation) return [estimate];
    return [{ ...estimate, confirmation: this.quotes.issue(project, op, [{ estimate, credentialVersion }]) }];
  }

  authorize(project: DesignProject, input: unknown, baseRev: number, token?: string) {
    const op = inputOf(input);
    if (op.kind === 'video-diverge') return { op };
    if (op.kind === 'video-redo-shot') {
      shotOf(cardOf(project, op.cardId), op.shotId);
      return { op };
    }
    const card = cardOf(project, op.cardId);
    if (op.kind === 'video-compose') return { op };
    const shot = this.renderShot(card, op);
    if (shot.kind !== 'ai' || !op.route) return { op };
    const route = op.route;
    const lockKey = JSON.stringify([project.id, card.id, shot.id]);
    const { work, expiresAt } = this.quotes.consume(project, op, baseRev, token, () => {
      this.assertPaidShotAvailable(lockKey);
      const work = this.price(shot, route);
      return { work, prices: [{ estimate: work.estimate, credentialVersion: work.credentialVersion }] };
    });
    this.inFlightPaidShots.add(lockKey);
    return { op, paid: { ...work, expiresAt, lockKey } };
  }

  private assertPaidShotAvailable(key: string): void {
    if (this.inFlightPaidShots.has(key)) {
      throw new DesignFailure('VIDEO_SHOT_BUSY', '该 AI 镜头正在生成，请等待当前任务结束', true);
    }
  }

  private price(shot: Extract<VideoShot, { kind: 'ai' }>, route: NonNullable<Extract<VideoDesignOp, { kind: 'video-render-shot' }>['route']>) {
    if (!this.settings) throw new DesignFailure('API_KEY_REQUIRED', 'AI 视频只能走 API 按量付费，请先前往「设置 → 图片 API」配置 Gemini API Key');
    const { credentialVersion } = this.settings.resolveGoogleCredential();
    return { estimate: videoEstimate(shot, route), credentialVersion };
  }

  private renderShot(card: VideoCard, op: Extract<VideoDesignOp, { kind: 'video-render-shot' }>): VideoShot {
    const shot = shotOf(card, op.shotId);
    if ((shot.kind === 'ai') !== !!op.route) throw new DesignFailure('INVALID_ROUTE', 'AI 镜头只能走 Gemini API 按量付费渲染，代码镜头请使用本地渲染');
    return shot;
  }

  private storyboardJobs(project: DesignProject, op: Extract<VideoDesignOp, { kind: 'video-diverge' }>) {
    const imageIds = project.assets.filter(({ mime }) => mime.startsWith('image/')).map(({ id }) => id).slice(0, 30);
    return op.routes.map((route, index): TextJob<{ name: string; shots: VideoShot[] }> => ({
      route, outputTokens: 4000,
      prefix: promptPrefix + '\n返回 {"name":"短片名","shots":[镜头...]}，只生成一份分镜。镜头 ID 不能重复。',
      prompt: JSON.stringify({ description: op.prompt, format: op.format, imageIds,
        direction: ['清晰有节奏', '强调情绪氛围', '尝试独特视觉语言'][index] }),
      parse: (output) => {
        const { name, shots } = storyboardResponse.parse(output);
        return { name, shots: videoTimelineSchema.parse({ ...op.format, shots: shots.map((shot) => cleanShot(shot, project)) }).shots };
      },
    }));
  }

  private redoJob(project: DesignProject, op: Extract<VideoDesignOp, { kind: 'video-redo-shot' }>): TextJob<VideoShot> {
    const card = cardOf(project, op.cardId);
    const original = shotOf(card, op.shotId);
    const { clip, poster, ...shot } = original;
    return {
      route: op.route, outputTokens: 2400,
      prefix: promptPrefix + '\n只返回修改后的一个镜头对象，保留镜头 ID，不改变邻居。',
      prompt: JSON.stringify({ shot, description: op.description, format: formatOf(card),
        imageIds: project.assets.filter(({ mime }) => mime.startsWith('image/')).map(({ id }) => id).slice(0, 30) }),
      parse: (output) => {
        const revised = cleanShot({ ...videoShotSchema.parse(output), id: original.id }, project);
        videoTimelineSchema.parse({ ...card.timeline, shots: card.timeline.shots.map((shot) => shot.id === original.id ? revised : shot) });
        return revised;
      },
    };
  }

  async run(taskId: string, project: DesignProject, work: ReturnType<VideoGenerator['authorize']>,
    signal: AbortSignal, send: Send, ask: Ask, estimateText: EstimateText,
  ): Promise<void> {
    const { op, paid } = work;
    const base = { taskId, projectId: project.id };
    const emit: Send = (event) => { try { send(event); } catch { /* The initiating window may already be closed. */ } };
    const timeout = AbortSignal.timeout(op.kind === 'video-render-shot' && paid ? 15 * 60_000 : 5 * 60_000);
    const active = AbortSignal.any([signal, timeout]);
    const report = (error: unknown, route?: DesignRoute) => emit({ ...base, type: 'error', route,
      error: designError(signal.aborted ? new DesignFailure('CANCELLED', '已取消视频任务', true) :
        timeout.aborted ? new DesignFailure('TIMEOUT', '视频任务超时，请重试', true) : error) });
    const phase = (phase: 'storyboard' | 'poster' | 'render' | 'provider' | 'compose',
      cardId?: string, shotId?: string, skippedShotIds?: string[],
    ) => {
      const event = { ...base, type: 'video-progress' as const, phase, cardId, shotId,
        ...(skippedShotIds?.length && { skippedShotIds }) };
      emit(event);
      return (completed: number, total: number) => emit({ ...event, progress: { completed, total, unit: 'frame' } });
    };
    const publish = (saved: DesignProject, cardId: string, assets: DesignProject['assets'] = [], shotId?: string) =>
      emit({ ...base, type: 'video-card', card: cardOf(saved, cardId), assets, rev: saved.rev, shotId });
    const runText = async <T>(job: TextJob<T>, run: (output: T, route: DesignRoute) => Promise<void>) => {
      let route = job.route;
      try {
        route = estimateText(job).route;
        let started = false;
        const output = await ask(job, active, (actual) => {
          if (!started || route.model !== actual.model) emit({ ...base, type: 'started', route: actual });
          started = true;
          route = actual;
        }).catch((error: unknown) => {
          if (error instanceof DesignFailure) throw error;
          throw designAgentFailure(error, '分镜生成失败，请检查所选 Agent 的登录状态、模型与订阅额度');
        });
        active.throwIfAborted();
        await run(output, route);
      } catch (error) {
        report(error, route);
      }
    };
    const addPosters = async (card: VideoCard, shotId?: string) => {
      if (!this.renderer) return;
      for (const shot of card.timeline.shots) {
        active.throwIfAborted();
        if (shot.kind !== 'code' || shot.poster || (shotId && shot.id !== shotId)) continue;
        phase('poster', card.id, shot.id);
        let poster: RasterImage;
        try {
          poster = await this.renderer.poster(formatOf(card), shot, active);
        } catch {
          active.throwIfAborted();
          continue; // The editable storyboard already exists, even when preview is unavailable.
        }
        const saved = await this.store.commitMedia(project.id, [poster], (live, [asset]) => {
          const current = cardOf(live, card.id);
          const original = sameShot(current, card, shot);
          if (original.poster) throw conflict();
          const artifact = { assetId: asset.id, sourceHash: shotHash(card.timeline, shot) };
          return replaceCard({ ...live, assets: [...live.assets, asset] }, { ...current, timeline: {
            ...current.timeline, shots: current.timeline.shots.map((item) => item.id === shot.id ? { ...item, poster: artifact } : item),
          } });
        }, active).catch((error: unknown) => {
          if (error instanceof DesignFailure && ['CONFLICT', 'NOT_FOUND'].includes(error.code)) return undefined;
          throw error;
        });
        if (saved) publish(saved.project, card.id, saved.assets, shot.id);
      }
    };
    try {
      if (op.kind === 'video-diverge') {
        phase('storyboard');
        await Promise.all(this.storyboardJobs(project, op).map((job) => runText(job, async ({ name, shots }, route) => {
          const id = randomUUID();
          const saved = await this.store.update(project.id, (current) => {
            active.throwIfAborted();
            const x = Math.max(0, ...current.cards.map((card) => card.x + (card.w ?? 520) + 60));
            const card: VideoCard = { kind: 'video', id, name, timeline: { ...op.format, shots }, x, y: 0,
              createdAt: Date.now(), origin: 'diverge', route };
            return { ...current, cards: [...current.cards, card] };
          });
          publish(saved, id);
          await addPosters(cardOf(saved, id));
        })));
      } else if (op.kind === 'video-redo-shot') {
        phase('storyboard', op.cardId, op.shotId);
        const initial = cardOf(project, op.cardId);
        const shot = shotOf(initial, op.shotId);
        await runText(this.redoJob(project, op), async (revised, route) => {
          const saved = await this.store.update(project.id, (live) => {
            active.throwIfAborted();
            const current = cardOf(live, initial.id);
            const original = shotOf(current, shot.id);
            if (!isDeepStrictEqual(shot, original) || current.timeline.aspectRatio !== initial.timeline.aspectRatio) throw conflict();
            const artifacts = shotHash(current.timeline, revised) === shotHash(initial.timeline, shot)
              ? { clip: original.clip, poster: original.poster } : {};
            return replaceCard(live, replaceTimeline(current, current.timeline.shots.map((item) =>
              item.id === shot.id ? { ...revised, ...artifacts } : item)));
          }, { cardId: initial.id, agent: route.agent });
          publish(saved, initial.id, [], shot.id);
          await addPosters(cardOf(saved, initial.id), shot.id);
        });
      } else {
        active.throwIfAborted();
        const card = cardOf(project, op.cardId);
        if (op.kind === 'video-compose') {
          const timeline = renderedVideoTimeline(card.timeline);
          const skippedShotIds = card.timeline.shots.filter((shot) => !shot.clip).map(({ id }) => id);
          const progress = phase('compose', card.id, undefined, skippedShotIds);
          if (!timeline.shots.length) throw new DesignFailure('VIDEO_NOT_READY', '请先渲染至少一个镜头，再合成整片');
          const urls = await Promise.all(timeline.shots.map((shot) => this.store.assetUrl(project.id, shot.clip!.assetId)));
          const hash = compositionHash(card.timeline);
          const video = await this.localRenderer().compose({ ...card, timeline }, urls, active, progress);
          const saved = await this.store.commitMedia(project.id, [video], (live, [asset]) => {
            const current = cardOf(live, card.id);
            if (compositionHash(current.timeline) !== hash || !isDeepStrictEqual(current.composition, card.composition)) throw conflict();
            return replaceCard({ ...live, assets: [...live.assets, asset] },
              { ...current, composition: { assetId: asset.id, sourceHash: hash } });
          }, active);
          publish(saved.project, card.id, saved.assets);
        } else {
          const shot = this.renderShot(card, op);
          let video: VideoBytes;
          let poster: RasterImage | undefined;
          if (shot.kind === 'code') {
            const rendered = await this.localRenderer().render(formatOf(card), shot, active, phase('render', card.id, shot.id));
            video = rendered.video;
            if (!shot.poster) poster = rendered.poster;
          } else {
            if (!paid || !this.settings) throw this.quotes.required();
            const refs: GeminiVideoReference[] = [];
            for (const id of shot.referenceAssetIds) {
              active.throwIfAborted();
              const source = await this.store.assetUrl(project.id, id);
              if (!this.prepareReference) throw new DesignFailure('INVALID_ASSET', '参考图转换服务不可用');
              refs.push(await this.prepareReference(source));
            }
            emit({ ...base, type: 'started', route: paid.estimate.route });
            phase('provider', card.id, shot.id);
            const credential = this.settings;
            let key: string;
            try { key = credential.resolveGoogleCredential().apiKey; } catch { throw this.quotes.required(); }
            video = await this.requestVideo(shot, formatOf(card), refs, key, active, async () => {
              const latest = await this.store.open(project.id);
              let current;
              try { current = credential.resolveGoogleCredential(); } catch { throw this.quotes.required(); }
              if (latest.rev !== project.rev || Date.now() >= paid.expiresAt ||
                  current.credentialVersion !== paid.credentialVersion || current.apiKey !== key) throw this.quotes.required();
            });
          }
          const hash = shotHash(card.timeline, shot);
          const saved = await this.store.commitMedia(project.id, poster ? [video, poster] : [video], (live, [clip, still]) => {
            const current = cardOf(live, card.id);
            const original = sameShot(current, card, shot);
            if (!isDeepStrictEqual(original.clip, shot.clip)) throw conflict();
            const next = replaceTimeline(current, current.timeline.shots.map((item) =>
              item.id === shot.id ? { ...item, clip: { assetId: clip.id, sourceHash: hash },
                ...(still && { poster: { assetId: still.id, sourceHash: hash } }) } : item));
            return replaceCard({ ...live, assets: [...live.assets, clip, ...(still ? [still] : [])] }, next);
          }, active);
          publish(saved.project, card.id, saved.assets, shot.id);
        }
      }
    } catch (error) {
      report(error, paid?.estimate.route);
    } finally {
      if (paid) this.inFlightPaidShots.delete(paid.lockKey);
      emit({ ...base, type: 'done' });
    }
  }

  private localRenderer(): VideoRenderer {
    if (!this.renderer) throw new DesignFailure('RUNTIME_MISSING', '视频渲染运行时不可用，请重新构建或重启应用后重试');
    return this.renderer;
  }
}
