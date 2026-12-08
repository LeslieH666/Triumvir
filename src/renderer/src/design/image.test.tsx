import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { applyPatch } from '@shared/design/patch';
import type { DesignEstimate, DesignProject, ImageCard, ImageComposition } from '@shared/design/types';
import { createDesignMock, emptyDesignProject, installHubMock, type DesignMock } from '../test/hubMock';
import { DesignCtx, type DesignCtxValue, type GenState, type ImageTarget } from './context';
import * as store from './designStore';
import { buildImageOp, GenerateBar } from './GenerateBar';
import { ImageApiPanel } from './ImageApiPanel';
import { ImagePreviewFrame } from './ImagePreviewFrame';
import {
  addAssetLayerPatch,
  moveLayerPatch,
  removeLayerPatch,
  replaceLayerAssetPatch,
  setLayerPatch,
} from './imageOps';
import { LayerPanel } from './LayerPanel';
import { acceptPreviewMessage } from './previewMessages';
import { clearAssetCache } from './assets';

const COMP: ImageComposition = {
  width: 800,
  height: 600,
  layers: [
    { id: 'bg', kind: 'ai', x: 0, y: 0, width: 800, height: 600, opacity: 1, blendMode: 'normal', prompt: '夜空', referenceAssetIds: [] },
    { id: 'photo', kind: 'image', x: 100, y: 100, width: 200, height: 200, opacity: 1, blendMode: 'normal', assetId: 'a1' },
    { id: 'title', kind: 'text', x: 40, y: 400, width: 300, height: 80, opacity: 1, blendMode: 'normal', text: '星河', fontFamily: 'Inter', fontSize: 40, color: '#ffffff' },
  ],
};

const IMG: ImageCard = { id: 'I', kind: 'image', x: 0, y: 0, createdAt: 0, name: '海报 A', composition: COMP, origin: 'diverge' };
const A1 = { id: 'a1', file: 'assets/a1.png', mime: 'image/png' };
const A2 = { id: 'a2', file: 'assets/a2.png', mime: 'image/png' };

function project(): DesignProject {
  return emptyDesignProject({ cards: [IMG], assets: [A1] });
}

let design: DesignMock;
beforeEach(() => {
  design = createDesignMock(project());
  installHubMock({ design } as never);
  store.resetDesignStore();
  clearAssetCache();
  localStorage.clear();
});
afterEach(() => {
  store.resetDesignStore();
  vi.useRealTimers();
});

const open = async (): Promise<void> => {
  await act(async () => {
    await store.openProject('p1');
  });
};
const p = (): DesignProject => store.getDesignState().project!;
const img = (): ImageCard => p().cards[0] as ImageCard;

describe('图层本地调整生成的补丁', () => {
  it('位置取整、不透明度限定 0–1、混合模式、文字；未变化的字段不出补丁', () => {
    const pr = project();
    expect(setLayerPatch(pr, 'I', 'photo', { x: 120.6, y: 100, opacity: 1.7, blendMode: 'multiply' })).toEqual([
      { op: 'replace', path: '/cards/0/composition/layers/1/x', value: 121 },
      { op: 'replace', path: '/cards/0/composition/layers/1/blendMode', value: 'multiply' },
    ]);
    expect(setLayerPatch(pr, 'I', 'photo', { opacity: 0.456 })).toEqual([{ op: 'replace', path: '/cards/0/composition/layers/1/opacity', value: 0.46 }]);
    expect(setLayerPatch(pr, 'I', 'title', { text: '新标题', color: '#FF0000' })).toEqual([
      { op: 'replace', path: '/cards/0/composition/layers/2/text', value: '新标题' },
      { op: 'replace', path: '/cards/0/composition/layers/2/color', value: '#ff0000' },
    ]);
  });

  it('非法值抛错，不生成补丁', () => {
    const pr = project();
    expect(() => setLayerPatch(pr, 'I', 'photo', { width: 0 })).toThrow();
    expect(() => setLayerPatch(pr, 'I', 'photo', { blendMode: 'color-burn' as never })).toThrow();
    expect(() => setLayerPatch(pr, 'I', 'photo', { text: 'x' })).toThrow(); // 只有文字图层能改文字
    expect(() => setLayerPatch(pr, 'I', 'title', { color: 'red' })).toThrow();
    expect(() => setLayerPatch(pr, 'I', 'nope', { x: 1 })).toThrow();
  });

  it('顺序、删除、拖入素材、替换图片：补丁可直接应用到项目', () => {
    const pr = project();
    const moved = applyPatch(pr, moveLayerPatch(pr, 'I', 'bg', 'up'));
    expect((moved.cards[0] as ImageCard).composition.layers.map((l) => l.id)).toEqual(['photo', 'bg', 'title']);
    expect(moveLayerPatch(pr, 'I', 'title', 'up')).toEqual([]); // 已在最上层

    const removed = applyPatch(pr, removeLayerPatch(pr, 'I', 'photo'));
    expect((removed.cards[0] as ImageCard).composition.layers.map((l) => l.id)).toEqual(['bg', 'title']);

    const add = addAssetLayerPatch(pr, 'I', A2, { x: 400, y: 300 });
    expect(add.patch[0]).toEqual({ op: 'add', path: '/assets/-', value: A2 }); // 新资产先登记
    const added = applyPatch(pr, add.patch);
    const layer = (added.cards[0] as ImageCard).composition.layers.at(-1)!;
    expect(layer).toMatchObject({ id: add.layerId, kind: 'image', assetId: 'a2', x: 280, y: 180, width: 240, height: 240, opacity: 1, blendMode: 'normal' });
    expect(addAssetLayerPatch(pr, 'I', A1).patch).toHaveLength(1); // 已登记的资产不重复登记

    // AI 图层没有结果时用 add 写入 resultAssetId
    expect(replaceLayerAssetPatch(pr, 'I', 'bg', A1)).toEqual([{ op: 'add', path: '/cards/0/composition/layers/0/resultAssetId', value: 'a1' }]);
    expect(replaceLayerAssetPatch(pr, 'I', 'photo', A2)).toEqual([
      { op: 'add', path: '/assets/-', value: A2 },
      { op: 'replace', path: '/cards/0/composition/layers/1/assetId', value: 'a2' },
    ]);
    expect(() => replaceLayerAssetPatch(pr, 'I', 'title', A2)).toThrow();
  });

  it('图层面板：调整只回调本地修改；提交后只调用 save，不触发 estimate / generate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await open();
    const Panel = (): React.JSX.Element | null => {
      const [target, setTarget] = useState<ImageTarget | null>({ cardId: 'I', layerId: 'title' });
      const s = store.useDesign();
      if (!s.project) return null;
      const card = s.project.cards[0] as ImageCard;
      return (
        <LayerPanel
          card={card}
          target={target}
          tool="pick"
          onTool={() => undefined}
          onSelectLayer={(layerId) => setTarget({ cardId: 'I', layerId })}
          onChange={(layerId, changes, label, mergeKey) => store.commit(setLayerPatch(store.getDesignState().project!, 'I', layerId, changes), label, { mergeKey })}
          onMove={() => undefined}
          onRemove={() => undefined}
          onReplaceAsset={() => undefined}
          onRedo={() => undefined}
          onInpaint={() => undefined}
          knownAssets={store.knownAssets}
        />
      );
    };
    render(<Panel />);
    // 图层列表从顶到底
    expect(within(screen.getByRole('listbox', { name: '图层' })).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('星河'),
      expect.stringContaining('素材'),
      expect.stringContaining('夜空'),
    ]);
    fireEvent.change(screen.getByLabelText('X'), { target: { value: '60' } });
    fireEvent.blur(screen.getByLabelText('X'));
    fireEvent.change(screen.getByLabelText('不透明度'), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('混合模式'), { target: { value: 'screen' } });
    fireEvent.change(screen.getByLabelText('文字内容'), { target: { value: '银河' } });
    fireEvent.blur(screen.getByLabelText('文字内容'));
    const t = img().composition.layers[2];
    expect(t).toMatchObject({ x: 60, opacity: 0.4, blendMode: 'screen', text: '银河' });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(store.SAVE_DELAY + 10);
    });
    expect(design.save).toHaveBeenCalledTimes(1);
    expect(design.save.mock.calls[0][2]).toEqual([
      { op: 'replace', path: '/cards/0/composition/layers/2/x', value: 60 },
      { op: 'replace', path: '/cards/0/composition/layers/2/opacity', value: 0.4 },
      { op: 'replace', path: '/cards/0/composition/layers/2/blendMode', value: 'screen' },
      { op: 'replace', path: '/cards/0/composition/layers/2/text', value: '银河' },
    ]);
    expect(design.estimate).not.toHaveBeenCalled();
    expect(design.generate).not.toHaveBeenCalled();
  });
});

describe('图层面板的数字显示', () => {
  it('长小数最多显示一位；单纯失焦不提交，修改后按一位小数提交', () => {
    const layer = { ...COMP.layers[2], fontSize: 46.5454545, x: 71.68 } as ImageCard['composition']['layers'][number];
    const card: ImageCard = { ...IMG, composition: { ...COMP, layers: [layer] } };
    const onChange = vi.fn();
    const noop = (): void => undefined;
    render(
      <LayerPanel card={card} target={{ cardId: 'I', layerId: 'title' }} tool="pick" onTool={noop} onSelectLayer={noop} onChange={onChange}
        onMove={noop} onRemove={noop} onReplaceAsset={noop} onRedo={noop} onInpaint={noop} knownAssets={() => []} />,
    );
    const fs = screen.getByLabelText('字号') as HTMLInputElement;
    expect(fs.value).toBe('46.5');
    expect((screen.getByLabelText('X') as HTMLInputElement).value).toBe('71.7');
    fireEvent.blur(fs);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(fs, { target: { value: '30.27' } });
    fireEvent.blur(fs);
    expect(onChange).toHaveBeenCalledWith('title', { fontSize: 30.3 }, '调整字号', undefined);
  });
});

describe('图片生成操作的组装', () => {
  const sub = (agent: 'claude' | 'codex' | 'antigravity', provider: 'anthropic' | 'openai' | 'google') => ({ agent, channel: 'subscription' as const, provider });
  const base = {
    directions: { claude: 'svg-only', codex: 'ai-background', antigravity: 'sketch-to-image' } as const,
    size: '1536x1024' as const,
    imageTarget: null,
  };

  it('发散：每个方向一张；草图精绘需要选中图片卡片和草图 SVG', () => {
    const routes = [sub('claude', 'anthropic'), sub('codex', 'openai')];
    expect(buildImageOp({ ...base, mode: 'diverge', routes, prompt: '  ' })).toEqual({ reason: '先写下图片需求' });
    expect(buildImageOp({ ...base, mode: 'diverge', routes, prompt: '海报', referenceAssetIds: ['a1'] })).toEqual({
      op: {
        kind: 'image-diverge', prompt: '海报', size: { width: 1536, height: 1024 }, referenceAssetIds: ['a1'],
        directions: [{ route: routes[0], mode: 'svg-only' }, { route: routes[1], mode: 'ai-background' }],
      },
    });
    const ag = [sub('antigravity', 'google')];
    expect(buildImageOp({ ...base, mode: 'diverge', routes: ag, prompt: '海报' })).toEqual({ reason: '草图精绘需要先选中一张图片卡片作为草图' });
    expect(buildImageOp({ ...base, mode: 'diverge', routes: ag, prompt: '海报', image: IMG, sketchSvg: '<svg/>' })).toMatchObject({
      op: { directions: [{ route: ag[0], mode: 'sketch-to-image', sketchSvg: '<svg/>' }] },
    });
  });

  it('重做与局部重绘：需要选中图层；重绘还需要框选区域', () => {
    const routes = [sub('codex', 'openai')];
    expect(buildImageOp({ ...base, mode: 'redo', routes, prompt: '换成白天', image: IMG })).toEqual({ reason: '先在图层面板或预览里选中一个图层' });
    expect(buildImageOp({ ...base, mode: 'redo', routes, prompt: '换成白天', image: IMG, imageTarget: { cardId: 'I', layerId: 'bg' } })).toEqual({
      op: { kind: 'image-redo-layer', parentCardId: 'I', layerId: 'bg', description: '换成白天', route: routes[0] },
    });
    expect(buildImageOp({ ...base, mode: 'inpaint', routes, prompt: '加月亮', image: IMG, imageTarget: { cardId: 'I', layerId: 'bg' } })).toEqual({
      reason: '在预览上框选要重绘的区域',
    });
    const region = { x: 10, y: 20, width: 100, height: 50 };
    expect(buildImageOp({ ...base, mode: 'inpaint', routes, prompt: '加月亮', image: IMG, imageTarget: { cardId: 'I', layerId: 'bg', region } })).toEqual({
      op: { kind: 'image-inpaint', parentCardId: 'I', layerId: 'bg', region, description: '加月亮', route: routes[0] },
    });
  });
});

/** GenerateBar 需要 DesignCtx：选中图片卡片、图层 bg、图片媒介 */
function Harness({ gen: initial }: { gen: GenState }): React.JSX.Element {
  const s = store.useDesign();
  const [gen, setGen] = useState<GenState>(initial);
  const [imageTarget, setImageTarget] = useState<ImageTarget | null>({ cardId: 'I', layerId: 'bg' });
  if (!s.project) return <div />;
  const ctx: DesignCtxValue = {
    project: s.project,
    selectedId: 'I',
    select: () => undefined,
    target: null,
    setTarget: () => undefined,
    imageTarget,
    setImageTarget,
    imageTool: 'pick',
    setImageTool: () => undefined,
    gen,
    setGen: (g) => setGen((c) => ({ ...c, ...g })),
  };
  return (
    <DesignCtx.Provider value={ctx}>
      <GenerateBar project={s.project} target={null} />
    </DesignCtx.Provider>
  );
}

const QUOTE: DesignEstimate[] = [
  {
    route: { agent: 'codex', channel: 'api', provider: 'openai', model: 'gpt-image-1' },
    inputTokens: 1200, outputTokens: 0, costUsd: 0.042,
    confirmation: { token: 'tok-1', expiresAt: Date.now() + 60_000 },
  },
];

describe('价格确认：按量付费必须用户确认后才调用 generate', () => {
  const setup = async (): Promise<void> => {
    localStorage.setItem('design.agents', JSON.stringify(['codex']));
    localStorage.setItem('design.channel', JSON.stringify('api'));
    await open();
    render(<Harness gen={{ media: 'image', imageMode: 'redo' }} />);
    fireEvent.change(screen.getByLabelText('修改说明'), { target: { value: '换成白天' } });
  };
  const go = async (): Promise<void> => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '报价并确认' }));
    });
  };

  it('弹窗列出通道、模型和预估美元；取消则不调用 generate', async () => {
    design.estimate.mockResolvedValue({ ok: true, value: QUOTE });
    await setup();
    await go();
    const dialog = await screen.findByRole('dialog', { name: '确认按量付费' });
    // 通过 portal 挂到 body，不受操作坞 transform 影响
    expect(dialog.closest('.dz-gen')).toBeNull();
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(dialog.textContent).toContain('OpenAI · API');
    expect(dialog.textContent).toContain('gpt-image-1');
    expect(dialog.textContent).toContain('$0.042');
    expect(design.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(design.generate).not.toHaveBeenCalled();
  });

  it('确认后才调用 generate，并把报价凭据作为第四个参数提交', async () => {
    design.estimate.mockResolvedValue({ ok: true, value: QUOTE });
    await setup();
    await go();
    await screen.findByRole('dialog');
    expect(design.generate).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /确认付费并发起/ }));
    });
    expect(design.generate).toHaveBeenCalledTimes(1);
    expect(design.generate).toHaveBeenCalledWith(
      'p1',
      { kind: 'image-redo-layer', parentCardId: 'I', layerId: 'bg', description: '换成白天', route: { agent: 'codex', channel: 'api', provider: 'openai' } },
      1,
      'tok-1',
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('凭据失效（PRICE_CONFIRMATION_REQUIRED）：重新报价并要求再次确认', async () => {
    const fresh = [{ ...QUOTE[0], costUsd: 0.05, confirmation: { token: 'tok-2', expiresAt: Date.now() + 60_000 } }];
    design.estimate.mockResolvedValueOnce({ ok: true, value: QUOTE }).mockResolvedValue({ ok: true, value: fresh });
    design.generate.mockResolvedValueOnce({ ok: false, error: { code: 'PRICE_CONFIRMATION_REQUIRED', message: '报价已变化，请重新确认', retryable: true } });
    await setup();
    await go();
    await screen.findByRole('dialog');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /确认付费并发起/ }));
    });
    expect(design.generate).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('报价已变化，请重新确认');
    expect(dialog.textContent).toContain('$0.050');
    expect(store.getDesignState().error).toBeNull(); // 不显示为错误横幅
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /确认付费并发起/ }));
    });
    expect(design.generate).toHaveBeenCalledTimes(2);
    expect(design.generate.mock.calls[1][3]).toBe('tok-2');
  });

  it('报价过期：确认时不调用 generate，先重新报价', async () => {
    design.estimate
      .mockResolvedValueOnce({ ok: true, value: [{ ...QUOTE[0], confirmation: { token: 'old', expiresAt: Date.now() - 1 } }] })
      .mockResolvedValue({ ok: true, value: QUOTE });
    await setup();
    await go();
    await screen.findByRole('dialog');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /确认付费并发起/ }));
    });
    expect(design.generate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog').textContent).toContain('报价已过期');
  });

  it('报价缺少凭据或费用时不弹窗、不调用 generate', async () => {
    design.estimate.mockResolvedValue({ ok: true, value: [{ ...QUOTE[0], confirmation: undefined }] });
    await setup();
    await go();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(design.generate).not.toHaveBeenCalled();
    expect(store.getDesignState().error).toContain('确认凭据');
  });

  it('只走订阅时不弹窗，直接发起', async () => {
    localStorage.setItem('design.agents', JSON.stringify(['codex']));
    await open();
    render(<Harness gen={{ media: 'image', imageMode: 'redo' }} />);
    fireEvent.change(screen.getByLabelText('修改说明'), { target: { value: '换成白天' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '开始生成' }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(design.generate).toHaveBeenCalledWith('p1', expect.objectContaining({ kind: 'image-redo-layer' }), 1);
  });
});

describe('图片预览 iframe 的 postMessage 防伪', () => {
  it('校验消息形状：区域必须是正整数矩形', () => {
    const frame = {} as Window;
    const msg = (data: unknown, source: unknown = frame): MessageEvent => ({ data, source }) as MessageEvent;
    expect(acceptPreviewMessage(msg({ type: 'pick-layer', layerId: 'bg' }), frame)).toEqual({ type: 'pick-layer', layerId: 'bg' });
    expect(acceptPreviewMessage(msg({ type: 'pick-layer', layerId: null }), frame)).toEqual({ type: 'pick-layer', layerId: null });
    expect(acceptPreviewMessage(msg({ type: 'pick-layer', layerId: 3 }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'region', layerId: 'bg', rect: { x: 1, y: 2, width: 3, height: 4 } }), frame)).not.toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'region', layerId: 'bg', rect: { x: 1.5, y: 2, width: 3, height: 4 } }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'region', layerId: 'bg', rect: { x: 1, y: 2, width: 0, height: 4 } }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'export-result', requestId: 'r', format: 'gif', data: 'x' }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ type: 'pick-layer', layerId: 'bg' }, window), frame)).toBeNull();
  });

  it('ImagePreviewFrame：ready 后发送构图与资产；伪造来源的 ready / pick-layer / region 被忽略', () => {
    const onPick = vi.fn();
    const onRegion = vi.fn();
    const assets = { a1: 'data:image/png;base64,AAAA' };
    render(<ImagePreviewFrame composition={COMP} assets={assets} width={400} tool="region" selectedLayerId="bg" onPickLayer={onPick} onRegion={onRegion} />);
    const iframe = document.querySelector('iframe')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    // 构图按 800 宽渲染，缩放到 400
    expect(iframe.style.width).toBe('800px');
    expect(iframe.style.transform).toBe('scale(0.5)');
    const child = iframe.contentWindow!;
    const post = vi.spyOn(child, 'postMessage').mockImplementation(() => undefined);
    const send = (data: unknown, source: MessageEventSource | null): void => {
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source }));
      });
    };
    send({ type: 'ready' }, window);
    send({ type: 'pick-layer', layerId: 'bg' }, window);
    send({ type: 'region', layerId: 'bg', rect: { x: 1, y: 2, width: 30, height: 40 } }, window);
    expect(post).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
    expect(onRegion).not.toHaveBeenCalled();

    send({ type: 'ready' }, child);
    expect(post).toHaveBeenCalledWith(
      { type: 'render-image', composition: COMP, assets, tool: 'region', selectedLayerId: 'bg', region: null },
      '*',
    );
    send({ type: 'pick-layer', layerId: 'photo' }, child);
    expect(onPick).toHaveBeenCalledWith('photo');
    send({ type: 'region', layerId: 'bg', rect: { x: 1, y: 2, width: 30, height: 40 } }, child);
    expect(onRegion).toHaveBeenCalledWith('bg', { x: 1, y: 2, width: 30, height: 40 });
  });
});

describe('生成进度：image-card 事件', () => {
  it('新卡片、连线和当次新增资产写入当前项目与资产库', async () => {
    await open();
    const card: ImageCard = { ...IMG, id: 'N', composition: { ...COMP, layers: [{ ...COMP.layers[0], resultAssetId: 'a9' } as never] } };
    act(() => {
      design.emit({
        taskId: 't1', projectId: 'p1', type: 'image-card', card, edge: { id: 'e1', from: 'I', to: 'N' },
        assets: [{ id: 'a9', file: 'assets/a9.png', mime: 'image/png' }], rev: 2,
      });
    });
    expect(p().cards.map((c) => c.id)).toEqual(['I', 'N']);
    expect(p().edges).toHaveLength(1);
    expect(p().assets.map((a) => a.id)).toEqual(['a1', 'a9']);
    expect(p().rev).toBe(2);
    expect(store.knownAssets().map((a) => a.id)).toEqual(expect.arrayContaining(['a1', 'a9']));
  });
});

describe('设置：图片 API Key', () => {
  it('显示是否已配置，不回显明文；保存新密钥后清空输入，清除传 null', async () => {
    design.listImageApiConfigs.mockResolvedValue({ ok: true, value: [{ provider: 'openai', model: 'gpt-image-1', hasApiKey: true }] });
    render(<ImageApiPanel />);
    const keyInput = (await screen.findByLabelText('OpenAI 图像 API API Key')) as HTMLInputElement;
    expect(keyInput.type).toBe('password');
    expect(keyInput.value).toBe('');
    expect(screen.getAllByText('已配置密钥')).toHaveLength(1);
    expect(screen.getAllByText('未配置')).toHaveLength(1);
    expect((screen.getByLabelText('OpenAI 图像 API 模型') as HTMLInputElement).value).toBe('gpt-image-1');

    // Gemini：填模型和密钥后保存
    fireEvent.change(screen.getByLabelText('Gemini API 模型'), { target: { value: 'gemini-x' } });
    fireEvent.change(screen.getByLabelText('Gemini API API Key'), { target: { value: ' sk-secret ' } });
    const saves = screen.getAllByRole('button', { name: '保存' });
    await act(async () => {
      fireEvent.click(saves[1]);
    });
    expect(design.setImageApiConfig).toHaveBeenLastCalledWith({ provider: 'google', model: 'gemini-x', apiKey: 'sk-secret' });
    await waitFor(() => expect((screen.getByLabelText('Gemini API API Key') as HTMLInputElement).value).toBe(''));
    expect(document.body.textContent).not.toContain('sk-secret');

    // OpenAI：只改模型时不传 apiKey（保留原密钥）；清除传 null
    design.setImageApiConfig.mockResolvedValueOnce({ ok: true, value: { provider: 'openai', model: 'gpt-image-1', hasApiKey: true } });
    await act(async () => {
      fireEvent.click(saves[0]);
    });
    expect(design.setImageApiConfig).toHaveBeenLastCalledWith({ provider: 'openai', model: 'gpt-image-1' });
    design.setImageApiConfig.mockResolvedValueOnce({ ok: true, value: { provider: 'openai', model: 'gpt-image-1', hasApiKey: false } });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: '清除密钥' })[0]);
    });
    expect(design.setImageApiConfig).toHaveBeenLastCalledWith({ provider: 'openai', model: 'gpt-image-1', apiKey: null });
  });

  it('后端未实现时显示错误，不崩溃', async () => {
    design.listImageApiConfigs.mockResolvedValue({ ok: false, error: { code: 'NOT_IMPLEMENTED', message: '图片 API 通道配置尚未实现', retryable: false } });
    render(<ImageApiPanel />);
    expect(await screen.findByText('图片 API 通道配置尚未实现')).toBeTruthy();
  });
});
