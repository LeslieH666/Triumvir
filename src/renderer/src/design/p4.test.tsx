import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  BrandCard, DesignEstimate, DesignProject, DesignReview, DesignRoute, DesignSpec, SlidesCard, WorkflowPreset, WorkflowRun,
} from '@shared/design/types';
import finance from '../../../design-runtime/fixtures/finance.json?raw';
import { createDesignMock, emptyDesignProject, installHubMock, type DesignMock } from '../test/hubMock';
import { BrandPanel, SlidesPanel } from './P4Panels';
import { ReviewBadge, ReviewControl, ReviewDetails } from './Reviews';
import { MediaPreviewFrame } from './MediaPreviewFrame';
import { DesignCtx, useDesignCtx } from './context';
import { DesignView } from './DesignView';
import { GenerateBar } from './GenerateBar';
import { WorkflowControl } from './WorkflowPanel';
import { useGenerateWithPrice } from './PriceConfirm';
import * as store from './designStore';

vi.mock('./DesignCanvas', () => ({
  DesignCanvas: function TestCanvas(): React.JSX.Element {
    const { select } = useDesignCtx();
    return <div>
      <button onClick={() => select('deck')}>选中幻灯片</button>
      <button onClick={() => select('brand')}>选中品牌</button>
    </div>;
  },
}));

const { tokens, components } = JSON.parse(finance) as DesignSpec;
const route: DesignRoute = { agent: 'codex', provider: 'openai', channel: 'subscription' };
const review: DesignReview = {
  id: 'review1', route, sourceHash: 'hash', createdAt: 1, suggestion: '强化重点信息的视觉层级',
  scores: { briefFit: 80, visualHierarchy: 70, coherence: 60, originality: 90, total: 75 },
};
const slides: SlidesCard = {
  kind: 'slides', id: 'deck', x: 0, y: 0, createdAt: 0, origin: 'diverge', annotations: [], reviews: [review],
  spec: { specVersion: 1, name: '产品介绍', tokens, components, aspectRatio: '16:9', slides: [{ id: 'intro', title: '开场', layout: 'title', blocks: [] }] },
};
const brand: BrandCard = {
  kind: 'brand', id: 'brand', x: 0, y: 0, createdAt: 0, origin: 'diverge', annotations: [],
  spec: { specVersion: 1, name: '品牌方案', logo: { kind: 'svg', svg: '<svg/>' }, palette: { ...tokens.color, primary: '#ffaa22' },
    fonts: { family: 'Georgia', mono: 'Menlo', weightBold: 700, weightRegular: 400 }, examples: [] },
};
const project = emptyDesignProject({ cards: [slides, brand] });
const ok = <T,>(value: T) => ({ ok: true as const, value });
let mock: DesignMock;

beforeEach(async () => {
  store.resetDesignStore();
  mock = createDesignMock(project);
  installHubMock({ design: mock } as never);
  await store.openProject(project.id);
});

afterEach(() => {
  cleanup();
  store.resetDesignStore();
});

function current(): DesignProject {
  return store.getDesignState().project!;
}

it('本地改页和应用品牌走 save，保留页 ID 和字号', async () => {
  const { unmount } = render(<SlidesPanel project={current()} card={slides} slideId="intro"
    onSelect={vi.fn()} onRefine={vi.fn()} onExport={vi.fn()} />);
  const title = screen.getByLabelText('页面标题');
  fireEvent.change(title, { target: { value: '新标题' } });
  fireEvent.blur(title);
  expect((current().cards[0] as SlidesCard).spec.slides[0]).toMatchObject({ id: 'intro', title: '新标题' });
  expect((current().cards[0] as SlidesCard).reviews).toEqual([]);
  unmount();

  render(<BrandPanel project={current()} card={brand} onExport={vi.fn()} />);
  expect(screen.getByText('0 额度')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('目标卡片'), { target: { value: slides.id } });
  fireEvent.click(screen.getByRole('button', { name: '应用到卡片' }));
  await act(() => store.flush());
  const spec = (current().cards[0] as SlidesCard).spec;
  expect(spec.tokens.color.primary).toBe('#ffaa22');
  expect(spec.tokens.font).toMatchObject({ family: 'Georgia', baseSize: tokens.font.baseSize });
  expect(mock.save).toHaveBeenCalledWith(project.id, project.rev, expect.arrayContaining([
    expect.objectContaining({ path: '/cards/0/spec/slides/0/title' }),
    expect.objectContaining({ path: expect.stringMatching(/^\/cards\/0\/spec\/tokens\/color(?:\/|$)/) }),
  ]));
  expect(mock.generate).not.toHaveBeenCalled();
});

it('显示互评徽标，采纳建议只创建一条带来源的根路径批注', async () => {
  function Panel(): React.JSX.Element {
    const project = store.useDesign().project!;
    const card = project.cards[0] as SlidesCard;
    return <><ReviewBadge card={card} /><ReviewDetails project={project} card={card} /></>;
  }
  render(<Panel />);
  expect(screen.getByText('互评 75 · 1 家')).toBeTruthy();
  expect(screen.getByText('视觉层级')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '采纳为批注' }));
  expect((screen.getByRole('button', { name: '已采纳' }) as HTMLButtonElement).disabled).toBe(true);
  await act(() => store.flush());
  expect((current().cards[0] as SlidesCard).annotations).toEqual([
    expect.objectContaining({ path: '', text: review.suggestion, sourceReviewId: review.id }),
  ]);
  expect(mock.generate).not.toHaveBeenCalled();
});

it('看过互评预估后才发起互评', async () => {
  mock.estimate.mockResolvedValue(ok([{ route, inputTokens: 25, outputTokens: 50 }]));
  render(<ReviewControl project={current()} />);
  fireEvent.click(screen.getByRole('button', { name: '请各家互评' }));
  await screen.findByText(/25 输入/);
  expect(mock.generate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '开始互评' }));
  await waitFor(() => expect(mock.generate).toHaveBeenCalledWith(project.id,
    expect.objectContaining({ kind: 'cross-review', cardIds: ['deck', 'brand'] }), project.rev));
});

it('新增媒介走 API 时复用逐次价格确认，取消不调用 generate', async () => {
  const api: DesignEstimate = { route: { ...route, channel: 'api' }, inputTokens: 20, outputTokens: 30, costUsd: 0.1,
    confirmation: { token: 'paid', expiresAt: Date.now() + 60_000 } };
  mock.estimate.mockResolvedValue(ok([api]));
  function Paid(): React.JSX.Element {
    const flow = useGenerateWithPrice();
    return <><button type="button" onClick={() => void flow.start({ kind: 'brand-diverge', routes: [api.route], prompt: '品牌' })}>生成品牌</button>{flow.dialog}</>;
  }
  render(<Paid />);
  fireEvent.click(screen.getByRole('button', { name: '生成品牌' }));
  await screen.findByRole('dialog', { name: '确认按量付费' });
  expect(mock.generate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(mock.generate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '生成品牌' }));
  fireEvent.click(await screen.findByRole('button', { name: /确认付费并发起/ }));
  await waitFor(() => expect(mock.generate).toHaveBeenCalledWith(project.id, expect.objectContaining({ kind: 'brand-diverge' }), project.rev, 'paid'));
});

it('流程先预估、等待暂停点继续并逐次确认付费', async () => {
  const preset: WorkflowPreset = { kind: 'custom', id: 'preset', rev: 5, name: '演示流程', inputs: [],
    steps: [{ id: 'one', label: '发散品牌', pauseBefore: true, operation: { kind: 'brand-diverge', prompt: '样例', routes: [route] } }] };
  const base = { runId: 'run', projectId: project.id, presetId: preset.id, stepId: 'one', totalSteps: 1, completedStepIds: [] };
  const running: WorkflowRun = { ...base, status: 'running' };
  const paused: WorkflowRun = { ...base, status: 'paused', reason: 'checkpoint' };
  const payment: WorkflowRun = { ...base, status: 'awaiting-payment', estimates: [{
    route: { ...route, channel: 'api' }, inputTokens: 40, outputTokens: 60, costUsd: 0.1,
    confirmation: { token: 'workflow-payment', expiresAt: Date.now() + 60_000 },
  }] };
  const emit = (run: WorkflowRun): void => act(() => mock.emit({ type: 'workflow-progress', projectId: project.id, taskId: base.runId, run }));
  mock.listWorkflowPresets.mockResolvedValue(ok([preset]));
  mock.estimateWorkflow.mockResolvedValue(ok({
    projectRev: project.rev, steps: [{ stepId: 'one', approximate: true, estimates: [{ route, inputTokens: 40, outputTokens: 60 }] }],
    inputTokens: 40, outputTokens: 60, costUsd: { min: 0, max: 0 },
  }));
  mock.startWorkflow.mockResolvedValue(ok(running));
  mock.controlWorkflow.mockResolvedValue(ok(running));

  render(<WorkflowControl project={current()} />);
  fireEvent.click(screen.getByRole('button', { name: '流程预设' }));
  await screen.findByRole('option', { name: preset.name });
  expect(screen.queryByRole('button', { name: '开始流程' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '预估整条流程' }));
  const start = await screen.findByRole('button', { name: '开始流程' });
  expect(screen.getByText(/近似预估/)).toBeTruthy();
  expect(mock.startWorkflow).not.toHaveBeenCalled();
  fireEvent.click(start);
  await screen.findByRole('button', { name: '暂停' });
  fireEvent.click(screen.getByRole('button', { name: '暂停' }));
  await waitFor(() => expect(mock.controlWorkflow).toHaveBeenLastCalledWith('run', { kind: 'pause' }));
  emit(paused);
  expect(screen.getByText(/已到确认点/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await waitFor(() => expect(mock.controlWorkflow).toHaveBeenLastCalledWith('run', { kind: 'resume' }));
  emit(payment);
  fireEvent.click(screen.getByRole('button', { name: '查看报价并确认' }));
  const paymentDialog = await screen.findByRole('dialog', { name: '确认按量付费' });
  expect(mock.controlWorkflow).toHaveBeenCalledTimes(2);
  fireEvent.click(within(paymentDialog).getByRole('button', { name: '取消' }));
  expect(mock.controlWorkflow).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '查看报价并确认' }));
  fireEvent.click(screen.getByRole('button', { name: /确认付费并发起/ }));
  await waitFor(() => expect(mock.controlWorkflow).toHaveBeenLastCalledWith('run', { kind: 'confirm-payment', stepId: 'one', token: 'workflow-payment' }));
  fireEvent.click(screen.getByRole('button', { name: '取消运行' }));
  await waitFor(() => expect(mock.controlWorkflow).toHaveBeenLastCalledWith('run', { kind: 'cancel' }));
  emit({ ...base, status: 'cancelled' });
  expect(screen.getAllByText(/已取消/).length).toBeGreaterThan(0);
  expect(mock.generate).not.toHaveBeenCalled();
});

it('P4 iframe 只向发出真实 ready 的预览窗口发送规格', async () => {
  const message = { type: 'render-slides', mode: 'preview', spec: slides.spec, slideId: 'intro', assets: {} } as const;
  render(<MediaPreviewFrame message={message} width={320} height={180} title="幻灯片预览" />);
  const frame = screen.getByTitle('幻灯片预览') as HTMLIFrameElement;
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  act(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' }, source: window })));
  expect(post).not.toHaveBeenCalled();
  act(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'ready' }, source: frame.contentWindow })));
  expect(post).toHaveBeenCalledWith(message, '*');
});

it('单页收敛只发选中页 ID、页级批注和适用的整卡批注', async () => {
  const note = (id: string, path: string) => ({ id, path, text: id, createdAt: 1 });
  const annotated: SlidesCard = { ...slides, annotations: [note('all', ''), note('first', '/slides/0'), note('selected', '/slides/1')],
    spec: { ...slides.spec, slides: [...slides.spec.slides, { id: 'detail', title: '详情', layout: 'bullets', blocks: [] }] } };
  const p = { ...project, cards: [annotated, brand] };
  const noop = (): void => {};
  render(<DesignCtx.Provider value={{ project: p, selectedId: slides.id, select: noop, target: null, setTarget: noop,
    imageTarget: null, setImageTarget: noop, imageTool: 'none', setImageTool: noop,
    gen: { media: 'slides', slidesMode: 'refine', imageMode: 'diverge' }, setGen: noop,
    slideTarget: { cardId: slides.id, slideId: 'detail' } }}>
    <GenerateBar project={p} target={null} />
  </DesignCtx.Provider>);
  expect(screen.getByText(/修改第 2 页/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '开始生成' }));
  await waitFor(() => expect(mock.generate).toHaveBeenCalledWith(project.id, expect.objectContaining({
    kind: 'slides-refine', parentCardId: slides.id, slideId: 'detail', annotationIds: ['all', 'selected'],
  }), project.rev));
});

it('相同产物进度按 ID 合并，存为预设时携带已完成操作和产物', async () => {
  const op = { kind: 'slides-diverge', prompt: '新演示', aspectRatio: '16:9', routes: [route] } as const;
  const operation = { ...op, routes: [...op.routes] };
  const output: SlidesCard = { ...slides, id: 'output' };
  const event = { projectId: project.id, taskId: 't1' };
  await store.generate(operation);
  mock.emit({ ...event, type: 'slides-card', card: output, rev: 2 });
  mock.emit({ ...event, type: 'slides-card', card: output, rev: 2 });
  mock.emit({ ...event, type: 'done' });
  expect(current().cards.filter((card) => card.id === output.id)).toHaveLength(1);
  mock.saveWorkflowPreset.mockResolvedValue(ok({
    kind: 'custom', id: 'new', rev: 0, name: '会话预设', inputs: [], steps: [{ id: 'first', label: '发散', operation }],
  }));
  render(<WorkflowControl project={current()} />);
  fireEvent.click(screen.getByRole('button', { name: '流程预设' }));
  fireEvent.click(screen.getByRole('button', { name: '存为预设' }));
  fireEvent.change(screen.getByLabelText('预设名称'), { target: { value: '会话预设' } });
  fireEvent.click(screen.getByRole('button', { name: '保存预设' }));
  await waitFor(() => expect(mock.saveWorkflowPreset).toHaveBeenCalledWith({
    target: { kind: 'new' },
    source: { kind: 'history', name: '会话预设', entries: [{ operation, cardIds: ['output'] }] },
  }));
  await screen.findByRole('option', { name: '会话预设' });
});

it('P4 导出横幅显示目录和文件，切换卡片时只显示一个设置面板', async () => {
  mock.exportCard.mockResolvedValueOnce(ok({ dir: '/export/deck-pdf', files: ['slides.pdf'] }))
    .mockResolvedValueOnce(ok({ dir: '/export/deck-html', files: ['slides.html'] }))
    .mockResolvedValueOnce(ok({ dir: '/export/brand', files: ['tokens.json'] }));
  render(<DesignView />);
  await waitFor(() => expect(screen.getByText('2 张')).toBeTruthy());

  fireEvent.click(screen.getByRole('button', { name: '选中幻灯片' }));
  for (const [button, label, dir, file] of [
    ['导出 PDF', 'PDF 幻灯片', '/export/deck-pdf', 'slides.pdf'],
    ['导出 HTML', 'HTML 幻灯片', '/export/deck-html', 'slides.html'],
  ]) {
    fireEvent.click(screen.getByRole('button', { name: button }));
    await screen.findByText(`已导出 ${label}：${dir}`);
    expect(document.querySelector('.dz-banner.dz-export-result')?.textContent).toContain(file);
  }

  fireEvent.click(screen.getByRole('button', { name: '选中品牌' }));
  expect(screen.queryByRole('button', { name: '导出 PDF' })).toBeNull();
  expect(screen.getAllByRole('button', { name: '导出 Tokens JSON' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '导出 Tokens JSON' }));
  await screen.findByText('已导出 品牌 Tokens JSON：/export/brand');
  expect(document.querySelector('.dz-banner.dz-export-result')?.textContent).toContain('tokens.json');
  fireEvent.click(screen.getByRole('button', { name: '选中幻灯片' }));
  expect(screen.getAllByRole('button', { name: '导出 PDF' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '导出 Tokens JSON' })).toBeNull();
});
