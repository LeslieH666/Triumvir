import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { estimateTokens } from '@shared/context';
import { isReviewableCard } from '@shared/design/review';
import type {
  DesignError, DesignEstimate, DesignOperation, DesignProgress, DesignProject, DesignRoute, WorkflowEstimate,
  WorkflowPreset, WorkflowRequest, WorkflowRun, WorkflowRunCommand, WorkflowStep,
} from '@shared/design/types';
import { DesignFailure, designError } from './errors';
import { assertRoute, type DesignGenerator } from './generate';
import { assertImageRoute } from './image-generate';
import { blindReviewInput } from './review';
import { operationSchema } from './schema';
import { assertRev, type DesignStore } from './store';
import { cardListRefs, workflowKey, workflowRef, type WorkflowPresets } from './workflow-presets';

type Send = (progress: DesignProgress) => void;
type Scope = { request: WorkflowRequest; preset: WorkflowPreset };
type Outputs = Map<string, string[]>;
type ReviewIds = Map<string, Set<string>>;
type Payment = {
  operation: DesignOperation; rev: number; token: string; providerToken: string; expiresAt: number;
};

interface Run {
  scope: Scope;
  snapshot: WorkflowRun;
  index: number;
  outputs: Outputs;
  reviewed: ReviewIds;
  checkpoints: Set<string>;
  send: Send;
  pauseRequested: boolean;
  cancelled: boolean;
  working: boolean;
  payment?: Payment;
  firstRev?: number;
}

type State = { status: 'running'; taskId?: string } | { status: 'paused'; reason: 'user' | 'checkpoint' } |
  { status: 'awaiting-payment'; stepId: string; estimates: DesignEstimate[] } | { status: 'completed' | 'cancelled' } |
  { status: 'failed'; error: DesignError };

const requestSchema = z.strictObject({
  projectId: z.uuid(), presetId: z.string().min(1).max(128), presetRev: z.number().int().nonnegative().optional(),
  inputs: z.record(workflowKey, z.json()),
});
const commandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal(['pause', 'resume', 'cancel']) }),
  z.strictObject({ kind: z.literal('confirm-payment'), stepId: z.string().min(1).max(80), token: z.uuid() }),
]);
const active = (run: WorkflowRun) => run.status === 'running' || run.status === 'paused' || run.status === 'awaiting-payment';
class StartedStepFailure extends DesignFailure {}

const cancelError = () => new DesignFailure('CANCELLED', '已取消流程', true);

function highestScore(ids: string[], project: DesignProject, reviewed: ReviewIds): string {
  const cards = new Map(project.cards.filter(isReviewableCard).map((card) => [card.id, card]));
  let best: { id: string; score: number } | undefined;
  for (const id of ids) {
    const reviews = cards.get(id)?.reviews?.filter((review) => reviewed.get(id)?.has(review.id)) ?? [];
    if (!reviews.length) continue;
    const score = reviews.reduce((sum, { scores }) => sum + scores.total, 0) / reviews.length;
    if (!best || score > best.score) best = { id, score };
  }
  if (!best) throw new DesignFailure('REVIEW_REQUIRED', '当前流程没有为候选方案生成有效评分，无法选出最高分方案', true);
  return best.id;
}

function validateRoutes(project: DesignProject, op: DesignOperation, approximate: boolean): void {
  switch (op.kind) {
    case 'brief':
    case 'video-compose':
    case 'video-render-shot':
      return; // videoOpSchema already constrains explicit render routes to Gemini API.
    case 'image-diverge':
      for (const { route, mode } of op.directions) assertImageRoute(route, mode === 'svg-only');
      return;
    case 'image-inpaint':
      assertImageRoute(op.route, false);
      return;
    case 'image-redo-layer': {
      const parent = project.cards.find((card) => card.id === op.parentCardId);
      const layer = parent?.kind === 'image' ? parent.composition.layers.find(({ id }) => id === op.layerId) : undefined;
      // A future layer's type is unknown until it is generated.
      assertImageRoute(op.route, layer && layer.kind === 'svg', layer?.kind === 'text');
      return;
    }
    case 'expand':
    case 'video-redo-shot':
      assertRoute(op.route);
      return;
    default:
      for (const route of op.routes) assertRoute(route);
      if (op.kind === 'cross-review' && !approximate &&
          !op.routes.some(({ agent }) => blindReviewInput(project, op.cardIds, agent).aliases.size)) {
        throw new DesignFailure('INVALID_INPUT', '没有可盲评的方案，请选择未参与创作的评审 Agent');
      }
  }
}

function materialize(step: WorkflowStep, scope: Scope, project: DesignProject, results?: Pick<Run, 'outputs' | 'reviewed'>) {
  let approximate = false;
  const resolve = (ref: z.infer<typeof workflowRef>, scalar = false) => {
    if (ref.ref === 'input') {
      if (!Object.hasOwn(scope.request.inputs, ref.key)) throw new DesignFailure('INVALID_INPUT', `缺少流程参数「${ref.key}」`);
      const value = scope.request.inputs[ref.key];
      if (scalar && typeof value !== 'string') throw new DesignFailure('INVALID_INPUT', `流程参数「${ref.key}」必须是卡片 ID`);
      return value;
    }
    if (!results) {
      approximate = true;
      const placeholder = `future-${ref.stepId}-${ref.output === 'card-at' ? ref.index : 'first'}`;
      return ref.output === 'cards' ? [placeholder] : placeholder;
    }
    const ids = results.outputs.get(ref.stepId) ?? [];
    if (ref.output === 'highest-scored-card') return highestScore(ids, project, results.reviewed);
    if (ref.output === 'cards' && ids.length) return ids;
    const id = ids[ref.output === 'card-at' ? ref.index : 0];
    if (!id) throw new DesignFailure('WORKFLOW_OUTPUT_MISSING', `步骤「${ref.stepId}」未生成所需卡片`, true);
    return id;
  };
  const bound = Object.fromEntries(Object.entries(step.operation).map(([field, raw], index) => {
    const ref = workflowRef.safeParse(raw);
    if (ref.success) return [field, resolve(ref.data)];
    if (field === 'cardIds') {
      const refs = cardListRefs.safeParse(raw);
      if (refs.success) return [field, refs.data.map((ref, i) => {
        const value = resolve(ref, true);
        return !results && ref.ref === 'step' ? `${value}-${index}-${i}` : value;
      })];
    }
    return [field, raw];
  }));
  const parsed = operationSchema.safeParse(bound);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.');
    throw new DesignFailure('INVALID_INPUT', `流程步骤「${step.label}」的输入参数无效${field ? `（${field}）` : ''}`);
  }
  const operation = parsed.data;
  if (scope.preset.id === 'quick-image' && operation.kind === 'image-diverge' &&
      operation.directions.some(({ mode, route }) => mode !== 'svg-only' || route.channel !== 'subscription')) {
    throw new DesignFailure('INVALID_INPUT', '快速图片预设需选择订阅通道的纯 SVG 方向');
  }
  if (scope.preset.id === 'quick-ui' && operation.kind === 'refine' && operation.routes.length !== 1) {
    throw new DesignFailure('INVALID_INPUT', '快速 UI 预设需选择一个收敛通道');
  }
  validateRoutes(project, operation, approximate);
  return { operation, approximate };
}

function preflight(scope: Scope, project: DesignProject) {
  const steps = scope.preset.steps.map((step) => ({ step, ...materialize(step, scope, project) }));
  if (scope.preset.id === 'quick-ui') {
    const divergence = steps.find(({ operation }) => operation.kind === 'diverge')?.operation;
    const review = steps.find(({ operation }) => operation.kind === 'cross-review')?.operation;
    if (divergence?.kind === 'diverge' && review?.kind === 'cross-review' &&
        !review.routes.some(({ agent }) => divergence.routes.some((author) => author.agent !== agent))) {
      throw new DesignFailure('INVALID_INPUT', '快速 UI 的发散与评审需至少包含一组不同的 Agent');
    }
  }
  return steps;
}

const roughOutput: Partial<Record<DesignOperation['kind'], number>> = {
  diverge: 3000, refine: 600, expand: 2000, 'cross-review': 230,
  'video-diverge': 4000, 'video-redo-shot': 2000, 'slides-diverge': 4600, 'slides-refine': 1300, 'brand-diverge': 4200,
};

function approximateEstimates(op: DesignOperation, prior: DesignEstimate[], candidateCount: number): DesignEstimate[] {
  const routes: DesignRoute[] = 'routes' in op ? op.routes : 'directions' in op ? op.directions.map(({ route }) => route)
    : 'route' in op && op.route ? [op.route] : [];
  const variants = 'variants' in op && routes.length === 1 ? op.variants : 1;
  const reviews = op.kind === 'cross-review' ? Math.max(op.cardIds.length, candidateCount) : 1;
  const baseline = estimateTokens(JSON.stringify(op)) + 300 + Math.min(2400, Math.round(
    prior.reduce((sum, estimate) => sum + estimate.outputTokens, 0) / Math.max(1, prior.length) / 2,
  ));
  return routes.map((route) => ({
    route, inputTokens: baseline, outputTokens: (roughOutput[op.kind] ?? 0) * variants * reviews,
    quotaHint: route.channel === 'api' ? '步骤输入待生成，执行前将获取实际报价' : '依赖前序步骤，额度为近似预估',
  }));
}

export class WorkflowRunner {
  private readonly runs = new Map<string, Run>();
  private readonly byProject = new Map<string, string>();
  private disposed = false;

  constructor(private readonly store: Pick<DesignStore, 'open'>, private readonly presets: Pick<WorkflowPresets, 'get'>,
    private readonly generator: Pick<DesignGenerator, 'estimateProject' | 'generate' | 'cancel'>) {}

  private scope(request: WorkflowRequest): Scope {
    if (!requestSchema.safeParse(request).success) throw new DesignFailure('INVALID_INPUT', '流程请求参数无效');
    const preset = this.presets.get(request.presetId, request.presetRev);
    const allowed = new Set(preset.inputs.map(({ key }) => key));
    if (Object.keys(request.inputs).some((key) => !allowed.has(key))) {
      throw new DesignFailure('INVALID_INPUT', '流程请求包含未声明的输入参数');
    }
    return { request, preset };
  }

  async estimate(request: WorkflowRequest): Promise<WorkflowEstimate> {
    const scope = this.scope(request);
    const project = await this.store.open(request.projectId);
    const steps: WorkflowEstimate['steps'] = [];
    let futureBrief = false;
    let candidateCount = 0;
    for (const { step, operation, approximate } of preflight(scope, project)) {
      const dependsOnBrief = futureBrief && ['diverge', 'refine', 'expand', 'cross-review', 'slides-diverge', 'slides-refine',
        'brand-diverge', 'video-diverge'].includes(operation.kind);
      const rough = approximate || dependsOnBrief;
      const estimates = rough ? approximateEstimates(operation, steps.flatMap(({ estimates }) => estimates), candidateCount)
        : await this.generator.estimateProject(project, operation, false);
      steps.push({ stepId: step.id, approximate: rough, estimates: estimates.map(({ confirmation: _confirmation, ...estimate }) => estimate) });
      if (operation.kind === 'brief') futureBrief = true;
      if (operation.kind === 'diverge' || operation.kind === 'slides-diverge' || operation.kind === 'brand-diverge' || operation.kind === 'video-diverge') {
        candidateCount = operation.routes.length;
      } else if (operation.kind === 'image-diverge') candidateCount = operation.directions.length;
    }
    const items = steps.flatMap(({ estimates }) => estimates);
    const totalCost = items.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0);
    return {
      projectRev: project.rev, steps,
      inputTokens: items.reduce((sum, { inputTokens }) => sum + inputTokens, 0),
      outputTokens: items.reduce((sum, { outputTokens }) => sum + outputTokens, 0),
      costUsd: items.some(({ route, costUsd }) => route.channel === 'api' && costUsd === undefined)
        ? undefined : { min: totalCost, max: totalCost },
    };
  }

  async start(request: WorkflowRequest, baseRev: number, send: Send): Promise<WorkflowRun> {
    const scope = this.scope(request);
    const project = await this.store.open(request.projectId);
    assertRev(project, baseRev);
    if (this.disposed) throw cancelError();
    const current = this.get(request.projectId);
    if (current && active(current)) throw new DesignFailure('WORKFLOW_BUSY', '当前项目已有一个流程在运行', true);
    preflight(scope, project);
    // A preset edited while opening the project needs a new estimate.
    this.presets.get(request.presetId, request.presetRev);
    if (current) this.runs.delete(current.runId);
    const snapshot: WorkflowRun = {
      runId: randomUUID(), projectId: request.projectId, presetId: request.presetId,
      status: 'running', stepId: scope.preset.steps[0].id, completedStepIds: [], totalSteps: scope.preset.steps.length,
    };
    const run: Run = { scope, snapshot, index: 0, outputs: new Map(), reviewed: new Map(), checkpoints: new Set(),
      send, pauseRequested: false, cancelled: false, working: false, firstRev: baseRev };
    this.runs.set(snapshot.runId, run);
    this.byProject.set(snapshot.projectId, snapshot.runId);
    this.trimRuns();
    setImmediate(() => void this.advance(run));
    return snapshot;
  }

  get(projectId: string): WorkflowRun | null {
    const id = this.byProject.get(projectId);
    return id ? this.runs.get(id)?.snapshot ?? null : null;
  }

  dispose(): void {
    this.disposed = true;
    for (const run of this.runs.values()) {
      if (active(run.snapshot)) this.cancel(run);
    }
  }

  control(runId: string, command: WorkflowRunCommand): WorkflowRun {
    const run = this.runs.get(runId);
    if (!run) throw new DesignFailure('NOT_FOUND', '找不到该流程运行');
    if (!commandSchema.safeParse(command).success) throw new DesignFailure('INVALID_INPUT', '流程控制命令无效');
    const current = run.snapshot;
    if (command.kind === 'cancel') {
      if (active(current)) this.cancel(run);
      return run.snapshot;
    }
    if (run.cancelled) throw cancelError();
    if (command.kind === 'pause' && current.status === 'running') {
      run.pauseRequested = true;
      return current;
    }
    if (command.kind === 'resume' && current.status === 'paused') {
      run.pauseRequested = false;
      // The first checkpoint allows edits after the start revision was checked.
      run.firstRev = undefined;
      this.publish(run, { status: 'running' });
      setImmediate(() => void this.advance(run));
      return run.snapshot;
    }
    if (command.kind === 'confirm-payment' && current.status === 'awaiting-payment' && run.payment &&
        command.stepId === current.stepId && command.token === run.payment.token) {
      const approved = run.payment;
      run.payment = undefined;
      this.publish(run, { status: 'running' });
      setImmediate(() => void this.advance(run, approved));
      return run.snapshot;
    }
    if (command.kind === 'confirm-payment') throw new DesignFailure('PRICE_CONFIRMATION_REQUIRED', '请确认当前流程步骤显示的最新费用', true);
    throw new DesignFailure('INVALID_WORKFLOW_STATE', '当前流程状态不支持此操作');
  }

  private cancel(run: Run): void {
    run.cancelled = true;
    run.payment = undefined;
    if (!run.working) this.publish(run, { status: 'cancelled' });
    if (run.snapshot.status === 'running' && run.snapshot.taskId) this.cancelTask(run.snapshot.taskId);
  }

  private cancelTask(taskId: string): void {
    try { this.generator.cancel(taskId); } catch { /* task may have just completed */ }
  }

  private trimRuns(): void {
    if (this.runs.size <= 64) return;
    for (const [id, run] of this.runs) {
      if (active(run.snapshot)) continue;
      this.runs.delete(id);
      this.byProject.delete(run.snapshot.projectId);
      if (this.runs.size <= 64) return;
    }
  }

  private publish(run: Run, state: State): void {
    const { runId, projectId, presetId, totalSteps } = run.snapshot;
    const steps = run.scope.preset.steps;
    run.snapshot = { runId, projectId, presetId, totalSteps, stepId: steps[run.index]?.id,
      completedStepIds: steps.slice(0, run.index).map(({ id }) => id), ...state };
    this.emit(run, { type: 'workflow-progress', taskId: runId, projectId, run: run.snapshot });
  }

  private emit(run: Run, event: DesignProgress): void {
    try { run.send(event); } catch { /* renderer may have closed */ }
  }

  private async advance(run: Run, approved?: Payment): Promise<void> {
    if (run.working || run.snapshot.status !== 'running') return;
    run.working = true;
    let state: State;
    try {
      state = await this.advanceSteps(run, approved);
    } catch (error) {
      state = { status: 'failed', error: designError(error) };
    } finally {
      run.working = false;
    }
    this.publish(run, run.cancelled ? { status: 'cancelled' } : state);
    this.trimRuns();
  }

  private pauseForUser(run: Run, step: WorkflowStep): State {
    if (step.pauseBefore) run.checkpoints.add(step.id);
    return { status: 'paused', reason: 'user' };
  }

  private async advanceSteps(run: Run, approved?: Payment): Promise<State> {
    const { steps } = run.scope.preset;
    while (run.index < steps.length) {
      if (run.cancelled) throw cancelError();
      const step = steps[run.index];
      if (run.pauseRequested) return this.pauseForUser(run, step);
      if (step.pauseBefore && !run.checkpoints.has(step.id)) {
        run.checkpoints.add(step.id);
        return { status: 'paused', reason: 'checkpoint' };
      }
      this.publish(run, { status: 'running' });
      const project = await this.store.open(run.snapshot.projectId);
      if (run.firstRev !== undefined) {
        assertRev(project, run.firstRev);
        run.firstRev = undefined;
      }
      if (run.cancelled) throw cancelError();
      if (run.pauseRequested) return this.pauseForUser(run, step);

      const { operation } = materialize(step, run.scope, project, run);
      if (approved && approved.rev === project.rev && Date.now() < approved.expiresAt && isDeepStrictEqual(approved.operation, operation)) {
        try {
          run.outputs.set(step.id, await this.execute(run, operation, project.rev, approved.providerToken));
          approved = undefined;
          run.index++;
          continue;
        } catch (error) {
          if (!(error instanceof DesignFailure) || error instanceof StartedStepFailure ||
              !['PRICE_CONFIRMATION_REQUIRED', 'CONFLICT'].includes(error.code)) throw error;
          approved = undefined;
          continue; // Re-open and re-price after a revision/credential changed.
        }
      }
      approved = undefined;
      const estimates = await this.generator.estimateProject(project, operation);
      if (run.cancelled) throw cancelError();
      if (run.pauseRequested) return this.pauseForUser(run, step);
      const quote = estimates.find(({ confirmation }) => confirmation)?.confirmation;
      if (quote) {
        const token = randomUUID();
        run.payment = { operation, rev: project.rev, expiresAt: quote.expiresAt, token, providerToken: quote.token };
        return { status: 'awaiting-payment', stepId: step.id, estimates: estimates.map((estimate) =>
          estimate.confirmation ? { ...estimate, confirmation: { token, expiresAt: quote.expiresAt } } : estimate) };
      }
      if (estimates.some(({ route, costUsd }) => route.channel === 'api' || costUsd !== undefined)) {
        throw new DesignFailure('PRICE_CONFIRMATION_REQUIRED', '付费步骤未产生有效报价，流程已停止', true);
      }
      run.outputs.set(step.id, await this.execute(run, operation, project.rev));
      run.index++;
    }
    if (run.cancelled) throw cancelError();
    return { status: 'completed' };
  }

  private async execute(run: Run, operation: DesignOperation, rev: number, token?: string): Promise<string[]> {
    if (run.cancelled) throw cancelError();
    return new Promise<string[]>((resolve, reject) => {
      const outputs = new Set<string>();
      let failure: DesignError | undefined;
      let settled = false;
      this.generator.generate(run.snapshot.projectId, operation, rev, (event) => {
        if (settled) return;
        if (event.type === 'done') settled = true;
        this.emit(run, event);
        switch (event.type) {
          case 'card':
          case 'image-card':
          case 'slides-card':
          case 'brand-card':
            outputs.add(event.card.id);
            break;
          case 'video-card':
            if (operation.kind === 'video-diverge') outputs.add(event.card.id);
            break;
          case 'review': {
            const ids = run.reviewed.get(event.cardId) ?? new Set<string>();
            if (event.reviewId) {
              ids.add(event.reviewId);
              run.reviewed.set(event.cardId, ids);
            }
            break;
          }
          case 'error':
            failure ??= event.error;
            break;
          case 'done':
            if (run.cancelled) reject(cancelError());
            else if (failure) reject(new StartedStepFailure(failure.code, failure.message, failure.retryable));
            else resolve([...outputs]);
        }
      }, token).then(({ taskId }) => {
        if (settled) return;
        if (run.cancelled) this.cancelTask(taskId);
        else this.publish(run, { status: 'running', taskId });
      }, (error) => {
        settled = true;
        reject(error);
      });
    });
  }
}
