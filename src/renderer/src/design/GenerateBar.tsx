/**
 * 生成操作坞：媒介（界面 / 图片）、Agent 与通道、发散 / 收敛 / 补页（界面）或发散 / 重做图层 / 局部重绘（图片）；
 * 生成前显示预计消耗，并用徽标标明走哪个通道。走 API 通道时必须经价格确认弹窗逐次确认（见 PriceConfirm）。
 */
import { useEffect, useMemo, useState } from 'react';
import { AGENT_LABELS, type AgentId } from '@shared/types';
import type {
  CandidateCard,
  DesignChannel,
  DesignEstimate,
  DesignOp,
  DesignOperation,
  SlideSpec,
  DesignProject,
  DesignRoute,
  ImageCard,
  ImageDirection,
  ImageFusionMode,
  VideoCard,
  VideoFormat,
} from '@shared/design/types';
import { Button, Icon, Pill, RoundButton, Segmented, usePersisted } from '../ui';
import { AgentAvatar } from '../components/AgentAvatar';
import { isReady, useLocalAvailability } from '../availabilityStore';
import { designApi } from './api';
import { useAssetUrls } from './assets';
import { routeLabel, useDesignCtx, type DesignTarget, type GenMedia, type ImageGenMode, type ImageTarget, type VideoGenMode, type VideoTarget } from './context';
import { cancelTask, useDesign } from './designStore';
import { compositionAssetIds, layerLabel } from './imageOps';
import { blockLabel } from './ops';
import { isPaid, totalUsd, usd, useGenerateWithPrice } from './PriceConfirm';
import { exportViaRuntime } from './runtimeExport';
import { PAID_VIDEO_NOTICE } from './videoOps';

export type GenMode = 'diverge' | 'refine' | 'expand';

/** 图片发散的方向模板 */
export type DirectionMode = ImageDirection['mode'];

export const DIRECTION_LABELS: Record<DirectionMode, { label: string; hint: string }> = {
  'svg-only': { label: '纯代码', hint: '整张图都用 SVG 代码绘制，不调用生图' },
  'ai-background': { label: 'AI 底图 + 代码叠加', hint: 'AI 生成底图，文字、Logo、图表由代码叠加' },
  'sketch-to-image': { label: '草图精绘', hint: '把选中图片卡片的合成结果作为草图参考，交给 AI 精绘' },
  'ai-assets': { label: 'AI 素材 + 代码排版', hint: 'AI 生成独立素材，再由代码组装排版' },
};

/** Claude 没有生图通道，只出纯代码方案 */
export const directionOptions = (a: AgentId): DirectionMode[] =>
  a === 'claude' ? ['svg-only'] : ['ai-background', 'sketch-to-image', 'ai-assets', 'svg-only'];

export const DEFAULT_DIRECTIONS: Record<AgentId, DirectionMode> = { claude: 'svg-only', codex: 'ai-background', antigravity: 'ai-background' };

export const IMAGE_SIZES = ['1024x1024', '1536x1024', '1024x1536', '1920x1080', '1080x1920'] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];
const isSize = (v: unknown): v is ImageSize => IMAGE_SIZES.includes(v as ImageSize);
/** 融合模式持久化为 ['codex:ai-background', …]（usePersisted 只支持字符串数组） */
const encodeDirections = (d: Record<AgentId, DirectionMode>): string[] => AGENTS.map((a) => `${a}:${d[a]}`);
function decodeDirections(list: string[]): Record<AgentId, DirectionMode> {
  const out = { ...DEFAULT_DIRECTIONS };
  for (const item of list) {
    const [a, m] = item.split(':') as [AgentId, DirectionMode];
    if (AGENTS.includes(a) && directionOptions(a).includes(m)) out[a] = m;
  }
  return out;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const PROVIDER: Record<AgentId, DesignRoute['provider']> = { claude: 'anthropic', codex: 'openai', antigravity: 'google' };
const isAgents = (v: unknown): v is AgentId[] => Array.isArray(v) && v.every((a) => AGENTS.includes(a));
const isChannel = (v: unknown): v is DesignChannel => v === 'subscription' || v === 'api';

const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

export function estimateText(e: DesignEstimate): string {
  const tokens = `约 ${kTokens(e.inputTokens)} 输入 / ${kTokens(e.outputTokens)} 输出`;
  if (e.route.channel === 'api') return e.costUsd != null ? `${tokens} · 约 $${e.costUsd.toFixed(3)}` : tokens;
  return e.quotaHint ? `${tokens} · ${e.quotaHint}` : tokens;
}

interface Props {
  project: DesignProject;
  /** 当前选中的方案卡片 */
  card?: CandidateCard;
  target: DesignTarget | null;
}

/** 根据界面选择组装生成操作；条件不满足时返回原因 */
export function buildOp(
  mode: GenMode,
  routes: DesignRoute[],
  project: DesignProject,
  card: CandidateCard | undefined,
  target: DesignTarget | null,
  variants: number,
  pageId: string | undefined,
): { op: DesignOp } | { reason: string } {
  if (!routes.length) return { reason: '至少选择一个 Agent' };
  if (mode === 'diverge') {
    if (!project.brief) return { reason: '先整理简报' };
    return { op: { kind: 'diverge', routes } };
  }
  if (!card) return { reason: '先选中一张方案卡片' };
  if (mode === 'refine') {
    const path = target?.cardId === card.id ? target.path : '/pages/0';
    const annotationIds = card.annotations.filter((a) => !a.resolved && (a.path === '' || a.path === path || a.path.startsWith(`${path}/`))).map((a) => a.id);
    return { op: { kind: 'refine', parentCardId: card.id, path, annotationIds, variants, routes } };
  }
  if (!pageId) return { reason: '所有简报页面都已生成' };
  return { op: { kind: 'expand', parentCardId: card.id, pageId, route: routes[0] } };
}

export interface ImageOpInput {
  mode: ImageGenMode;
  routes: DesignRoute[];
  directions: Record<AgentId, DirectionMode>;
  prompt: string;
  size: ImageSize;
  /** 当前选中的图片卡片（重做 / 重绘的目标，草图精绘的草图来源） */
  image?: ImageCard;
  imageTarget: ImageTarget | null;
  /** 选中图片卡片的合成 SVG（草图精绘用）；尚未取得时为 undefined */
  sketchSvg?: string;
  /** 参考图（选中的参考图卡片） */
  referenceAssetIds?: string[];
}

/** 图片模式：根据界面选择组装生成操作；条件不满足时返回原因 */
export function buildImageOp(i: ImageOpInput): { op: DesignOp } | { reason: string } {
  if (!i.routes.length) return { reason: '至少选择一个 Agent' };
  const text = i.prompt.trim();
  if (i.mode === 'diverge') {
    if (!text) return { reason: '先写下图片需求' };
    const directions: ImageDirection[] = [];
    for (const route of i.routes) {
      const mode = directionOptions(route.agent).includes(i.directions[route.agent]) ? i.directions[route.agent] : DEFAULT_DIRECTIONS[route.agent];
      if (mode === 'sketch-to-image') {
        if (!i.image) return { reason: '草图精绘需要先选中一张图片卡片作为草图' };
        if (!i.sketchSvg) return { reason: '正在准备草图…' };
        directions.push({ route, mode, sketchSvg: i.sketchSvg });
      } else directions.push({ route, mode: mode as Exclude<ImageFusionMode, 'sketch-to-image'> | 'svg-only' });
    }
    const [w, h] = i.size.split('x').map(Number);
    return {
      op: {
        kind: 'image-diverge',
        prompt: text,
        size: { width: w, height: h },
        directions,
        ...(i.referenceAssetIds?.length ? { referenceAssetIds: i.referenceAssetIds } : {}),
      },
    };
  }
  if (!i.image) return { reason: '先选中一张图片卡片' };
  const t = i.imageTarget?.cardId === i.image.id ? i.imageTarget : null;
  const layer = t?.layerId ? i.image.composition.layers.find((l) => l.id === t.layerId) : undefined;
  if (!layer) return { reason: '先在图层面板或预览里选中一个图层' };
  if (i.mode === 'inpaint' && !t?.region) return { reason: '在预览上框选要重绘的区域' };
  if (!text) return { reason: i.mode === 'redo' ? '描述要怎么重做这个图层' : '描述这块区域要怎么改' };
  const route = i.routes[0];
  if (i.mode === 'redo') return { op: { kind: 'image-redo-layer', parentCardId: i.image.id, layerId: layer.id, description: text, route } };
  return { op: { kind: 'image-inpaint', parentCardId: i.image.id, layerId: layer.id, region: t!.region!, description: text, route } };
}

export type VideoAspect = VideoFormat['aspectRatio'];
const isAspect = (v: unknown): v is VideoAspect => v === '16:9' || v === '9:16';

export interface VideoOpInput {
  mode: VideoGenMode;
  routes: DesignRoute[];
  prompt: string;
  aspect: VideoAspect;
  /** 当前选中的视频卡片（重做镜头的目标） */
  video?: VideoCard;
  videoTarget: VideoTarget | null;
}

/**
 * 视频模式：分镜发散（每条订阅路线一张分镜卡）或重做单个镜头。
 * 分镜与重做都只走订阅文本通道（不产生付费调用）；AI 镜头的付费渲染在时间轴里逐镜头确认。
 */
export function buildVideoOp(i: VideoOpInput): { op: DesignOp } | { reason: string } {
  const routes = i.routes.map((r) => ({ ...r, channel: 'subscription' as const }));
  if (!routes.length) return { reason: '至少选择一个 Agent' };
  const text = i.prompt.trim();
  if (i.mode === 'diverge') {
    if (!text) return { reason: '先写下视频需求' };
    return { op: { kind: 'video-diverge', prompt: text, format: { aspectRatio: i.aspect, fps: 30 }, routes } };
  }
  if (!i.video) return { reason: '先选中一张视频卡片' };
  const shotId = i.videoTarget?.cardId === i.video.id ? i.videoTarget.shotId : undefined;
  if (!shotId || !i.video.timeline.shots.some((s) => s.id === shotId)) return { reason: '先在分镜或时间轴里选中一个镜头' };
  if (!text) return { reason: '描述这个镜头要怎么重做' };
  return { op: { kind: 'video-redo-shot', cardId: i.video.id, shotId, description: text, route: routes[0] } };
}

/** 选中图片卡片的合成 SVG（草图精绘用），由沙箱运行时导出 */
function useSketchSvg(project: DesignProject, image: ImageCard | undefined, needed: boolean): string | undefined {
  const ids = useMemo(() => (image ? compositionAssetIds(image) : []), [image]);
  const assets = useAssetUrls(project.id, ids, project.rev);
  const [svg, setSvg] = useState<{ comp: ImageCard['composition']; svg: string } | null>(null);
  useEffect(() => {
    if (!needed || !image) return;
    let alive = true;
    exportViaRuntime(image.composition, assets, 'svg')
      .then((v) => alive && setSvg({ comp: image.composition, svg: v }))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [needed, image, assets]);
  return svg && image && svg.comp === image.composition ? svg.svg : undefined;
}

export function GenerateBar({ project, card, target }: Props): React.JSX.Element {
  const { map } = useLocalAvailability();
  const { tasks } = useDesign();
  const { gen, setGen, imageTarget, selectedId, videoTarget, slideTarget } = useDesignCtx();
  const media: GenMedia = gen.media;
  const videoMode: VideoGenMode = gen.videoMode ?? 'diverge';
  const [aspect, setAspect] = usePersisted<VideoAspect>('design.videoAspect', '16:9', isAspect);
  const [videoPrompt, setVideoPrompt] = useState('');
  const [slidesPrompt, setSlidesPrompt] = useState('');
  const [brandPrompt, setBrandPrompt] = useState('');
  const [slidesAspect, setSlidesAspect] = useState<SlideSpec['aspectRatio']>('16:9');
  const slidesMode = gen.slidesMode ?? 'diverge';
  const [mode, setMode] = useState<GenMode>('diverge');
  const [agents, setAgents] = usePersisted<AgentId[]>('design.agents', ['claude', 'codex', 'antigravity'], isAgents);
  const [channel, setChannel] = usePersisted<DesignChannel>('design.channel', 'subscription', isChannel);
  const [dirList, setDirList] = usePersisted<string[]>('design.imageDirections', encodeDirections(DEFAULT_DIRECTIONS));
  const directions = useMemo(() => decodeDirections(dirList), [dirList]);
  const setDirections = (d: Record<AgentId, DirectionMode>): void => setDirList(encodeDirections(d));
  const [size, setSize] = usePersisted<ImageSize>('design.imageSize', '1024x1024', isSize);
  const [prompt, setPrompt] = useState('');
  const [desc, setDesc] = useState('');
  const [variants, setVariants] = useState(3);
  const missingPages = useMemo(
    () => (project.brief?.pages ?? []).filter((p) => card && !card.spec.pages.some((x) => x.id === p.id)),
    [project.brief, card],
  );
  const [pageId, setPageId] = useState<string | undefined>(undefined);
  const expandPage = missingPages.find((p) => p.id === pageId)?.id ?? missingPages[0]?.id;

  const selectedCard = project.cards.find((c) => c.id === selectedId);
  const image = selectedCard?.kind === 'image' ? selectedCard : undefined;
  const video = selectedCard?.kind === 'video' ? selectedCard : undefined;
  const slides = selectedCard?.kind === 'slides' ? selectedCard : undefined;
  const slideIndex = slides?.spec.slides.findIndex((page) => slideTarget?.cardId === slides.id && page.id === slideTarget.slideId) ?? -1;
  const activeSlideIndex = Math.max(0, slideIndex);
  const slide = slides?.spec.slides[activeSlideIndex];
  const refIds = selectedCard?.kind === 'reference' ? [selectedCard.asset.id] : undefined;
  const single = media === 'ui' ? mode === 'expand' : media === 'image' ? gen.imageMode !== 'diverge' : media === 'video' && videoMode === 'redo';
  // 视频的分镜与重做只走订阅通道
  const routeChannel: DesignChannel = media === 'video' ? 'subscription' : channel;
  const selectedAgents = single ? agents.slice(0, 1) : agents;

  const routes: DesignRoute[] = useMemo(
    () => selectedAgents.map((agent) => ({ agent, channel: routeChannel, provider: PROVIDER[agent] })),
    // selectedAgents 由 agents / single 推出
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, routeChannel, single],
  );
  const needSketch = media === 'image' && gen.imageMode === 'diverge' && routes.some((r) => directions[r.agent] === 'sketch-to-image');
  const sketchSvg = useSketchSvg(project, image, needSketch);
  const buildP4 = (): { op: DesignOperation } | { reason: string } => {
    if (!routes.length) return { reason: '至少选择一个 Agent' };
    if (media === 'brand') {
      if (!brandPrompt.trim()) return { reason: '先写下品牌需求' };
      return { op: { kind: 'brand-diverge', prompt: brandPrompt.trim(), routes } };
    }
    if (slidesMode === 'diverge') {
      if (!slidesPrompt.trim()) return { reason: '先写下幻灯片需求' };
      return { op: { kind: 'slides-diverge', prompt: slidesPrompt.trim(), aspectRatio: slidesAspect, routes } };
    }
    if (!slides || !slide) return { reason: '先选中一张幻灯片卡片' };
    const path = `/slides/${activeSlideIndex}`;
    const annotationIds = slides.annotations.filter((note) =>
      !note.resolved && (!note.path || note.path === path || note.path.startsWith(`${path}/`))).map((note) => note.id);
    return { op: { kind: 'slides-refine', parentCardId: slides.id, slideId: slide.id, variants, annotationIds, routes } };
  };
  const built =
    media === 'ui'
      ? buildOp(mode, routes, project, card, target, variants, expandPage)
      : media === 'video'
        ? buildVideoOp({ mode: videoMode, routes, prompt: videoMode === 'diverge' ? videoPrompt : desc, aspect, video, videoTarget: videoTarget ?? null })
        : media === 'slides' || media === 'brand'
          ? buildP4()
          : buildImageOp({
          mode: gen.imageMode,
          routes,
          directions,
          prompt: gen.imageMode === 'diverge' ? prompt : desc,
          size,
          image,
          imageTarget,
          sketchSvg,
          referenceAssetIds: refIds,
        });
  const opKey = 'op' in built ? JSON.stringify(built.op) : '';

  const [estimates, setEstimates] = useState<{ key: string; list?: DesignEstimate[]; error?: string } | null>(null);
  useEffect(() => {
    if (!opKey) return setEstimates(null);
    let alive = true;
    const t = setTimeout(() => {
      void designApi()
        .estimate(project.id, JSON.parse(opKey) as DesignOperation)
        .then((r) => alive && setEstimates(r.ok ? { key: opKey, list: r.value } : { key: opKey, error: r.error.message }))
        .catch(() => undefined);
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [opKey, project.id, project.rev]);
  const est = estimates?.key === opKey ? estimates : null;
  const flow = useGenerateWithPrice();

  const running = Object.values(tasks).filter((t) => t.status === 'running' && (!t.projectId || t.projectId === project.id) && t.kind !== 'cross-review');
  const toggle = (a: AgentId): void => {
    if (single) return setAgents([a, ...agents.filter((x) => x !== a)]);
    setAgents(agents.includes(a) ? agents.filter((x) => x !== a) : AGENTS.filter((x) => x === a || agents.includes(x)));
  };
  const paid = est?.list ? isPaid(est.list) : routeChannel === 'api';

  return (
    <div className="dz-gen composer-card">
      <div className="dz-gen-row">
        <Segmented<GenMedia>
          size="sm"
          value={media}
          onChange={(m) => setGen({ media: m })}
          options={[
            { value: 'ui', label: '界面', title: '页面与组件设计' },
            { value: 'image', label: '图片', title: '分层构图：AI 图层、代码图形、文字、素材' },
            { value: 'video', label: '视频', title: '分镜 / 时间轴：代码镜头本地渲染，AI 镜头走 Gemini API 按量付费' },
            { value: 'slides', label: '幻灯片' },
            { value: 'brand', label: '品牌' },
          ]}
        />
        {media === 'video' ? (
          <Segmented<VideoGenMode>
            size="sm"
            value={videoMode}
            onChange={(m) => setGen({ videoMode: m })}
            options={[
              { value: 'diverge', label: '分镜发散', title: '所选 Agent 各出一张分镜卡（只用订阅额度，不产生付费调用）' },
              { value: 'redo', label: '重做镜头', title: '只重写当前选中镜头的分镜规格（走订阅通道，不产生付费调用）' },
            ]}
          />
        ) : media === 'ui' ? (
          <Segmented<GenMode>
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'diverge', label: '发散', title: '所选 Agent 各出一个方向' },
              { value: 'refine', label: '收敛', title: '只改选中的区块，出 1–3 个变体' },
              { value: 'expand', label: '补页', title: '按简报补全其他页面' },
            ]}
          />
        ) : media === 'image' ? (
          <Segmented<ImageGenMode>
            size="sm"
            value={gen.imageMode}
            onChange={(m) => setGen({ imageMode: m })}
            options={[
              { value: 'diverge', label: '发散', title: '所选 Agent 按各自的融合模式各出一张' },
              { value: 'redo', label: '重做图层', title: '只重新生成选中的图层' },
              { value: 'inpaint', label: '局部重绘', title: '只重绘选中图层里框选的区域' },
            ]}
          />
        ) : media === 'slides' ? (
          <Segmented<'diverge' | 'refine'> size="sm" value={slidesMode} onChange={(value) => setGen({ slidesMode: value })}
            options={[{ value: 'diverge', label: '发散' }, { value: 'refine', label: '单页收敛' }]} />
        ) : null}
        <div className="dz-gen-agents" role="group" aria-label="选择 Agent">
          {AGENTS.map((a) => {
            const on = selectedAgents.includes(a);
            const ready = isReady(map?.[a]);
            return (
              <button
                key={a}
                type="button"
                className={`dz-agent ${on ? 'is-on' : ''} ${ready ? '' : 'is-unavailable'}`}
                aria-pressed={on}
                title={ready ? AGENT_LABELS[a] : `${AGENT_LABELS[a]} 当前不可用`}
                onClick={() => toggle(a)}
              >
                <AgentAvatar agent={a} size="sm" />
                {AGENT_LABELS[a]}
              </button>
            );
          })}
        </div>
        {media === 'video' ? (
          <Pill tone="neutral">订阅</Pill>
        ) : (
          <Segmented<DesignChannel>
            size="sm"
            value={channel}
            onChange={setChannel}
            options={[
              { value: 'subscription', label: '订阅', title: '使用各家订阅通道的额度' },
              { value: 'api', label: 'API', title: '按量付费 API 通道：每次生成前都会弹窗确认费用' },
            ]}
          />
        )}
        {media === 'video' && videoMode === 'diverge' && (
          <select className="dz-image-size" aria-label="画面比例" value={aspect} onChange={(e) => setAspect(e.target.value as VideoAspect)}>
            <option value="16:9">横屏 16:9</option>
            <option value="9:16">竖屏 9:16</option>
          </select>
        )}
        {media === 'image' && gen.imageMode === 'diverge' && (
          <select className="dz-image-size" aria-label="图片尺寸" value={size} onChange={(e) => setSize(e.target.value as ImageSize)}>
            {IMAGE_SIZES.map((v) => (
              <option key={v} value={v}>
                {v.replace('x', '×')}
              </option>
            ))}
          </select>
        )}
        {media === 'slides' && slidesMode === 'diverge' && (
          <select className="dz-image-size" aria-label="幻灯片画面比例" value={slidesAspect} onChange={(e) => setSlidesAspect(e.target.value as SlideSpec['aspectRatio'])}>
            <option value="16:9">16:9</option><option value="4:3">4:3</option>
          </select>
        )}
        {((media === 'ui' && mode === 'refine') || (media === 'slides' && slidesMode === 'refine')) && (
          <label className="dz-variants">
            变体
            <select value={variants} aria-label="变体数" onChange={(e) => setVariants(Number(e.target.value))}>
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        )}
        {media === 'ui' && mode === 'expand' && missingPages.length > 0 && (
          <select className="dz-expand-page" aria-label="目标页面" value={expandPage} onChange={(e) => setPageId(e.target.value)}>
            {missingPages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {media === 'image' && gen.imageMode === 'diverge' && routes.length > 0 && (
        <div className="dz-gen-row dz-fusion" role="group" aria-label="融合模式">
          {routes.map((r) => (
            <label key={r.agent} className="dz-fusion-item" title={DIRECTION_LABELS[directions[r.agent]]?.hint}>
              <AgentAvatar agent={r.agent} size="sm" />
              <select
                aria-label={`${AGENT_LABELS[r.agent]} 融合模式`}
                value={directionOptions(r.agent).includes(directions[r.agent]) ? directions[r.agent] : DEFAULT_DIRECTIONS[r.agent]}
                disabled={directionOptions(r.agent).length < 2}
                onChange={(e) => setDirections({ ...directions, [r.agent]: e.target.value as DirectionMode })}
              >
                {directionOptions(r.agent).map((m) => (
                  <option key={m} value={m} title={DIRECTION_LABELS[m].hint}>
                    {DIRECTION_LABELS[m].label}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      )}
      {media === 'video' && (
        <>
          <div className="dz-video-paid small" role="note">
            <Icon name="alert" size={13} />
            <span>
              <b>{PAID_VIDEO_NOTICE}</b>（Gemini API）。分镜发散与重做镜头只用订阅额度；AI 镜头需在右侧时间轴中逐个报价并确认后才会发起付费渲染。
            </span>
          </div>
          <textarea
            className="dz-gen-prompt"
            rows={1}
            aria-label={videoMode === 'diverge' ? '视频需求' : '镜头修改说明'}
            placeholder={videoMode === 'diverge' ? '描述想要的视频，例如：15 秒新品发布短片，开场标题动画 + 三个核心卖点 + 结尾 Logo' : '描述这个镜头要怎么调整，例如：节奏更快、换成深色背景'}
            value={videoMode === 'diverge' ? videoPrompt : desc}
            onChange={(e) => (videoMode === 'diverge' ? setVideoPrompt(e.target.value) : setDesc(e.target.value))}
          />
        </>
      )}
      {media === 'image' && (
        <textarea
          className="dz-gen-prompt"
          rows={1}
          aria-label={gen.imageMode === 'diverge' ? '图片需求' : '修改说明'}
          placeholder={
            gen.imageMode === 'diverge'
              ? '描述想要的图片，例如：深色科技风的发布会海报，标题「星河 2027」'
              : gen.imageMode === 'redo'
                ? '描述这个图层要怎么重做'
                : '描述框选区域要怎么改'
          }
          value={gen.imageMode === 'diverge' ? prompt : desc}
          onChange={(e) => (gen.imageMode === 'diverge' ? setPrompt(e.target.value) : setDesc(e.target.value))}
        />
      )}
      {media === 'slides' && slidesMode === 'diverge' && (
        <textarea className="dz-gen-prompt" rows={1} aria-label="幻灯片需求" placeholder="描述演示主题、受众和页面内容"
          value={slidesPrompt} onChange={(e) => setSlidesPrompt(e.target.value)} />
      )}
      {media === 'brand' && (
        <textarea className="dz-gen-prompt" rows={1} aria-label="品牌需求" placeholder="描述品牌定位、目标用户和希望呈现的风格"
          value={brandPrompt} onChange={(e) => setBrandPrompt(e.target.value)} />
      )}
      <div className="dz-gen-row dz-gen-foot">
        <div className="dz-gen-info">
          {'reason' in built ? (
            <span className="muted small">{built.reason}</span>
          ) : (
            <>
              {(built.op.kind === 'image-redo-layer' || built.op.kind === 'image-inpaint') && image && (
                <span className="dz-gen-target small">
                  {built.op.kind === 'image-redo-layer' ? '重做' : '重绘'}：
                  {layerLabel(image.composition.layers.find((l) => l.id === (built.op as { layerId: string }).layerId)!)}
                  {built.op.kind === 'image-inpaint' && ` · ${built.op.region.width}×${built.op.region.height}`}
                </span>
              )}
              {built.op.kind === 'video-redo-shot' && video && (
                <span className="dz-gen-target small">
                  重做：{video.timeline.shots.find((s) => s.id === (built.op as { shotId: string }).shotId)?.name}
                </span>
              )}
              {built.op.kind === 'slides-refine' && slide && (
                <span className="dz-gen-target small">修改第 {activeSlideIndex + 1} 页 · {slide.title} · {built.op.annotationIds.length} 条批注</span>
              )}
              {built.op.kind === 'refine' && card && (
                <span className="dz-gen-target small" title={built.op.path}>
                  修改：{blockLabel(card.spec, built.op.path)}
                  {built.op.annotationIds.length > 0 && ` · ${built.op.annotationIds.length} 条批注`}
                </span>
              )}
              {(est?.list ?? routes.map((route) => ({ route }) as DesignEstimate)).map((e, i) => (
                <span key={`${e.route.agent}-${i}`} className="dz-gen-route">
                  <Pill tone={e.route.channel === 'api' ? 'warn' : 'neutral'}>{routeLabel(e.route)}</Pill>
                  {e.inputTokens != null && <span className="muted small">{estimateText(e)}</span>}
                </span>
              ))}
              {est?.list && isPaid(est.list) && (
                <span className="dz-gen-paid small" title="按量付费，发起前会弹窗确认服务商与费用">
                  按量付费 · 约 {usd(totalUsd(est.list))}
                </span>
              )}
              {est?.error && <span className="dz-gen-error small">{est.error}</span>}
            </>
          )}
        </div>
        {running.length > 0 && (
          <span className="dz-gen-running small">
            生成中…{running.reduce((n, t) => n + t.cards, 0) > 0 && `已出 ${running.reduce((n, t) => n + t.cards, 0)} 张`}
            <Button size="sm" variant="ghost" onClick={() => running.forEach((t) => void cancelTask(t.taskId))}>
              停止
            </Button>
          </span>
        )}
        <RoundButton
          icon="arrowUp"
          label={'op' in built ? (paid ? '报价并确认' : '开始生成') : built.reason}
          disabled={!('op' in built) || flow.busy}
          onClick={() => 'op' in built && void flow.start(built.op)}
        />
      </div>
      {flow.dialog}
    </div>
  );
}
