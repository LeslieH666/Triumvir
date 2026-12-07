import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { applyPatch } from '@shared/design/patch';
import type { CandidateCard, DesignProject, DesignSpec } from '@shared/design/types';
import financeRaw from '../../../design-runtime/fixtures/finance.json?raw';
import { createDesignMock, emptyDesignProject, installHubMock, type DesignMock } from '../test/hubMock';
import { Inspector } from './Inspector';
import { MixDialog } from './MixDialog';
import { PreviewFrame } from './PreviewFrame';
import { acceptPreviewMessage } from './previewMessages';
import * as store from './designStore';
import { buildOp } from './GenerateBar';
import { removeCardPatch, specPatch } from './ops';

const SPEC = JSON.parse(financeRaw) as DesignSpec;

function candidate(id: string, spec: DesignSpec, over: Partial<CandidateCard> = {}): CandidateCard {
  return { id, kind: 'candidate', x: 0, y: 0, createdAt: 0, spec, origin: 'diverge', annotations: [], ...over };
}

const LIGHT: DesignSpec = {
  ...SPEC,
  name: '浅色简洁',
  tokens: {
    ...SPEC.tokens,
    mode: 'light',
    color: { ...SPEC.tokens.color, bg: '#ffffff', primary: '#ff6600' },
    font: { ...SPEC.tokens.font, baseSize: 15 },
    radius: { sm: 8, md: 16, lg: 24 },
  },
  components: { ...SPEC.components, button: 'pill' },
};

function project(): DesignProject {
  return emptyDesignProject({
    cards: [candidate('A', SPEC), candidate('B', LIGHT, { x: 700 })],
    edges: [],
  });
}

let design: DesignMock;
beforeEach(() => {
  design = createDesignMock(project());
  installHubMock({ design } as never);
  store.resetDesignStore();
});
afterEach(() => {
  store.resetDesignStore();
  vi.useRealTimers();
});

describe('Inspector：本地调整生成的补丁', () => {
  it('换色、字号、圆角、密度、组件风格都生成相对规格的补丁', () => {
    const onPatch = vi.fn();
    render(<Inspector spec={SPEC} onPatch={onPatch} />);

    fireEvent.change(screen.getByLabelText('主色'), { target: { value: '#ff0000' } });
    expect(onPatch).toHaveBeenLastCalledWith([{ op: 'replace', path: '/tokens/color/primary', value: '#ff0000' }], '修改主色', 'color:primary');

    fireEvent.change(screen.getByLabelText('基础字号'), { target: { value: '15' } });
    expect(onPatch).toHaveBeenLastCalledWith([{ op: 'replace', path: '/tokens/font/baseSize', value: 15 }], '调整字号', 'font');

    fireEvent.change(screen.getByLabelText('间距单位'), { target: { value: '6' } });
    expect(onPatch).toHaveBeenLastCalledWith([{ op: 'replace', path: '/tokens/space/unit', value: 6 }], '调整间距', 'space');

    // 圆角：sm / lg 按比例跟随 md（4/8/12 → 8/16/24）
    fireEvent.change(screen.getByLabelText('圆角'), { target: { value: '16' } });
    expect(onPatch).toHaveBeenLastCalledWith([{ op: 'replace', path: '/tokens/radius', value: { sm: 8, md: 16, lg: 24 } }], '调整圆角', 'radius');

    fireEvent.click(screen.getByRole('tab', { name: '宽松' }));
    expect(onPatch).toHaveBeenLastCalledWith([{ op: 'replace', path: '/tokens/density', value: 'comfortable' }], '调整密度', undefined);

    fireEvent.click(screen.getByRole('tab', { name: '胶囊' }));
    expect(onPatch).toHaveBeenLastCalledWith([{ op: 'replace', path: '/components/button', value: 'pill' }], '修改按钮风格', undefined);
  });

  it('非法值不生成补丁，改为报错', () => {
    const onPatch = vi.fn();
    const onError = vi.fn();
    const spec = { ...SPEC, tokens: { ...SPEC.tokens, font: { ...SPEC.tokens.font, baseSize: 13 } } };
    render(<Inspector spec={spec} onPatch={onPatch} onError={onError} />);
    // range 控件本身限制在 12–18，这里直接构造一个越界值
    const slider = screen.getByLabelText('基础字号') as HTMLInputElement;
    slider.max = '40';
    fireEvent.change(slider, { target: { value: '30' } });
    expect(onPatch).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
  });

  it('项目级补丁：前缀为卡片规格路径，应用后只改目标卡片', () => {
    const p = project();
    const patch = specPatch(p, 'B', [{ op: 'replace', path: '/tokens/color/primary', value: '#000000' }]);
    expect(patch).toEqual([{ op: 'replace', path: '/cards/1/spec/tokens/color/primary', value: '#000000' }]);
    const next = applyPatch(p, patch);
    expect((next.cards[1] as CandidateCard).spec.tokens.color.primary).toBe('#000000');
    expect((next.cards[0] as CandidateCard).spec.tokens.color.primary).toBe(SPEC.tokens.color.primary);
  });
});

describe('MixDialog：混搭生成的补丁', () => {
  it('配色取 B，其余保持底稿 A：新卡片 origin=mix，并为底稿和来源各连一条线', () => {
    const p = project();
    const onApply = vi.fn();
    render(<MixDialog project={p} baseCardId="A" onApply={onApply} onClose={() => undefined} />);
    const apply = screen.getByRole('button', { name: '生成混搭卡片' }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('配色'), { target: { value: 'B' } });
    fireEvent.click(apply);

    const [patch, cardId] = onApply.mock.calls[0];
    expect(patch).toHaveLength(3);
    expect(patch[0]).toMatchObject({ op: 'add', path: '/cards/-', value: { id: cardId, kind: 'candidate', origin: 'mix', annotations: [] } });
    const spec = patch[0].value.spec as DesignSpec;
    expect(spec.tokens.color).toEqual(LIGHT.tokens.color);
    expect(spec.tokens.mode).toBe('light');
    expect(spec.tokens.font).toEqual(SPEC.tokens.font); // 未选的部分保持底稿
    expect(spec.tokens.radius).toEqual(SPEC.tokens.radius);
    expect(spec.components).toEqual(SPEC.components);
    expect(spec.pages).toEqual(SPEC.pages);
    expect(spec.name).toBe('深色专业终端 × 浅色简洁');
    expect(patch[1]).toMatchObject({ op: 'add', path: '/edges/-', value: { from: 'A', to: cardId, label: '底稿' } });
    expect(patch[2]).toMatchObject({ op: 'add', path: '/edges/-', value: { from: 'B', to: cardId, label: '配色 ← 浅色简洁' } });
    // 补丁可直接应用到项目
    const next = applyPatch(p, patch);
    expect(next.cards).toHaveLength(3);
    expect(next.edges).toHaveLength(2);
  });

  it('同一来源提供多个部分时合并为一条线', () => {
    const onApply = vi.fn();
    render(<MixDialog project={project()} baseCardId="A" onApply={onApply} onClose={() => undefined} />);
    fireEvent.change(screen.getByLabelText('字体'), { target: { value: 'B' } });
    fireEvent.change(screen.getByLabelText('形状'), { target: { value: 'B' } });
    fireEvent.click(screen.getByRole('button', { name: '生成混搭卡片' }));
    const [patch] = onApply.mock.calls[0];
    expect(patch).toHaveLength(3);
    expect(patch[2].value.label).toBe('字体、形状 ← 浅色简洁');
    expect(patch[0].value.spec.tokens.radius).toEqual(LIGHT.tokens.radius);
    expect(patch[0].value.spec.tokens.color).toEqual(SPEC.tokens.color);
  });
});

describe('预览 iframe 的 postMessage 防伪', () => {
  it('只接受来源为本 iframe 的合法消息', () => {
    const frame = {} as Window;
    const msg = (data: unknown, source: unknown): MessageEvent => ({ data, source }) as MessageEvent;
    expect(acceptPreviewMessage(msg({ type: 'ready' }, frame), frame)).toEqual({ type: 'ready' });
    expect(acceptPreviewMessage(msg({ type: 'ready' }, window), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'ready' }, null), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'ready' }, frame), null)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'pick', path: '/cards/0', rect: { x: 0, y: 0, w: 1, h: 1 } }, frame), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'pick', path: '/pages/0/blocks/1', rect: { x: 0, y: 0, w: 1 } }, frame), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'eval', code: 'x' }, frame), frame)).toBeNull();
  });

  it('PreviewFrame：iframe 只开 allow-scripts；ready 后才发送规格；伪造来源的 pick 被忽略', () => {
    const onPick = vi.fn();
    render(<PreviewFrame spec={SPEC} width={640} onPick={onPick} pickable />);
    const iframe = document.querySelector('iframe')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('src')).toMatch(/preview\.html$/);
    const child = iframe.contentWindow!;
    const post = vi.spyOn(child, 'postMessage').mockImplementation(() => undefined);
    const send = (data: unknown, source: MessageEventSource | null): void => {
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source }));
      });
    };

    // 伪造来源（主窗口自己）：ready 与 pick 都不处理
    send({ type: 'ready' }, window);
    expect(post).not.toHaveBeenCalled();
    send({ type: 'pick', path: '/pages/0/blocks/1', rect: { x: 100, y: 200, w: 300, h: 50 } }, window);
    expect(onPick).not.toHaveBeenCalled();

    // 真正的 iframe
    send({ type: 'ready' }, child);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'render', spec: SPEC, pickable: true }), '*');
    send({ type: 'pick', path: '/pages/0/blocks/1', rect: { x: 100, y: 200, w: 300, h: 50 } }, child);
    // 坐标按 640/1280 缩放
    expect(onPick).toHaveBeenCalledWith('/pages/0/blocks/1', { x: 50, y: 100, w: 150, h: 25 });
  });
});

describe('designStore：本地修改、撤销重做与持久化', () => {
  const open = async (): Promise<void> => {
    await act(async () => {
      await store.openProject('p1');
    });
  };
  const p = (): DesignProject => store.getDesignState().project!;
  const primary = (i: number): string => (p().cards[i] as CandidateCard).spec.tokens.color.primary;

  it('本地调整只调用 save，不触发 generate / estimate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await open();
    render(<Inspector spec={(p().cards[0] as CandidateCard).spec} onPatch={(patch, label) => store.commit(specPatch(p(), 'A', patch), label)} />);
    fireEvent.change(screen.getByLabelText('主色'), { target: { value: '#123456' } });
    fireEvent.click(screen.getByRole('tab', { name: '紧凑' }));
    expect(primary(0)).toBe('#123456'); // 立即在本地生效
    expect(design.save).not.toHaveBeenCalled(); // 防抖
    await act(async () => {
      await vi.advanceTimersByTimeAsync(store.SAVE_DELAY + 10);
    });
    expect(design.save).toHaveBeenCalledTimes(1);
    expect(design.save).toHaveBeenCalledWith('p1', 1, [
      { op: 'replace', path: '/cards/0/spec/tokens/color/primary', value: '#123456' },
      { op: 'replace', path: '/cards/0/spec/tokens/density', value: 'compact' },
    ]);
    expect(p().rev).toBe(2);
    expect(design.generate).not.toHaveBeenCalled();
    expect(design.estimate).not.toHaveBeenCalled();
  });

  it('撤销与重做（逆补丁栈），连续同类调整合并为一步', async () => {
    await open();
    store.commit(specPatch(p(), 'A', [{ op: 'replace', path: '/tokens/color/primary', value: '#111111' }]), '换色', { mergeKey: 'A:color' });
    store.commit(specPatch(p(), 'A', [{ op: 'replace', path: '/tokens/color/primary', value: '#222222' }]), '换色', { mergeKey: 'A:color' });
    store.commit(removeCardPatch(p(), 'B'), '删除卡片');
    expect(store.getDesignState().undo).toHaveLength(2);
    expect(p().cards).toHaveLength(1);

    act(() => store.undo());
    expect(p().cards).toHaveLength(2);
    act(() => store.undo());
    expect(primary(0)).toBe(SPEC.tokens.color.primary);
    act(() => store.redo());
    expect(primary(0)).toBe('#222222');
    expect(store.getDesignState().redo).toHaveLength(1);
    // 新的修改清空重做栈
    store.commit(specPatch(p(), 'A', [{ op: 'replace', path: '/tokens/density', value: 'regular' }]), '密度');
    expect(store.getDesignState().redo).toHaveLength(0);
    await act(() => store.flush());
    expect(design.save).toHaveBeenCalledTimes(1);
  });

  it('CONFLICT：重新 open 后把本地修改重放到最新项目上再提交', async () => {
    await open();
    // 服务端在此期间写入了生成的新卡片
    const server = applyPatch(project(), [{ op: 'add', path: '/cards/-', value: candidate('C', SPEC) }]);
    design.open.mockResolvedValueOnce({ ok: true, value: { ...server, rev: 5 } });
    design.save.mockResolvedValueOnce({ ok: false, error: { code: 'CONFLICT', message: '冲突', retryable: true } });
    design.save.mockResolvedValueOnce({ ok: true, value: { rev: 6 } });

    store.commit(specPatch(p(), 'A', [{ op: 'replace', path: '/tokens/color/primary', value: '#abcdef' }]), '换色');
    await act(() => store.flush());

    expect(design.save).toHaveBeenCalledTimes(2);
    expect(design.save.mock.calls[1][1]).toBe(5);
    expect(p().rev).toBe(6);
    expect(p().cards.map((c) => c.id)).toEqual(['A', 'B', 'C']);
    expect(primary(0)).toBe('#abcdef');
  });

  it('生成进度：新卡片与连线追加到当前项目', async () => {
    await open();
    await act(async () => {
      await store.generate({ kind: 'diverge', routes: [{ agent: 'claude', channel: 'subscription', provider: 'anthropic' }] });
    });
    act(() => {
      design.emit({ taskId: 't1', projectId: 'p1', type: 'card', card: candidate('N', SPEC), edge: { id: 'e1', from: 'A', to: 'N' }, rev: 2 });
      design.emit({ taskId: 't1', projectId: 'p1', type: 'done' });
    });
    expect(p().cards.map((c) => c.id)).toEqual(['A', 'B', 'N']);
    expect(p().edges).toHaveLength(1);
    expect(p().rev).toBe(2);
    expect(store.getDesignState().tasks.t1).toMatchObject({ status: 'done', cards: 1 });
  });
});

describe('GenerateBar：组装生成操作', () => {
  const routes = [{ agent: 'claude' as const, channel: 'subscription' as const, provider: 'anthropic' as const }];
  it('发散需要简报；收敛只发送点选的区块与相关批注', () => {
    const p = project();
    expect(buildOp('diverge', routes, p, undefined, null, 3, undefined)).toEqual({ reason: '先整理简报' });
    const card = candidate('A', SPEC, {
      annotations: [
        { id: 'n1', path: '/pages/0/blocks/1', text: '更醒目', createdAt: 0 },
        { id: 'n2', path: '/pages/0/blocks/2', text: '换成柱状', createdAt: 0 },
        { id: 'n3', path: '/pages/0/blocks/1', text: '已处理', createdAt: 0, resolved: true },
      ],
    });
    const r = buildOp('refine', routes, p, card, { cardId: 'A', path: '/pages/0/blocks/1' }, 2, undefined);
    expect(r).toEqual({ op: { kind: 'refine', parentCardId: 'A', path: '/pages/0/blocks/1', annotationIds: ['n1'], variants: 2, routes } });
    expect(buildOp('refine', [], p, card, null, 2, undefined)).toEqual({ reason: '至少选择一个 Agent' });
  });
});
