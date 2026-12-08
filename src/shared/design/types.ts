/**
 * Design 功能（P1）前后端共享契约。改动本文件需经统筹确认。
 * - 规格（DesignSpec）：Agent 只产出它，渲染由 src/design-runtime 确定性完成
 * - 补丁：RFC 6902 子集（add / remove / replace），路径为 JSON Pointer
 * - 纯函数实现在同目录（spec.ts / patch.ts / mix.ts / adjust.ts），由后端负责
 */
import type { AgentId } from '../types';

export const DESIGN_SPEC_VERSION = 1 as const;
export const DESIGN_PROJECT_SCHEMA_VERSION = 3 as const;

// ───────────────────────── 设计规格 ─────────────────────────

export type Hex = string; // #rrggbb

export interface ColorTokens {
  bg: Hex;
  surface: Hex;
  surfaceAlt: Hex;
  border: Hex;
  text: Hex;
  textMuted: Hex;
  primary: Hex;
  primaryText: Hex;
  accent: Hex;
  positive: Hex; // 涨
  negative: Hex; // 跌
  warning: Hex;
}

export interface DesignTokens {
  mode: 'light' | 'dark';
  color: ColorTokens;
  font: {
    family: string; // CSS font-family，只允许系统字体或常见 Web 安全字体
    mono: string;
    baseSize: number; // px，12–18
    scale: number; // 标题字阶倍率，1.1–1.5
    weightRegular: number;
    weightBold: number;
  };
  space: { unit: number }; // 基础间距 px，2–8
  radius: { sm: number; md: number; lg: number }; // px
  density: 'compact' | 'regular' | 'comfortable';
  shadow: 'none' | 'subtle' | 'strong';
}

export interface ComponentStyles {
  nav: 'sidebar' | 'topbar' | 'rail';
  button: 'solid' | 'outline' | 'ghost' | 'pill';
  card: 'flat' | 'bordered' | 'elevated';
  table: 'striped' | 'lined' | 'minimal';
  chart: 'line' | 'area' | 'bar';
  input: 'outlined' | 'filled' | 'underline';
}

export type BlockType =
  | 'header'
  | 'kpi-row'
  | 'line-chart'
  | 'area-chart'
  | 'candle-chart'
  | 'bar-chart'
  | 'donut'
  | 'table'
  | 'watchlist'
  | 'order-form'
  | 'news-list'
  | 'tabs'
  | 'card-grid'
  | 'text'
  | 'stack' // 纵向容器，children
  | 'grid' // 12 栏容器，children 用 span
  | 'custom'; // 引用 DesignSpec.custom[].id

export interface Block {
  id: string; // 项目内唯一，生成后保持稳定
  type: BlockType;
  title?: string;
  span?: number; // 在父 grid 中占的栏数 1–12，默认 12
  dataKey?: string; // 指向 MockData 的键
  props?: Record<string, string | number | boolean | string[]>; // 各骨架组件的少量可选参数
  customId?: string; // type === 'custom' 时
  children?: Block[];
}

export interface Page {
  id: string;
  name: string;
  layout: 'sidebar' | 'topbar' | 'split';
  blocks: Block[];
}

/** 规格表达不了时才使用；只允许 HTML 模板 + CSS，渲染前净化并禁止脚本 */
export interface CustomComponent {
  id: string;
  html: string; // 可用 {{color.primary}} 等 token 占位
  css: string;
}

export interface DesignSpec {
  specVersion: typeof DESIGN_SPEC_VERSION;
  name: string; // 方向名，如「深色专业终端」
  rationale?: string; // 一两句设计思路
  tokens: DesignTokens;
  components: ComponentStyles;
  pages: Page[]; // 逐步提高保真度：前几轮通常只有 1 页
  custom?: CustomComponent[];
}

/** 项目级模拟数据：只生成一次，所有方案共用 */
export type MockData = Record<string, unknown>;

// ───────────────────────── 补丁 ─────────────────────────

export type PatchOp =
  | { op: 'add'; path: string; value: unknown }
  | { op: 'remove'; path: string }
  | { op: 'replace'; path: string; value: unknown };
export type Patch = PatchOp[];

// ───────────────────────── 通道与预估 ─────────────────────────

export type DesignChannel = 'subscription' | 'api';

export interface DesignRoute {
  agent: AgentId;
  channel: DesignChannel; // P1 只实现 subscription
  provider: 'anthropic' | 'openai' | 'google';
  model?: string; // 未指定时用该家默认
}

export interface DesignEstimate {
  route: DesignRoute;
  inputTokens: number;
  outputTokens: number;
  /** 订阅通道：可读提示，如「约占 5 小时窗口 1%」；无法估算时为 undefined */
  quotaHint?: string;
  /** API 通道：本条路线的预估美元费用 */
  costUsd?: number;
  /** 同一次 estimate 的所有 API 路线共用一份报价凭据 */
  confirmation?: { token: string; expiresAt: number };
}

export type ImageApiProvider = 'openai' | 'google';

export interface ImageApiConfig {
  provider: ImageApiProvider;
  model: string;
  hasApiKey: boolean;
}

export interface ImageApiConfigInput {
  provider: ImageApiProvider;
  model: string;
  /** 省略保留原密钥，null 删除密钥；读接口只返回 hasApiKey */
  apiKey?: string | null;
}

// ───────────────────────── 项目与画布 ─────────────────────────

export interface DesignBrief {
  summary: string;
  pages: { id: string; name: string; purpose: string }[];
  audience: string;
  keywords: string[]; // 气质关键词
  avoid: string[]; // 禁忌
  rawInput: string; // 用户原话
}

export interface Annotation {
  id: string;
  path: string; // JSON Pointer，指向规格中的区块，如 /pages/0/blocks/2
  text: string;
  createdAt: number;
  resolved?: boolean;
}

export type CardKind = 'candidate' | 'reference' | 'component' | 'group' | 'image' | 'video';

export interface CardBase {
  id: string;
  kind: CardKind;
  x: number;
  y: number;
  w?: number;
  h?: number;
  groupId?: string;
  createdAt: number;
}

export interface CandidateCard extends CardBase {
  kind: 'candidate';
  spec: DesignSpec;
  route?: DesignRoute; // 由谁生成；纯本地调整 / 混搭派生的卡片没有
  origin: 'diverge' | 'refine' | 'expand' | 'local' | 'mix';
  annotations: Annotation[];
  pinned?: boolean; // 用户选中 / 标星
  thumbnail?: string; // 资产引用，缩放过小时显示
}

export interface ReferenceCard extends CardBase {
  kind: 'reference';
  asset: AssetRef;
  note?: string;
}

export interface ComponentCard extends CardBase {
  kind: 'component';
  sourceCardId: string;
  path: string; // 从来源规格中截取的区块
}

export interface GroupCard extends CardBase {
  kind: 'group';
  label: string;
}

/** 图片规格与局部重绘区域以构图左上角为原点，单位为像素 */
export interface ImageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ImageBlendMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten';

export interface ImageLayerBase extends ImageRect {
  id: string;
  opacity: number; // 0–1
  blendMode: ImageBlendMode;
}

export type ImageLayer =
  | (ImageLayerBase & { kind: 'ai'; prompt: string; referenceAssetIds: string[]; resultAssetId?: string })
  | (ImageLayerBase & { kind: 'svg'; svg: string })
  | (ImageLayerBase & {
      kind: 'text'; text: string; fontFamily: string; fontSize: number; fontWeight?: number;
      color: Hex; align?: 'left' | 'center' | 'right';
    })
  | (ImageLayerBase & { kind: 'image'; assetId: string });

export interface ImageComposition {
  width: number;
  height: number;
  background?: Hex; // 省略时透明
  layers: ImageLayer[]; // 从底到顶
}

export interface ImageCard extends CardBase {
  kind: 'image';
  name: string;
  composition: ImageComposition;
  route?: DesignRoute;
  origin: 'diverge' | 'redo-layer' | 'inpaint' | 'local';
}

export interface VideoFormat {
  aspectRatio: '16:9' | '9:16'; // 1280×720 / 720×1280
  fps: 30;
}

export interface VideoArtifact {
  assetId: string;
  /** SHA-256，绑定输入规格和相关资产版本，由主进程写入。 */
  sourceHash: string;
}

interface VideoOverlayBase extends ImageRect {
  id: string;
  /** 镜头内的半开帧区间 [startFrame, endFrame)，画布左上为像素坐标原点。 */
  startFrame: number;
  endFrame: number;
}

export type VideoOverlay =
  | (VideoOverlayBase & {
      kind: 'subtitle' | 'text';
      text: string;
      fontSize: number;
      color: Hex;
      align?: 'left' | 'center' | 'right';
    })
  | (VideoOverlayBase & {
      kind: 'chart';
      chart: 'bar' | 'line';
      points: { label: string; value: number }[];
      color: Hex;
    });

export type VideoTransition = { kind: 'cut' } | { kind: 'crossfade'; durationFrames: number };

interface VideoShotBase {
  id: string;
  name: string;
  durationFrames: number;
  overlays: VideoOverlay[]; // 从底到顶
  /** 省略等同硬切。淡化与下一镜头重叠，不添加额外时长。 */
  transitionToNext?: VideoTransition;
  /** 静帧为图片；clip 为尚未叠加字幕、文字或图表的视频。 */
  poster?: VideoArtifact;
  clip?: VideoArtifact;
}

export type VideoShot =
  | (VideoShotBase & { kind: 'code'; html: string; css: string })
  | (VideoShotBase & { kind: 'ai'; prompt: string; referenceAssetIds: string[] });

export interface VideoTimeline extends VideoFormat {
  shots: VideoShot[]; // 数组顺序即时间轴顺序，startFrame 和总时长由时长与转场推导
}

export interface VideoCard extends CardBase {
  kind: 'video';
  name: string;
  timeline: VideoTimeline;
  route?: DesignRoute; // 分镜作者；镜头渲染通道由镜头类型决定
  origin: 'diverge' | 'local';
  /** 完整合成后的视频，供整片预览及导出。 */
  composition?: VideoArtifact;
}

export type DesignCard = CandidateCard | ReferenceCard | ComponentCard | GroupCard | ImageCard | VideoCard;

/** 派生关系：from 是父卡片 */
export interface DesignEdge {
  id: string;
  from: string;
  to: string;
  label?: string; // 如「配色 ← A」
}

export interface AssetRef {
  id: string;
  file: string; // 相对项目目录的文件名
  mime: string;
}

export interface DesignProject {
  schemaVersion: 1 | 2 | typeof DESIGN_PROJECT_SCHEMA_VERSION; // 主进程读取旧项目后统一返回当前版本
  id: string;
  name: string;
  rev: number; // 每次保存 +1，用于乐观锁
  createdAt: number;
  updatedAt: number;
  brief?: DesignBrief;
  mockData?: MockData;
  cards: DesignCard[];
  edges: DesignEdge[];
  assets: AssetRef[];
  settings: { crossReview: boolean }; // 交叉审美，默认 false，P1 不实现
}

export interface DesignProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
  cardCount: number;
}

// ───────────────────────── IPC（window.hub.design） ─────────────────────────

export interface DesignError {
  code: string; // 如 'CONFLICT' | 'NOT_FOUND' | 'INVALID_SPEC' | 'AGENT_FAILED' | 'CANCELLED'
  message: string; // 中文，可直接展示
  retryable: boolean;
}

export type DesignResult<T> = { ok: true; value: T } | { ok: false; error: DesignError };

export type UiDesignOp =
  | { kind: 'brief'; text: string } // 整理简报 + 生成模拟数据（一次调用）
  | { kind: 'diverge'; routes: DesignRoute[]; pageIds?: string[] } // 每个 route 出一个方向
  | {
      kind: 'refine';
      parentCardId: string;
      path: string; // 只把该片段 + 相关批注发给 Agent
      annotationIds: string[];
      variants: number; // 1–3
      routes: DesignRoute[]; // 通常 1 个（单家多变体）；多个时每家各出一个
    }
  | { kind: 'expand'; parentCardId: string; pageId: string; route: DesignRoute }; // 补全其他页面

export type ImageFusionMode = 'ai-background' | 'sketch-to-image' | 'ai-assets';

export type ImageDirection =
  | { route: DesignRoute; mode: 'svg-only' | Exclude<ImageFusionMode, 'sketch-to-image'> }
  | { route: DesignRoute; mode: 'sketch-to-image'; sketchSvg: string };

export type ImageDesignOp =
  | {
      kind: 'image-diverge'; prompt: string; size: Pick<ImageRect, 'width' | 'height'>;
      directions: ImageDirection[]; referenceAssetIds?: string[];
    }
  | { kind: 'image-redo-layer'; parentCardId: string; layerId: string; description: string; route: DesignRoute }
  | {
      kind: 'image-inpaint'; parentCardId: string; layerId: string;
      region: ImageRect; description: string; route: DesignRoute;
    };

export type GeminiVideoRoute = DesignRoute & {
  agent: 'antigravity';
  channel: 'api';
  provider: 'google';
  model?: 'gemini-omni-1.2-flash';
};

export type VideoDesignOp =
  | { kind: 'video-diverge'; prompt: string; format: VideoFormat; routes: (DesignRoute & { channel: 'subscription' })[] }
  | { kind: 'video-redo-shot'; cardId: string; shotId: string; description: string; route: DesignRoute & { channel: 'subscription' } }
  // code 省略 route；ai 必须提供 Google API route，后端以已保存镜头类型复核。
  | { kind: 'video-render-shot'; cardId: string; shotId: string; route?: GeminiVideoRoute }
  | { kind: 'video-compose'; cardId: string };

export type DesignOp = UiDesignOp | ImageDesignOp | VideoDesignOp;

export type VideoProgressPhase = 'storyboard' | 'poster' | 'render' | 'provider' | 'compose';

export type VideoProgress =
  | {
      taskId: string; projectId: string; type: 'video-progress'; phase: VideoProgressPhase;
      cardId?: string; shotId?: string;
      /** 合成时按原时间轴顺序跳过的未渲染镜头。 */
      skippedShotIds?: string[];
      /** 已知工作量时可报告帧或镜头进度；厂商等待期可省略。 */
      progress?: { completed: number; total: number; unit: 'frame' | 'shot' };
    }
  | {
      taskId: string; projectId: string; type: 'video-card'; card: VideoCard; shotId?: string;
      assets: AssetRef[]; rev: number;
    };

export type DesignProgress =
  | VideoProgress
  | { taskId: string; projectId: string; type: 'started'; route: DesignRoute }
  | { taskId: string; projectId: string; type: 'brief'; brief: DesignBrief; rev: number }
  | { taskId: string; projectId: string; type: 'card'; card: CandidateCard; edge?: DesignEdge; rev: number }
  | { taskId: string; projectId: string; type: 'image-card'; card: ImageCard; edge?: DesignEdge; assets: AssetRef[]; rev: number }
  | { taskId: string; projectId: string; type: 'error'; route?: DesignRoute; error: DesignError }
  | { taskId: string; projectId: string; type: 'done' };

export type UiExportFormat = 'html' | 'react';
export type ExportFormat = UiExportFormat | 'png' | 'svg' | 'mp4' | 'webm';

export interface DesignApi {
  list(): Promise<DesignResult<DesignProjectSummary[]>>;
  create(name: string): Promise<DesignResult<DesignProject>>;
  open(id: string): Promise<DesignResult<DesignProject>>;
  /** 对项目文档整体应用补丁（卡片移动、本地调整、批注等）；baseRev 不符时返回 CONFLICT */
  save(id: string, baseRev: number, patch: Patch): Promise<DesignResult<{ rev: number }>>;
  remove(id: string): Promise<DesignResult<true>>;
  estimate(id: string, op: DesignOp): Promise<DesignResult<DesignEstimate[]>>;
  /** 结果通过 onProgress 推送；后端已把卡片写入项目并 bump rev */
  generate(id: string, op: DesignOp, baseRev: number, confirmedToken?: string): Promise<DesignResult<{ taskId: string }>>;
  cancel(taskId: string): Promise<DesignResult<true>>;
  onProgress(cb: (p: DesignProgress) => void): () => void;
  /** filePath 来自拖入的本地文件（renderer 用 webUtils.getPathForFile 取得） */
  importAsset(id: string, filePath: string): Promise<DesignResult<AssetRef>>;
  /** 已注册到项目的资产，生成和导入共用同一库 */
  listAssets(id: string): Promise<DesignResult<AssetRef[]>>;
  /** 资产的可显示 URL（data: 或自定义协议） */
  assetUrl(id: string, assetId: string): Promise<DesignResult<string>>;
  listImageApiConfigs(): Promise<DesignResult<ImageApiConfig[]>>;
  setImageApiConfig(input: ImageApiConfigInput): Promise<DesignResult<ImageApiConfig>>;
  /** 主进程弹窗选目录后导出，MP4 导出使用已完成且未失效的整片产物。 */
  exportCard(id: string, cardId: string, format: ExportFormat): Promise<DesignResult<{ dir: string; files: string[] } | null>>;
}
