import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sampleSpec } from '@shared/design/test-fixture';
import type { DesignEstimate, DesignProgress, DesignRoute, SaveWorkflowPreset, WorkflowRequest, WorkflowStep } from '@shared/design/types';
import { DesignFailure } from './errors';
import type { DesignGenerator } from './generate';
import { DesignStore } from './store';
import { WorkflowPresets } from './workflow-presets';
import { WorkflowRunner } from './workflow-runner';

const CODEX = { agent: 'codex', provider: 'openai', channel: 'subscription' } as const satisfies DesignRoute;
const API = { ...CODEX, channel: 'api' } as const;
const free = (id: string, pauseBefore = false): WorkflowStep => ({
  id, label: id, pauseBefore, operation: { kind: 'slides-diverge', aspectRatio: '16:9', prompt: id, routes: [CODEX] },
});
const paid = (id: string): WorkflowStep => ({
  id, label: id, operation: { kind: 'image-diverge', prompt: id, size: { width: 512, height: 512 }, directions: [{ route: API, mode: 'ai-background' }] },
});

let dir: string;
let store: DesignStore;
let presets: WorkflowPresets;
let runner: WorkflowRunner;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'triumvir-workflow-'));
  store = new DesignStore(dir);
  presets = new WorkflowPresets(dir);
});
afterEach(async () => {
  runner?.dispose();
  await rm(dir, { recursive: true, force: true });
});

async function setup(steps: WorkflowStep[]) {
  const project = await store.create('工作流');
  const preset = presets.save({ target: { kind: 'new' }, source: { kind: 'definition', definition: { name: '流程', steps, inputs: [] } } });
  if (preset.kind !== 'custom') throw new Error('缺少自定义流程');
  const request: WorkflowRequest = { projectId: project.id, presetId: preset.id, presetRev: preset.rev, inputs: {} };
  const providerToken = randomUUID();
  const calls: { taskId: string; trigger: (event: DesignProgress) => void }[] = [];
  const estimate = vi.fn<DesignGenerator['estimateProject']>(async (_project, operation, confirm) => {
    const base: DesignEstimate = { route: operation.kind === 'image-diverge' ? API : CODEX, inputTokens: 20, outputTokens: 30 };
    return operation.kind === 'image-diverge'
      ? [{ ...base, costUsd: 0.02, confirmation: confirm !== false ? { token: providerToken, expiresAt: Date.now() + 60_000 } : undefined }]
      : [base];
  });
  const generate = vi.fn<DesignGenerator['generate']>(async (_id, _op, _rev, trigger) => {
    const taskId = randomUUID();
    calls.push({ taskId, trigger });
    return { taskId };
  });
  const push = (index: number, progress: Partial<DesignProgress> & Pick<DesignProgress, 'type'>) => {
    const { taskId, trigger } = calls[index];
    trigger({ taskId, projectId: project.id, ...progress } as DesignProgress);
  };
  const cancel = vi.fn<DesignGenerator['cancel']>((taskId) => {
    const index = calls.findIndex((call) => call.taskId === taskId);
    if (index >= 0) push(index, { type: 'done' });
    return true;
  });
  runner = new WorkflowRunner(store, presets, { generate, estimateProject: estimate, cancel });
  const send = vi.fn();
  return { project, request, generate, estimate, cancel, push, send, providerToken };
}

it('流程设置持久化，有内置预设，将历史产物绑定到首个和指定顺序的卡片', () => {
  expect(presets.list().map(({ id }) => id)).toEqual(['quick-ui', 'quick-image', 'quick-video']);
  const source: SaveWorkflowPreset['source'] = { kind: 'history', name: '回放', entries: [
    { operation: { kind: 'diverge', routes: [CODEX, { agent: 'antigravity', provider: 'google', channel: 'subscription' }] }, cardIds: ['one', 'two'] },
    { operation: { kind: 'cross-review', cardIds: ['two', 'external'], routes: [CODEX] }, cardIds: [] },
    { operation: { kind: 'refine', parentCardId: 'two', path: '', annotationIds: ['private-note'], variants: 2, routes: [CODEX] }, cardIds: ['three'] },
  ] };
  const saved = presets.save({ target: { kind: 'new' }, source });
  expect(saved.steps[1].operation).toMatchObject({ cardIds: [
    { ref: 'step', output: 'card-at', stepId: 'step-1', index: 1 }, { ref: 'input', key: 'step-2-cardIds-2' },
  ] });
  expect(saved.steps[2].operation).toMatchObject({
    parentCardId: { ref: 'step', output: 'card-at', stepId: 'step-1', index: 1 }, annotationIds: { ref: 'input' },
  });
  expect(JSON.stringify(saved)).not.toMatch(/external|private-note/);
  expect(new WorkflowPresets(dir).get(saved.id, 0)).toEqual(saved);
  const updated = presets.save({ target: { kind: 'existing', id: saved.id, baseRev: 0 }, source });
  expect(updated).toMatchObject({ rev: 1 });
  expect(() => presets.remove(saved.id, 0)).toThrow('已变更');
  expect(presets.remove(saved.id, 1)).toBe(true);
  expect(presets.list()).toHaveLength(3);
});

it('用户暂停落在检查点时只需继续一次', async () => {
  const { request, generate, push, send } = await setup([free('one'), free('two', true)]);
  const run = await runner.start(request, 0, send);
  await expect(runner.start(request, 0, send)).rejects.toMatchObject({ code: 'WORKFLOW_BUSY' });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  runner.control(run.runId, { kind: 'pause' });
  expect(runner.get(request.projectId)?.status).toBe('running');
  push(0, { type: 'done' });
  await vi.waitFor(() => expect(runner.get(request.projectId)).toMatchObject({ status: 'paused', reason: 'user', stepId: 'two', completedStepIds: ['one'] }));
  runner.control(run.runId, { kind: 'resume' });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  expect(send.mock.calls.flat().filter((event) => event.type === 'workflow-progress' && event.run.status === 'paused')).toHaveLength(1);
  push(1, { type: 'done' });
  await vi.waitFor(() => expect(runner.get(request.projectId)).toMatchObject({ status: 'completed', completedStepIds: ['one', 'two'] }));
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-progress', run: expect.objectContaining({ status: 'completed' }) }));
});

it('取消在途任务阻止下步，任务失败也停止并保留错误', async () => {
  const { request, generate, cancel, push, send } = await setup([free('one'), free('two')]);
  const run = await runner.start(request, 0, send);
  await vi.waitFor(() => expect(runner.get(request.projectId)).toMatchObject({ taskId: expect.any(String) }));
  runner.control(run.runId, { kind: 'cancel' });
  await vi.waitFor(() => expect(runner.get(request.projectId)?.status).toBe('cancelled'));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledTimes(1);
  await runner.start(request, 0, send);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  push(1, { type: 'error', error: { code: 'AGENT_FAILED', message: '离线', retryable: true } });
  push(1, { type: 'done' });
  await vi.waitFor(() => expect(runner.get(request.projectId)).toMatchObject({ status: 'failed', error: { code: 'AGENT_FAILED' } }));
  expect(generate).toHaveBeenCalledTimes(2);
});

it('预估没有确认凭据，实际每一步单独确认，项目变更使旧报价重新签发', async () => {
  const { project, request, generate, push, estimate, send, providerToken } = await setup([paid('one'), paid('two')]);
  await expect(runner.estimate(request)).resolves.toMatchObject({ projectRev: 0, inputTokens: 40, outputTokens: 60, costUsd: { min: 0.04, max: 0.04 } });
  expect(estimate.mock.calls.every(([, , confirm]) => confirm === false)).toBe(true);
  const run = await runner.start(request, 0, send);
  const getQuote = async (stepId: string, previousToken?: string) => {
    await vi.waitFor(() => {
      const current = runner.get(request.projectId);
      expect(current).toMatchObject({ status: 'awaiting-payment', stepId });
      if (current?.status === 'awaiting-payment') expect(current.estimates[0].confirmation?.token).not.toBe(previousToken);
    });
    const current = runner.get(request.projectId);
    if (current?.status !== 'awaiting-payment') throw new Error('没有报价');
    return current.estimates[0].confirmation!.token;
  };
  const first = await getQuote('one');
  expect(first).not.toBe(providerToken);
  expect(() => runner.control(run.runId, { kind: 'resume' })).toThrow('不支持');
  expect(() => runner.control(run.runId, { kind: 'confirm-payment', stepId: 'two', token: first })).toThrow('最新费用');
  expect(generate).not.toHaveBeenCalled();

  await store.save(project.id, 0, [{ op: 'replace', path: '/name', value: '新版本' }]);
  runner.control(run.runId, { kind: 'confirm-payment', stepId: 'one', token: first });
  const fresh = await getQuote('one', first);
  expect(generate).not.toHaveBeenCalled();
  runner.control(run.runId, { kind: 'confirm-payment', stepId: 'one', token: fresh });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  expect(generate.mock.calls[0][2]).toBe(1);
  expect(generate.mock.calls[0][4]).toBe(providerToken);
  push(0, { type: 'done' });
  const second = await getQuote('two', fresh);
  expect(() => runner.control(run.runId, { kind: 'confirm-payment', stepId: 'two', token: fresh })).toThrow('最新费用');
  expect(generate).toHaveBeenCalledTimes(1);
  runner.control(run.runId, { kind: 'confirm-payment', stepId: 'two', token: second });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  push(1, { type: 'done' });
  await vi.waitFor(() => expect(runner.get(request.projectId)?.status).toBe('completed'));
});

it('仅使用本轮有效评分选方案，同分时按前序发散顺序', async () => {
  const { project, request, send, generate, push } = await setup([
    { id: 'drafts', label: '发散', operation: { kind: 'diverge', routes: [CODEX] } },
    { id: 'review', label: '评审', operation: { kind: 'cross-review', routes: [CODEX], cardIds: { ref: 'step', stepId: 'drafts', output: 'cards' } } },
    { id: 'refine', label: '收敛', operation: { kind: 'refine', parentCardId: { ref: 'step', stepId: 'drafts', output: 'highest-scored-card' },
      path: '', annotationIds: [], variants: 2, routes: [CODEX] } },
  ]);
  const cards = ['first', 'second'].map((id) => ({
    kind: 'candidate' as const, origin: 'local' as const, id, spec: sampleSpec(), annotations: [], x: 0, y: 0, createdAt: 0,
  }));
  const activeProject = { ...project, cards };
  const open = vi.spyOn(store, 'open').mockResolvedValue(activeProject);
  await runner.start(request, 0, send);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  for (const card of cards) push(0, { type: 'card', card, rev: 1 });
  push(0, { type: 'done' });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  expect(generate.mock.calls[1][1]).toMatchObject({ cardIds: ['first', 'second'] });
  const reviewed = cards.map((card) => ({ ...card, reviews: [{
    id: card.id + '-review', route: CODEX, suggestion: '改进',
    scores: { briefFit: 80, visualHierarchy: 80, coherence: 80, originality: 80, total: 80 }, sourceHash: '0'.repeat(64), createdAt: 0,
  }] }));
  open.mockResolvedValue({ ...project, cards: reviewed });
  for (const card of [...reviewed].reverse()) push(1, { type: 'review', cardId: card.id, reviewId: card.reviews[0].id, reviews: card.reviews, rev: 2 });
  push(1, { type: 'done' });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(3));
  expect(generate.mock.calls[2][1]).toMatchObject({ parentCardId: 'first', variants: 2 });
  push(2, { type: 'done' });
  await vi.waitFor(() => expect(runner.get(request.projectId)?.status).toBe('completed'));
});

it('缺少付费确认信息时失败，禁止执行供应商调用', async () => {
  const { request, estimate, generate, send } = await setup([paid('one')]);
  estimate.mockResolvedValue([{ route: API, inputTokens: 1, outputTokens: 1, costUsd: 0.01 }]);
  await runner.start(request, 0, send);
  await vi.waitFor(() => expect(runner.get(request.projectId)).toMatchObject({ status: 'failed', error: { code: 'PRICE_CONFIRMATION_REQUIRED' } }));
  expect(generate).not.toHaveBeenCalled();
  await expect(runner.start(request, 8, send)).rejects.toBeInstanceOf(DesignFailure);
});

it('已结束的步骤不会被迟到的 taskId 覆盖，取消后可在同项目重新开始', async () => {
  const { request, generate, send } = await setup([free('one')]);
  let resolveTask!: (result: { taskId: string }) => void;
  const delayed = new Promise<{ taskId: string }>((resolve) => { resolveTask = resolve; });
  let runId: string | undefined;
  generate.mockImplementationOnce(async (projectId, _operation, _rev, emit) => {
    runner.control(runId!, { kind: 'cancel' });
    emit({ projectId, taskId: 'late', type: 'done' });
    return delayed;
  });
  const first = await runner.start(request, 0, send);
  runId = first.runId;
  await vi.waitFor(() => expect(runner.get(request.projectId)?.status).toBe('cancelled'));
  resolveTask({ taskId: 'late' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(runner.get(request.projectId)?.status).toBe('cancelled');
  expect(send.mock.calls.flat()).not.toContainEqual(expect.objectContaining({
    type: 'workflow-progress', run: expect.objectContaining({ status: 'running', taskId: 'late' }),
  }));
  await expect(runner.start(request, 0, send)).resolves.toMatchObject({ status: 'running' });
});

it('发布检查点时可立即取消或继续，挂起边界不会丢失命令', async () => {
  const { request, generate, push } = await setup([free('one', true)]);
  await runner.start(request, 0, (event) => {
    if (event.type === 'workflow-progress' && event.run.status === 'paused') {
      runner.control(event.run.runId, { kind: 'cancel' });
    }
  });
  await vi.waitFor(() => expect(runner.get(request.projectId)?.status).toBe('cancelled'));
  expect(generate).not.toHaveBeenCalled();
  await runner.start(request, 0, (event) => {
    if (event.type === 'workflow-progress' && event.run.status === 'paused') {
      runner.control(event.run.runId, { kind: 'resume' });
    }
  });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  push(0, { type: 'done' });
  await vi.waitFor(() => expect(runner.get(request.projectId)?.status).toBe('completed'));
});

it.each([
  { route: API, code: 'NOT_IMPLEMENTED' },
  { route: { ...CODEX, provider: 'google' as const }, code: 'INVALID_ROUTE' },
])('预估和启动先校验依赖前序简报的文本步骤，拦截 $code', async ({ route, code }) => {
  const { request, estimate, generate, send } = await setup([
    { id: 'brief', label: '简报', operation: { kind: 'brief', text: '需求' } },
    { id: 'later', label: '发散', operation: { kind: 'diverge', routes: [route] } },
  ]);
  await expect(runner.estimate(request)).rejects.toMatchObject({ code });
  await expect(runner.start(request, 0, send)).rejects.toMatchObject({ code });
  expect(estimate).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it('快速 UI 不会在发散和评审只有同一个 Agent 时消耗前序额度', async () => {
  const { request, estimate, generate, send } = await setup([free('one')]);
  const quick = { ...request, presetId: 'quick-ui', presetRev: undefined,
    inputs: { brief: '需求', routes: [CODEX], reviewers: [CODEX], refiner: [CODEX] } };
  await expect(runner.estimate(quick)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(runner.start(quick, 0, send)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect(estimate).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});
