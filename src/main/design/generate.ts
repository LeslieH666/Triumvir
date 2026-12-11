import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { estimateTokens } from '@shared/context';
import { applyPatch, readPointer, rebasePatch } from '@shared/design/patch';
import { validateSpec } from '@shared/design/spec';
import type {
  CandidateCard, DesignBrief, DesignEdge, DesignEstimate, DesignOperation, UiDesignOp, DesignProgress, DesignProject,
  DesignRoute, DesignSpec, MockData,
} from '@shared/design/types';
import type { AgentId, AvailabilityMap } from '@shared/types';
import { antigravityTextModel } from '../agents/antigravity';
import type { AgentAdapter } from '../agents/types';
import { DesignFailure, designAgentFailure, designError } from './errors';
import { isP4Operation, persistP4, prepareP4 } from './p4-generate';
import { jsonResponse, systemPrompt } from './prompts';
import { briefResponseSchema, opSchema, patchSchema } from './schema';
import { ImageGenerator, isImageOperation } from './image-generate';
import { assertRev, DesignStore } from './store';
import { isVideoOperation, VideoGenerator, type TextJob } from './video-generate';

const MODEL: Record<AgentId, { strong: string; light: string; provider: DesignRoute['provider'] }> = {
  claude: { strong: 'opus', light: 'haiku', provider: 'anthropic' },
  codex: { strong: 'gpt-6.2-astra', light: 'gpt-6-luna', provider: 'openai' },
  antigravity: { strong: 'pro', light: 'flash', provider: 'google' },
};
const OUTPUT_TOKENS = { brief: 1600, diverge: 3000, refine: 600, expand: 2000 };
const CARD_WIDTH = 520;
const CARD_HEIGHT = 361;
const CARD_GAP = 60;
const TIMEOUT_MS = 180_000;
const API_UNAVAILABLE = '暂不支持 API 通道，请选择订阅通道';
const DEFAULT_BRIEF_ROUTE: DesignRoute = { agent: 'claude', provider: 'anthropic', channel: 'subscription', model: 'sonnet' };

type Send = (progress: DesignProgress) => void;
type Product = { brief: DesignBrief; mockData: MockData } | { specs: DesignSpec[] };
type Job = TextJob<Product>;

function parseSpec(value: unknown): DesignSpec {
  const result = validateSpec(value);
  if (!result.ok) throw new DesignFailure(result.error.code, result.error.message);
  return result.value;
}

export function assertRoute(route: DesignRoute): void {
  if (route.channel === 'api') throw new DesignFailure('NOT_IMPLEMENTED', API_UNAVAILABLE);
  if (MODEL[route.agent].provider !== route.provider) {
    throw new DesignFailure('INVALID_ROUTE', '所选 Agent 与服务商不匹配');
  }
}

function modelRoute(route: DesignRoute, kind: UiDesignOp['kind']): DesignRoute {
  if (route.channel === 'api' || route.model) return route;
  return { ...route, model: kind === 'diverge' ? MODEL[route.agent].strong : MODEL[route.agent].light };
}

export function availableBriefRoute(availability: AvailabilityMap): DesignRoute {
  const preferred: AgentId[] = ['claude', 'codex', 'antigravity'];
  const agent = preferred.find((id) => availability[id]?.state === 'ready');
  if (!agent) throw new DesignFailure('AGENT_UNAVAILABLE', '暂无可用的订阅通道，请先登录至少一个 Agent，或等待额度恢复', true);
  return agent === 'claude' ? DEFAULT_BRIEF_ROUTE : { agent, provider: MODEL[agent].provider, channel: 'subscription' };
}

function candidate(project: DesignProject, id: string): CandidateCard {
  const card = project.cards.find((c) => c.id === id && c.kind === 'candidate');
  if (!card || card.kind !== 'candidate') throw new DesignFailure('NOT_FOUND', '找不到该方案卡片');
  return card;
}

function assertInputsCurrent(current: DesignProject, initial: DesignProject, parent?: CandidateCard): void {
  const conflict = !isDeepStrictEqual(current.brief, initial.brief) ||
    !isDeepStrictEqual(current.mockData, initial.mockData) ||
    (parent && !current.cards.some((card) =>
      card.id === parent.id && card.kind === 'candidate' && isDeepStrictEqual(card.spec, parent.spec)));
  if (conflict) throw new DesignFailure('CONFLICT', '生成期间简报或基准方案已变更，请重新打开项目后再试', true);
}

function overlappingPaths(a: string, b: string): boolean {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function routeForPrompt(job: TextJob<unknown>, prompt = job.prompt): DesignRoute {
  if (job.route.agent !== 'antigravity') return job.route;
  const model = antigravityTextModel(job.route.model, job.prefix + '\n\n' + prompt);
  return { ...job.route, model };
}

function estimateText(job: TextJob<unknown>): DesignEstimate {
  assertRoute(job.route);
  const route = routeForPrompt(job);
  const modelHint = route.model !== job.route.model ? '；提示词过长，将使用 Antigravity 的默认模型' : '';
  const agentHint = job.route.agent === 'antigravity'
    ? '；Antigravity 无法关闭工具，若触发工具调用将自动停止'
    : job.route.agent === 'codex' ? '；已禁用命令工具并启用只读沙箱，CLI 仍可能暴露文件补丁入口' : '';
  return {
    route, inputTokens: estimateTokens(job.prefix + '\n\n' + job.prompt),
    outputTokens: job.outputTokens, quotaHint: `走订阅通道，厂商未提供 token 与额度的精确换算${agentHint}${modelHint}`,
  };
}

export class DesignGenerator {
  private disposed = false;
  private readonly tasks = new Map<string, AbortController>();

  constructor(private readonly store: DesignStore, private readonly userData: string,
    private readonly adapters: Record<AgentId, AgentAdapter>,
    private readonly briefRoute: DesignRoute | (() => Promise<DesignRoute>) = DEFAULT_BRIEF_ROUTE,
    private readonly repairOutput = true,
    private readonly images = new ImageGenerator(store, userData, adapters),
    private readonly videos = new VideoGenerator(store),
  ) {}

  async estimate(id: string, operation: DesignOperation): Promise<DesignEstimate[]> {
    return this.estimateProject(await this.store.open(id), operation);
  }

  async estimateProject(project: DesignProject, operation: DesignOperation, issueConfirmation = true): Promise<DesignEstimate[]> {
    if (isP4Operation(operation)) return prepareP4(project, operation, this.p4Model).map(estimateText);
    if (isImageOperation(operation)) return this.images.estimate(project, operation, issueConfirmation);
    if (isVideoOperation(operation)) return this.videos.estimate(project, operation,
      (job) => estimateText(this.videoTextModel(job, operation.kind === 'video-diverge')), issueConfirmation);
    const op = this.parseOp(operation as UiDesignOp);
    const { jobs } = await this.prepare(project, op);
    return jobs.map(estimateText);
  }

  async generate(id: string, operation: DesignOperation, baseRev: number, send: Send, confirmedToken?: string): Promise<{ taskId: string }> {
    const project = await this.store.open(id);
    this.assertRunning();
    if (isImageOperation(operation)) {
      const work = this.images.authorize(project, operation, baseRev, confirmedToken);
      assertRev(project, baseRev);
      const taskId = randomUUID();
      const controller = new AbortController();
      this.tasks.set(taskId, controller);
      setImmediate(() => void this.images.run(taskId, project, work, controller.signal, send)
        .finally(() => this.tasks.delete(taskId)));
      return { taskId };
    }
    if (isVideoOperation(operation)) {
      const work = this.videos.authorize(project, operation, baseRev, confirmedToken);
      assertRev(project, baseRev);
      const taskId = randomUUID();
      const controller = new AbortController();
      const strong = operation.kind === 'video-diverge';
      this.tasks.set(taskId, controller);
      setImmediate(() => void this.videos.run(taskId, project, work, controller.signal, send,
        (job, signal, started) => this.ask(this.videoTextModel(job, strong), signal, started),
        (job) => estimateText(this.videoTextModel(job, strong)),
      ).finally(() => this.tasks.delete(taskId)));
      return { taskId };
    }
    assertRev(project, baseRev);
    if (isP4Operation(operation)) {
      const jobs = prepareP4(project, operation, this.p4Model);
      if (jobs.every((job) => job.route.channel === 'api')) throw new DesignFailure('NOT_IMPLEMENTED', API_UNAVAILABLE);
      const taskId = randomUUID();
      const controller = new AbortController();
      this.tasks.set(taskId, controller);
      setImmediate(() => void this.runTextJobs(taskId, project, jobs, controller.signal, send,
        (product, route, signal, emit) => persistP4(this.store, project, product, route, signal, emit, taskId)));
      return { taskId };
    }
    const op = this.parseOp(operation as UiDesignOp);
    const { jobs, parent } = await this.prepare(project, op);
    this.assertRunning();
    if (jobs.every((job) => job.route.channel === 'api')) throw new DesignFailure('NOT_IMPLEMENTED', API_UNAVAILABLE);
    const taskId = randomUUID();
    const controller = new AbortController();
    this.tasks.set(taskId, controller);
    // IPC 先回传 taskId，renderer 再按 taskId 接收进度。
    setImmediate(() => void this.run(taskId, project, op, jobs, parent, controller.signal, send));
    return { taskId };
  }

  cancel(taskId: string): true {
    const task = this.tasks.get(taskId);
    if (!task) throw new DesignFailure('NOT_FOUND', '找不到正在进行的生成任务');
    task.abort();
    return true;
  }

  dispose(): void {
    this.disposed = true;
    for (const task of this.tasks.values()) task.abort();
  }

  private assertRunning(): void {
    if (this.disposed) throw new DesignFailure('CANCELLED', '应用正在退出');
  }

  private parseOp(operation: UiDesignOp): UiDesignOp {
    const parsed = opSchema.safeParse(operation);
    if (!parsed.success) throw new DesignFailure('INVALID_INPUT', '生成参数无效，请检查输入内容、通道和变体数');
    return parsed.data.kind === 'brief' && operation.kind === 'brief'
      ? { ...parsed.data, text: operation.text } : parsed.data;
  }

  private async prepare(project: DesignProject, op: UiDesignOp): Promise<{ jobs: Job[]; parent?: CandidateCard }> {
    const prefix = systemPrompt(op.kind);
    const job = (route: DesignRoute, input: unknown, parse: Job['parse'], variants = 1): Job =>
      ({ route: modelRoute(route, op.kind), prefix, prompt: JSON.stringify(input), parse, outputTokens: OUTPUT_TOKENS[op.kind] * variants });
    if (op.kind === 'brief') {
      if (project.brief || project.mockData) throw new DesignFailure('ALREADY_EXISTS', '本项目已生成简报和共享模拟数据');
      const route = typeof this.briefRoute === 'function' ? await this.briefRoute() : this.briefRoute;
      return { jobs: [job(route, { text: op.text }, (value) => {
        const { brief, mockData } = briefResponseSchema.parse(value);
        return { brief: { ...brief, rawInput: op.text }, mockData };
      })] };
    }
    const routes = op.kind === 'expand' ? [op.route] : op.routes;
    if (routes.every((route) => route.channel === 'api')) throw new DesignFailure('NOT_IMPLEMENTED', API_UNAVAILABLE);
    if (!project.brief || !project.mockData) throw new DesignFailure('INVALID_INPUT', '请先生成项目简报和模拟数据');
    if (op.kind === 'diverge') {
      const ids = op.pageIds ?? [project.brief.pages[0].id];
      const pages = ids.map((id) => project.brief!.pages.find((item) => item.id === id));
      if (pages.some((page) => !page) || new Set(ids).size !== ids.length) {
        throw new DesignFailure('INVALID_INPUT', '发散所选的页面无效');
      }
      return { jobs: routes.map((route, index) => job(route, {
        brief: { ...project.brief, pages }, mockData: project.mockData,
        direction: ['优先信息密度和效率', '优先层次清晰和易上手', '探索有辨识度的视觉语言'][index % 3],
      }, (value) => {
        const spec = parseSpec(value);
        if (spec.pages.length !== ids.length || spec.pages.some((page) => !ids.includes(page.id))) {
          throw new DesignFailure('INVALID_SPEC', '生成的页面 ID 与简报所选页面不一致');
        }
        return { specs: [spec] };
      })) };
    }
    const parent = candidate(project, op.parentCardId);
    if (op.kind === 'refine') {
      const fragment = readPointer(parent.spec, op.path);
      const annotations = parent.annotations.filter((entry) =>
        op.annotationIds.includes(entry.id) && overlappingPaths(entry.path, op.path))
        .map(({ path, text }) => ({ path: path.startsWith(op.path) ? path.slice(op.path.length) : '', text }));
      const variants = routes.length === 1 ? op.variants : 1;
      return { parent, jobs: routes.map((route) => job(route, {
        fragment, annotations, variants, tokens: parent.spec.tokens,
      }, (value) => {
        const patchFormat = patchSchema.min(1);
        const variantsFormat = z.array(patchFormat).length(variants);
        const single = variants === 1 ? patchFormat.safeParse(value) : undefined;
        const patches = single?.success ? [single.data] : variantsFormat.parse(value);
        return { specs: patches.map((patch) => {
          // 先在原始片段应用一次，确保根 remove 等操作不能越过片段边界。
          applyPatch(fragment, patch);
          // 片段根的 add 会替换片段。转换后仍须保留该语义，避免在父数组插入兄弟区块。
          const relative = patch.map((op) => op.path === '' && op.op === 'add' ? { ...op, op: 'replace' as const } : op);
          return parseSpec(applyPatch(parent.spec, rebasePatch(op.path, relative)));
        }) };
      }, variants)) };
    }
    const page = project.brief.pages.find((item) => item.id === op.pageId);
    if (!page) throw new DesignFailure('NOT_FOUND', '简报中找不到要补页的目标页面');
    if (parent.spec.pages.some((item) => item.id === op.pageId)) {
      throw new DesignFailure('ALREADY_EXISTS', '该方案已包含此页面');
    }
    return { parent, jobs: [job(op.route, {
      page, summary: project.brief.summary, mockData: project.mockData, existing: parent.spec,
    }, (value) => {
      const { page: newPage, custom } = z.strictObject({
        page: z.object({ id: z.literal(op.pageId) }).loose(), custom: z.array(z.unknown()).optional(),
      }).parse(value);
      return { specs: [parseSpec({ ...parent.spec, pages: [...parent.spec.pages, newPage],
        ...(custom && { custom: [...(parent.spec.custom ?? []), ...custom] }),
      })] };
    })] };
  }

  private readonly p4Model = (route: DesignRoute, strong: boolean): DesignRoute =>
    modelRoute(route, strong ? 'diverge' : 'refine');

  private videoTextModel<T>(job: TextJob<T>, strong: boolean): TextJob<T> {
    return { ...job, route: modelRoute(job.route, strong ? 'diverge' : 'refine') };
  }

  private async ask<T>(job: TextJob<T>, signal: AbortSignal, onRoute: (route: DesignRoute) => void): Promise<T> {
    const root = join(this.userData, 'design-sessions');
    await mkdir(root, { recursive: true });
    const cwd = await mkdtemp(join(root, 'session-'));
    try {
      let correction = '';
      for (let attempt = 0; attempt < (this.repairOutput ? 2 : 1); attempt++) {
        const prompt = job.prompt + correction;
        const route = routeForPrompt(job, prompt);
        let output: string | undefined;
        signal.throwIfAborted();
        onRoute(route);
        for await (const event of this.adapters[route.agent].run({ cwd, prompt, model: route.model }, {
          signal, mcpUrl: '', skipPreamble: true, textOnly: true, systemPromptAppend: job.prefix,
          requestPermission: async () => false,
        })) {
          if (event.kind === 'tool') throw new DesignFailure('TOOL_ATTEMPT', 'Agent 尝试调用工具，已中止本次生成', true);
          if (event.kind === 'done') output = event.output;
        }
        signal.throwIfAborted();
        if (output === undefined) throw new DesignFailure('AGENT_FAILED', 'Agent 未返回完整结果，请重试', true);
        try {
          return job.parse(jsonResponse(output));
        } catch (error) {
          const issues = error instanceof z.ZodError
            ? error.issues.slice(0, 6).map((issue) => issue.path.join('.') || '根节点').join('、')
            : error instanceof DesignFailure ? error.message : '返回格式或修改路径无效';
          if (attempt || !this.repairOutput) {
            const state = attempt ? '自动修复后格式仍无效' : '返回的格式无效';
            throw new DesignFailure('INVALID_OUTPUT', `Agent ${state}（${issues}）`, true);
          }
          correction = `\n\n上一份输出未通过解析或校验（${issues}）。请修正并重新输出完整 JSON。上一份输出：\n${output.slice(0, 12000)}`;
        }
      }
      throw new DesignFailure('INVALID_OUTPUT', 'Agent 未返回有效的设计结果', true);
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async runTextJobs<T>(taskId: string, project: DesignProject, jobs: TextJob<T>[],
    signal: AbortSignal, send: Send, persist: (product: T, route: DesignRoute, signal: AbortSignal, emit: Send) => Promise<void>): Promise<void> {
    const emit: Send = (event) => { try { send(event); } catch { /* 窗口可能已关闭 */ } };
    const base = { taskId, projectId: project.id };
    try {
      await Promise.all(jobs.map(async (job) => {
        const timeout = AbortSignal.timeout(TIMEOUT_MS);
        const routeSignal = AbortSignal.any([signal, timeout]);
        let route: DesignRoute | undefined;
        try {
          routeSignal.throwIfAborted();
          assertRoute(job.route);
          let product: T;
          try {
            product = await this.ask(job, routeSignal, (next) => {
              if (!route || next.model !== route.model) emit({ ...base, type: 'started', route: next });
              route = next;
            });
          } catch (error) {
            if (error instanceof DesignFailure) throw error;
            // provider 的原始错误可能包含本机路径和设置，不直接传给 renderer。
            throw designAgentFailure(error, `${{ claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }[job.route.agent]} 订阅通道调用失败，请检查登录状态、所选模型和订阅额度`);
          }
          await persist(product, route ?? job.route, routeSignal, emit);
        } catch (error) {
          const failure = signal.aborted ? new DesignFailure('CANCELLED', '已取消生成', true)
            : timeout.aborted ? new DesignFailure('TIMEOUT', '生成超时，请重试', true) : error;
          emit({ ...base, type: 'error', route: route ?? job.route, error: designError(failure) });
        }
      }));
    } finally {
      this.tasks.delete(taskId);
      emit({ ...base, type: 'done' });
    }
  }

  private run(taskId: string, project: DesignProject, op: UiDesignOp, jobs: Job[], parent: CandidateCard | undefined,
    signal: AbortSignal, send: Send): Promise<void> {
    const base = { taskId, projectId: project.id };
    return this.runTextJobs(taskId, project, jobs, signal, send, async (product, route, routeSignal, emit) => {
      if ('brief' in product) {
        const briefProduct = product;
        const next = await this.store.update(project.id, (current) => {
          routeSignal.throwIfAborted();
          assertInputsCurrent(current, project);
          return { ...current, ...briefProduct };
        });
        emit({ ...base, type: 'brief', brief: product.brief, rev: next.rev });
        return;
      }
      for (const spec of product.specs) {
        const id = randomUUID();
        const edge: DesignEdge | undefined = parent ? { id: randomUUID(), from: parent.id, to: id } : undefined;
        const next = await this.store.update(project.id, (current) => {
          routeSignal.throwIfAborted();
          assertInputsCurrent(current, project, parent);
          const liveParent = parent && candidate(current, parent.id);
          const right = (card: DesignProject['cards'][number]): number => card.x + (card.w ?? CARD_WIDTH) + CARD_GAP;
          const siblings = liveParent && new Set(current.edges.filter((e) => e.from === liveParent.id).map((e) => e.to));
          const x = liveParent
            ? Math.max(liveParent.x, ...current.cards.filter((card) => siblings?.has(card.id)).map(right))
            : Math.max(0, ...current.cards.map(right));
          const card: CandidateCard = {
            id, kind: 'candidate', x, y: liveParent ? liveParent.y + (liveParent.h ?? CARD_HEIGHT) + CARD_GAP : 0,
            createdAt: Date.now(), spec, route, origin: op.kind === 'brief' ? 'diverge' : op.kind, annotations: [],
          };
          return { ...current, cards: [...current.cards, card], edges: edge ? [...current.edges, edge] : current.edges };
        });
        const card = candidate(next, id);
        emit({ ...base, type: 'card', card, edge, rev: next.rev });
      }
    });
  }
}
