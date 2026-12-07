/**
 * Design 功能（P1）前后端共享契约。改动本文件需经统筹确认。
 * - 规格（DesignSpec）：Agent 只产出它，渲染由 src/design-runtime 确定性完成
 * - 补丁：RFC 6902 子集（add / remove / replace），路径为 JSON Pointer
 * - 纯函数实现在同目录（spec.ts / patch.ts / mix.ts / adjust.ts），由后端负责
 */
import type { AgentId } from '../types';

export const DESIGN_SPEC_VERSION = 1 as const;
export const DESIGN_PROJECT_SCHEMA_VERSION = 1 as const;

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
  /** API 通道：美元 */
  costUsd?: number;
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

export type CardKind = 'candidate' | 'reference' | 'component' | 'group';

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

export type DesignCard = CandidateCard | ReferenceCard | ComponentCard | GroupCard;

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
  schemaVersion: typeof DESIGN_PROJECT_SCHEMA_VERSION;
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

export type DesignOp =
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

export type DesignProgress =
  | { taskId: string; projectId: string; type: 'started'; route: DesignRoute }
  | { taskId: string; projectId: string; type: 'brief'; brief: DesignBrief; rev: number }
  | { taskId: string; projectId: string; type: 'card'; card: CandidateCard; edge?: DesignEdge; rev: number }
  | { taskId: string; projectId: string; type: 'error'; route?: DesignRoute; error: DesignError }
  | { taskId: string; projectId: string; type: 'done' };

export type ExportFormat = 'html' | 'react';

export interface DesignApi {
  list(): Promise<DesignResult<DesignProjectSummary[]>>;
  create(name: string): Promise<DesignResult<DesignProject>>;
  open(id: string): Promise<DesignResult<DesignProject>>;
  /** 对项目文档整体应用补丁（卡片移动、本地调整、批注等）；baseRev 不符时返回 CONFLICT */
  save(id: string, baseRev: number, patch: Patch): Promise<DesignResult<{ rev: number }>>;
  remove(id: string): Promise<DesignResult<true>>;
  estimate(id: string, op: DesignOp): Promise<DesignResult<DesignEstimate[]>>;
  /** 结果通过 onProgress 推送；后端已把卡片写入项目并 bump rev */
  generate(id: string, op: DesignOp, baseRev: number): Promise<DesignResult<{ taskId: string }>>;
  cancel(taskId: string): Promise<DesignResult<true>>;
  onProgress(cb: (p: DesignProgress) => void): () => void;
  /** filePath 来自拖入的本地文件（renderer 用 webUtils.getPathForFile 取得） */
  importAsset(id: string, filePath: string): Promise<DesignResult<AssetRef>>;
  /** 资产的可显示 URL（data: 或自定义协议） */
  assetUrl(id: string, assetId: string): Promise<DesignResult<string>>;
  /** 主进程弹窗选目录后导出 */
  exportCard(id: string, cardId: string, format: ExportFormat): Promise<DesignResult<{ dir: string; files: string[] } | null>>;
}
