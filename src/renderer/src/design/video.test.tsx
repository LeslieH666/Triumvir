import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { applyPatch } from '@shared/design/patch';
import type { DesignEstimate, DesignProject, VideoCard, VideoShot } from '@shared/design/types';
import { createDesignMock, emptyDesignProject, installHubMock, type DesignMock } from '../test/hubMock';
import { DesignCtx, type DesignCtxValue, type GenState, type VideoTarget } from './context';
import * as store from './designStore';
import { buildVideoOp, GenerateBar } from './GenerateBar';
import { acceptPreviewMessage } from './previewMessages';
import { clearAssetCache } from './assets';
import { ImageApiPanel } from './ImageApiPanel';
import { GEMINI_VIDEO_ROUTE, TimelinePanel, useGeminiKey } from './TimelinePanel';
import { VideoPreviewFrame } from './VideoPreviewFrame';
import {
  addSubtitlePatch,
  moveShotPatch,
  removeOverlayPatch,
  rebasedVideoArtifactRemovals,
  setOverlayPatch,
  setShotDurationPatch,
  setTransitionPatch,
  timelineLayout,
} from './videoOps';

const HASH = 'a'.repeat(64);
const art = (assetId: string) => ({ assetId, sourceHash: HASH });

const S1: VideoShot = {
  id: 's1', name: '开场', kind: 'code', durationFrames: 90, html: '<div>星河</div>', css: '',
  poster: art('p1'), clip: art('c1'),
  transitionToNext: { kind: 'crossfade', durationFrames: 15 },
  overlays: [
    { id: 'o1', kind: 'subtitle', x: 128, y: 600, width: 1024, height: 80, startFrame: 0, endFrame: 60, text: '你好', fontSize: 36, color: '#ffffff' },
    { id: 'o2', kind: 'subtitle', x: 128, y: 600, width: 1024, height: 80, startFrame: 70, endFrame: 90, text: '再见', fontSize: 36, color: '#ffffff' },
  ],
};
const S2: VideoShot = { id: 's2', name: '城市', kind: 'ai', durationFrames: 120, prompt: '城市夜景航拍', referenceAssetIds: [], overlays: [] };
const S3: VideoShot = { id: 's3', name: '结尾', kind: 'code', durationFrames: 60, html: '<div>Logo</div>', css: '', overlays: [], clip: art('c3') };

const VID: VideoCard = {
  id: 'V', kind: 'video', x: 0, y: 0, createdAt: 0, name: '发布短片', origin: 'diverge',
  timeline: { aspectRatio: '16:9', fps: 30, shots: [S1, S2, S3] },
  composition: art('film'),
};
const ASSETS = [
  { id: 'p1', file: 'assets/p1.png', mime: 'image/png' },
  { id: 'c1', file: 'assets/c1.mp4', mime: 'video/mp4' },
  { id: 'c3', file: 'assets/c3.mp4', mime: 'video/mp4' },
  { id: 'film', file: 'assets/film.mp4', mime: 'video/mp4' },
];

const project = (): DesignProject => emptyDesignProject({ cards: [VID], assets: ASSETS });
const vid = (p: DesignProject): VideoCard => p.cards[0] as VideoCard;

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

describe('时间轴本地调整生成的补丁', () => {
  it('布局：下一镜头起点 = 起点 + 时长 − 出转场重叠', () => {
    expect(timelineLayout(VID.timeline)).toEqual({ starts: [0, 75, 195], total: 255 });
  });

  it('改时长：截断 / 删除越界字幕，移除该镜头的静帧、clip 和整片', () => {
    const p = project();
    expect(setShotDurationPatch(p, 'V', 's1', 65)).toEqual([
      { op: 'remove', path: '/cards/0/timeline/shots/0/overlays/1' },
      { op: 'replace', path: '/cards/0/timeline/shots/0/durationFrames', value: 65 },
      { op: 'remove', path: '/cards/0/timeline/shots/0/poster' },
      { op: 'remove', path: '/cards/0/timeline/shots/0/clip' },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
    expect(setShotDurationPatch(p, 'V', 's1', 45)[0]).toEqual({ op: 'replace', path: '/cards/0/timeline/shots/0/overlays/0/endFrame', value: 45 });
    const next = vid(applyPatch(p, setShotDurationPatch(p, 'V', 's1', 45)));
    expect(next.composition).toBeUndefined();
    expect(next.timeline.shots[0]).not.toHaveProperty('clip');
    expect(next.timeline.shots[2].clip).toEqual(art('c3')); // 其他镜头的产物保留
    expect(next.timeline.shots[0].overlays.map((o) => [o.id, o.endFrame])).toEqual([['o1', 45]]);
    // 合法范围：AI 3–15 整秒；代码 1–450 帧；转场重叠必须小于时长
    expect(() => setShotDurationPatch(p, 'V', 's2', 100)).toThrow('3–15 整秒');
    expect(setShotDurationPatch(p, 'V', 's2', 150)).toContainEqual({ op: 'replace', path: '/cards/0/timeline/shots/1/durationFrames', value: 150 });
    expect(() => setShotDurationPatch(p, 'V', 's1', 451)).toThrow();
    expect(() => setShotDurationPatch(p, 'V', 's1', 15)).toThrow('转场');
    expect(setShotDurationPatch(p, 'V', 's1', 90)).toEqual([]);
  });

  it('移动顺序：只移除整片；移到末尾的镜头去掉淡化', () => {
    const p = project();
    const patch = moveShotPatch(p, 'V', 's1', 2);
    expect(patch).toEqual([
      { op: 'remove', path: '/cards/0/timeline/shots/0' },
      { op: 'add', path: '/cards/0/timeline/shots/2', value: S1 },
      { op: 'remove', path: '/cards/0/timeline/shots/2/transitionToNext' },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
    const next = vid(applyPatch(p, patch));
    expect(next.timeline.shots.map((s) => s.id)).toEqual(['s2', 's3', 's1']);
    expect(next.timeline.shots[2].clip).toEqual(art('c1')); // 镜头产物不失效
    expect(next.composition).toBeUndefined();
    expect(moveShotPatch(p, 'V', 's1', 0)).toEqual([]);
  });

  it('转场：硬切移除字段，淡化 1–60 帧且重叠之和小于两侧镜头长度', () => {
    const p = project();
    expect(setTransitionPatch(p, 'V', 's1', { kind: 'cut' })).toEqual([
      { op: 'remove', path: '/cards/0/timeline/shots/0/transitionToNext' },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
    expect(setTransitionPatch(p, 'V', 's2', { kind: 'crossfade', durationFrames: 30 })).toEqual([
      { op: 'add', path: '/cards/0/timeline/shots/1/transitionToNext', value: { kind: 'crossfade', durationFrames: 30 } },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
    expect(() => setTransitionPatch(p, 'V', 's3', { kind: 'crossfade', durationFrames: 10 })).toThrow('最后一个镜头');
    expect(() => setTransitionPatch(p, 'V', 's2', { kind: 'crossfade', durationFrames: 60 })).toThrow('下一镜头');
    expect(() => setTransitionPatch(p, 'V', 's1', { kind: 'crossfade', durationFrames: 61 })).toThrow();
  });

  it('字幕：添加 / 修改 / 删除，只移除整片；非法区间与空文字抛错', () => {
    const p = project();
    const add = addSubtitlePatch(p, 'V', 's3', 30);
    expect(add.patch).toEqual([
      {
        op: 'add',
        path: '/cards/0/timeline/shots/2/overlays/-',
        value: { id: add.overlayId, kind: 'subtitle', x: 128, y: 600, width: 1024, height: 80, startFrame: 30, endFrame: 60, text: '新字幕', fontSize: 36, color: '#ffffff', align: 'center' },
      },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
    expect(vid(applyPatch(p, add.patch)).timeline.shots[2].clip).toEqual(art('c3'));
    expect(setOverlayPatch(p, 'V', 's1', 'o1', { text: ' 大家好 ', endFrame: 50 })).toEqual([
      { op: 'replace', path: '/cards/0/timeline/shots/0/overlays/0/text', value: '大家好' },
      { op: 'replace', path: '/cards/0/timeline/shots/0/overlays/0/endFrame', value: 50 },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
    expect(setOverlayPatch(p, 'V', 's1', 'o1', { text: '你好' })).toEqual([]);
    expect(() => setOverlayPatch(p, 'V', 's1', 'o1', { text: '  ' })).toThrow();
    expect(() => setOverlayPatch(p, 'V', 's1', 'o1', { startFrame: 60 })).toThrow();
    expect(() => setOverlayPatch(p, 'V', 's1', 'o1', { endFrame: 91 })).toThrow();
    expect(removeOverlayPatch(p, 'V', 's1', 'o2')).toEqual([
      { op: 'remove', path: '/cards/0/timeline/shots/0/overlays/1' },
      { op: 'remove', path: '/cards/0/composition' },
    ]);
  });
});

/** 时间轴面板接到真实 store：本地修改走 commit，生成走 useGenerateWithPrice */
function Panel({ shotId = 's2', openApiSettings }: { shotId?: string; openApiSettings?: () => void }): React.JSX.Element | null {
  const s = store.useDesign();
  const [target, setTarget] = useState<VideoTarget | null>({ cardId: 'V', shotId });
  if (!s.project) return null;
  return (
    <TimelinePanel
      project={s.project}
      card={vid(s.project)}
      target={target}
      onSelectShot={(id) => setTarget({ cardId: 'V', shotId: id })}
      onCommit={(f, label) => store.commit(f(), label)}
      onRedoShot={() => undefined}
      onExport={() => undefined}
      {...(openApiSettings ? { openApiSettings } : {})}
    />
  );
}

const QUOTE: DesignEstimate[] = [
  { route: GEMINI_VIDEO_ROUTE, inputTokens: 0, outputTokens: 0, costUsd: 0.6, confirmation: { token: 'vtok', expiresAt: Date.now() + 60_000 } },
];
const withKey = (): void => {
  design.listImageApiConfigs.mockResolvedValue({ ok: true, value: [{ provider: 'google', model: 'gemini-nano-banana-2.1', hasApiKey: true }] });
};

describe('时间轴面板', () => {
  it('醒目提示 AI 视频只能走 API 按量付费', async () => {
    await open();
    render(<Panel />);
    expect(screen.getAllByText('AI 视频只能走 API 按量付费').length).toBeGreaterThan(0);
  });

  it('本地调整时长、顺序、字幕：只调用 save，不调用 estimate / generate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await open();
    render(<Panel shotId="s1" />);
    const dur = screen.getByLabelText('时长');
    fireEvent.change(dur, { target: { value: '2.5' } });
    fireEvent.blur(dur);
    expect(vid(store.getDesignState().project!).timeline.shots[0].durationFrames).toBe(75);
    fireEvent.click(within(screen.getByRole('list', { name: '镜头' })).getAllByRole('button', { name: '下移镜头' })[0]);
    expect(vid(store.getDesignState().project!).timeline.shots.map((s) => s.id)).toEqual(['s2', 's1', 's3']);
    const text = screen.getAllByLabelText('字幕内容')[0];
    fireEvent.change(text, { target: { value: '大家好' } });
    fireEvent.blur(text);
    expect(vid(store.getDesignState().project!).timeline.shots[1].overlays[0]).toMatchObject({ text: '大家好' });
    fireEvent.click(screen.getByRole('button', { name: '添加字幕' }));
    expect(vid(store.getDesignState().project!).timeline.shots[1].overlays).toHaveLength(3); // 原 2 条（第 2 条被截断到 75 帧）+ 新增
    await act(async () => {
      await vi.advanceTimersByTimeAsync(store.SAVE_DELAY + 10);
    });
    expect(design.save).toHaveBeenCalledTimes(1);
    expect(design.estimate).not.toHaveBeenCalled();
    expect(design.generate).not.toHaveBeenCalled();
  });

  it('AI 镜头没有 Key：显示占位与「去设置」，渲染按钮不可用，不调用 estimate / generate', async () => {
    await open();
    const openApiSettings = vi.fn();
    render(<Panel openApiSettings={openApiSettings} />);
    const go = await screen.findByRole('button', { name: '去设置' });
    fireEvent.click(go);
    expect(openApiSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /渲染（付费）/ })).toHaveProperty('disabled', true);
    expect(design.estimate).not.toHaveBeenCalled();
    expect(design.generate).not.toHaveBeenCalled();
  });

  it('AI 镜头有 Key：先报价弹窗，未确认（取消）时不调用 generate', async () => {
    withKey();
    design.estimate.mockResolvedValue({ ok: true, value: QUOTE });
    await open();
    render(<Panel />);
    const btn = await screen.findByRole('button', { name: /渲染（付费）/ });
    await vi.waitFor(() => expect(btn).toHaveProperty('disabled', false));
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(design.estimate).toHaveBeenCalledWith('p1', { kind: 'video-render-shot', cardId: 'V', shotId: 's2', route: GEMINI_VIDEO_ROUTE });
    const dialog = await screen.findByRole('dialog', { name: '确认按量付费' });
    expect(dialog.textContent).toContain('Google · API');
    expect(dialog.textContent).toContain('gemini-omni-1.2-flash');
    expect(dialog.textContent).toContain('$0.600');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(design.generate).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /渲染（付费）/ }));
    });
    await screen.findByRole('dialog');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /确认付费并发起/ }));
    });
    expect(design.generate).toHaveBeenCalledTimes(1);
    expect(design.generate).toHaveBeenCalledWith('p1', { kind: 'video-render-shot', cardId: 'V', shotId: 's2', route: GEMINI_VIDEO_ROUTE }, 1, 'vtok');
  });

  it('代码镜头本地渲染、整片合成：不带 route，不报价、不弹窗', async () => {
    await open();
    render(<Panel shotId="s3" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重新渲染' }));
    });
    expect(design.estimate).not.toHaveBeenCalled();
    expect(design.generate).toHaveBeenLastCalledWith('p1', { kind: 'video-render-shot', cardId: 'V', shotId: 's3' }, 1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重新合成' }));
    });
    expect(design.generate).toHaveBeenLastCalledWith('p1', { kind: 'video-compose', cardId: 'V' }, 1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('合成进度来自 video-progress 事件；video-card 按 ID 替换卡片', async () => {
    design.generate.mockResolvedValue({ ok: true, value: { taskId: 'tc' } });
    await open();
    render(<Panel shotId="s3" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重新合成' }));
    });
    act(() => design.emit({ taskId: 'tc', projectId: 'p1', type: 'video-progress', phase: 'compose', cardId: 'V', progress: { completed: 51, total: 255, unit: 'frame' } }));
    expect(screen.getByRole('progressbar', { name: '合成进度' }).textContent).toContain('合成 20%');
    const updated: VideoCard = { ...VID, name: '发布短片 v2', composition: art('film2') };
    act(() => design.emit({ taskId: 'tc', projectId: 'p1', type: 'video-card', card: updated, assets: [{ id: 'film2', file: 'assets/film2.mp4', mime: 'video/mp4' }], rev: 2 }));
    act(() => design.emit({ taskId: 'tc', projectId: 'p1', type: 'done' }));
    const p = store.getDesignState().project!;
    expect(p.cards).toHaveLength(1);
    expect(vid(p).name).toBe('发布短片 v2');
    expect(p.assets.some((a) => a.id === 'film2')).toBe(true);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

describe('操作坞：视频媒介', () => {
  const routes = [{ agent: 'claude' as const, channel: 'api' as const, provider: 'anthropic' as const }];
  it('分镜发散与重做镜头只走订阅通道', () => {
    expect(buildVideoOp({ mode: 'diverge', routes, prompt: ' ', aspect: '16:9', videoTarget: null })).toEqual({ reason: '先写下视频需求' });
    expect(buildVideoOp({ mode: 'diverge', routes, prompt: '发布短片', aspect: '9:16', videoTarget: null })).toEqual({
      op: { kind: 'video-diverge', prompt: '发布短片', format: { aspectRatio: '9:16', fps: 30 }, routes: [{ ...routes[0], channel: 'subscription' }] },
    });
    expect(buildVideoOp({ mode: 'redo', routes, prompt: '更快', aspect: '16:9', video: VID, videoTarget: null })).toEqual({ reason: '先在分镜或时间轴里选中一个镜头' });
    expect(buildVideoOp({ mode: 'redo', routes, prompt: '更快', aspect: '16:9', video: VID, videoTarget: { cardId: 'V', shotId: 's3' } })).toEqual({
      op: { kind: 'video-redo-shot', cardId: 'V', shotId: 's3', description: '更快', route: { ...routes[0], channel: 'subscription' } },
    });
  });

  it('选择「视频」后显示付费提示；即使记住的通道是 API，分镜也直接用订阅发起', async () => {
    localStorage.setItem('design.agents', JSON.stringify(['codex']));
    localStorage.setItem('design.channel', JSON.stringify('api'));
    await open();
    const Harness = (): React.JSX.Element | null => {
      const s = store.useDesign();
      const [gen, setGen] = useState<GenState>({ media: 'ui', imageMode: 'diverge' });
      if (!s.project) return null;
      const ctx: DesignCtxValue = {
        project: s.project, selectedId: null, select: () => undefined, target: null, setTarget: () => undefined,
        imageTarget: null, setImageTarget: () => undefined, imageTool: 'pick', setImageTool: () => undefined,
        gen, setGen: (g) => setGen((c) => ({ ...c, ...g })), videoTarget: null, setVideoTarget: () => undefined,
      };
      return (
        <DesignCtx.Provider value={ctx}>
          <GenerateBar project={s.project} target={null} />
        </DesignCtx.Provider>
      );
    };
    render(<Harness />);
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    expect(screen.getByRole('note').textContent).toContain('AI 视频只能走 API 按量付费');
    fireEvent.change(screen.getByLabelText('视频需求'), { target: { value: '新品短片' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '开始生成' }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(design.generate).toHaveBeenCalledWith(
      'p1',
      { kind: 'video-diverge', prompt: '新品短片', format: { aspectRatio: '16:9', fps: 30 }, routes: [{ agent: 'codex', channel: 'subscription', provider: 'openai' }] },
      1,
    );
  });
});

describe('视频预览 iframe 的 postMessage 防伪', () => {
  it('校验 video-frame 形状', () => {
    const frame = {} as Window;
    const msg = (data: unknown, source: unknown = frame): MessageEvent => ({ data, source }) as MessageEvent;
    const ok = { type: 'video-frame', shotId: 's1', frame: 3, frames: 90, playing: false };
    expect(acceptPreviewMessage(msg(ok), frame)).toEqual(ok);
    expect(acceptPreviewMessage(msg({ ...ok, frame: 1.5 }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ ...ok, frames: 0 }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg({ ...ok, playing: 'yes' }), frame)).toBeNull();
    expect(acceptPreviewMessage(msg(ok, window), frame)).toBeNull();
  });

  it('VideoPreviewFrame：ready 后发送 render-video；伪造来源的 ready / video-frame 被忽略；播放时不重发帧号', () => {
    const onFrame = vi.fn();
    const assets = { p1: 'data:image/png;base64,AAAA' };
    const { rerender } = render(<VideoPreviewFrame format={VID.timeline} shot={S1} assets={assets} width={320} frame={12} onFrame={onFrame} />);
    const iframe = document.querySelector('iframe')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.style.width).toBe('1280px');
    expect(iframe.style.transform).toBe('scale(0.25)');
    const child = iframe.contentWindow!;
    const post = vi.spyOn(child, 'postMessage').mockImplementation(() => undefined);
    const send = (data: unknown, source: MessageEventSource | null): void => {
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source }));
      });
    };
    send({ type: 'ready' }, window);
    send({ type: 'video-frame', shotId: 's1', frame: 5, frames: 90, playing: true }, window);
    expect(post).not.toHaveBeenCalled();
    expect(onFrame).not.toHaveBeenCalled();

    send({ type: 'ready' }, child);
    expect(post).toHaveBeenLastCalledWith(
      { type: 'render-video', format: { aspectRatio: '16:9', fps: 30 }, shot: S1, assets, frame: 12, playing: false, overlays: true },
      '*',
    );
    send({ type: 'video-frame', shotId: 's1', frame: 13, frames: 90, playing: true }, child);
    expect(onFrame).toHaveBeenCalledWith(13, true);
    send({ type: 'video-frame', shotId: 'other', frame: 1, frames: 90, playing: true }, child);
    expect(onFrame).toHaveBeenCalledTimes(1);

    rerender(<VideoPreviewFrame format={VID.timeline} shot={S1} assets={assets} width={320} frame={12} playing onFrame={onFrame} />);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][0]).toMatchObject({ playing: true, frame: 12 });
    rerender(<VideoPreviewFrame format={VID.timeline} shot={S1} assets={assets} width={320} frame={20} playing onFrame={onFrame} />);
    expect(post).toHaveBeenCalledTimes(2); // 播放中帧号变化不重发
  });
});

it('同一窗口保存和清除 Gemini Key 后，时间轴状态主动刷新', async () => {
  const config = { provider: 'google' as const, model: 'gemini-nano-banana-2.1', hasApiKey: false };
  design.listImageApiConfigs.mockImplementation(async () => ({ ok: true, value: [{ ...config }] }));
  design.setImageApiConfig.mockImplementation(async ({ apiKey }) => {
    config.hasApiKey = Boolean(apiKey);
    return { ok: true, value: { ...config } };
  });
  function Status() {
    return <output data-testid="gemini-configured">{String(useGeminiKey())}</output>;
  }
  render(<><Status /><ImageApiPanel /></>);
  const input = await screen.findByLabelText('Gemini API API Key');
  expect(screen.getByTestId('gemini-configured').textContent).toBe('false');
  const section = input.closest('section') ?? input.closest('.ui-section');
  expect(section).not.toBeNull();
  fireEvent.change(input, { target: { value: 'fixture' } });
  await act(async () => fireEvent.click(within(section as HTMLElement).getByRole('button', { name: '保存' })));
  expect(screen.getByTestId('gemini-configured').textContent).toBe('true');
  await act(async () => fireEvent.click(within(section as HTMLElement).getByRole('button', { name: '清除密钥' })));
  expect(screen.getByTestId('gemini-configured').textContent).toBe('false');
});

it('重放本地时长修改时，删除服务端刚生成的过期静帧', () => {
  const base = project();
  const patch = [{ op: 'replace' as const, path: '/cards/0/timeline/shots/0/durationFrames', value: 100 }];
  const replayed = applyPatch(base, patch);
  expect(rebasedVideoArtifactRemovals(base, replayed)).toEqual([
    { op: 'remove', path: '/cards/0/timeline/shots/0/poster' },
    { op: 'remove', path: '/cards/0/timeline/shots/0/clip' },
    { op: 'remove', path: '/cards/0/composition' },
  ]);
});
