import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VideoShot } from '@shared/design/types';
import { startPreview } from '../main';
import { approxMeasure } from '../image/compose';
import { isRenderVideoMessage, type RenderVideoMessage } from '../protocol';
import { VIRTUAL_EPOCH, frameToMs, installVirtualClock, type VirtualClock } from './clock';
import { overlayKey, overlaySvg, visibleOverlays } from './overlays';
import { createVideoStage, mountShot, shotCss, shotHtml } from './stage';

const CODE: VideoShot = {
  id: 's1',
  name: '开场',
  kind: 'code',
  durationFrames: 60,
  html: '<div class="title">星河 2027</div><div class="bar"></div>',
  css: '.title { font-size: 72px; animation: rise 1s linear both; } @keyframes rise { from { opacity: 0 } to { opacity: 1 } } .bar { width: 10px; }',
  overlays: [
    { id: 'sub', kind: 'subtitle', x: 128, y: 600, width: 1024, height: 80, startFrame: 10, endFrame: 30, text: '第一句<b>字幕</b>', fontSize: 36, color: '#ffffff' },
    { id: 'chart', kind: 'chart', chart: 'bar', x: 40, y: 40, width: 400, height: 240, startFrame: 20, endFrame: 60, color: '#4f7cff', points: [{ label: 'Q1', value: 3 }, { label: 'Q2', value: 5 }] },
  ],
};

const AI: VideoShot = { id: 's2', name: 'AI', kind: 'ai', durationFrames: 90, prompt: '城市夜景航拍', referenceAssetIds: ['r1'], overlays: [] };

const fmt = { aspectRatio: '16:9' as const, fps: 30 as const };
const msg = (shot: VideoShot, frame: number, extra: Partial<RenderVideoMessage> = {}): RenderVideoMessage => ({ type: 'render-video', format: fmt, shot, assets: {}, frame, ...extra });

/** 测试用的 window：真实 document / 定时器，独立的 performance，便于验证接管与恢复 */
function testWin(): Window & typeof globalThis {
  const perf = { now: () => 123456 };
  return {
    document,
    setTimeout: globalThis.setTimeout,
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(0), 0) as unknown as number,
    cancelAnimationFrame: () => undefined,
    performance: perf,
    Date,
  } as unknown as Window & typeof globalThis;
}

let clock: VirtualClock | undefined;
let stop: (() => void) | undefined;
afterEach(() => {
  clock?.uninstall();
  clock = undefined;
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
});

describe('虚拟时钟', () => {
  it('接管 rAF / performance.now / Date.now / new Date()，setTime 时用虚拟时间戳执行排队的回调', () => {
    const win = testWin();
    const RealDate = win.Date;
    clock = installVirtualClock(win);
    const seen: number[] = [];
    win.requestAnimationFrame((t) => {
      seen.push(t);
      win.requestAnimationFrame((t2) => seen.push(t2)); // 回调里请求的帧留到下一次
    });
    const cancelled = win.requestAnimationFrame(() => seen.push(-1));
    win.cancelAnimationFrame(cancelled);
    expect(seen).toEqual([]);
    clock.setTime(frameToMs(15, 30));
    expect(seen).toEqual([500]);
    expect(win.performance.now()).toBe(500);
    expect(win.Date.now()).toBe(VIRTUAL_EPOCH + 500);
    expect(new win.Date().getTime()).toBe(VIRTUAL_EPOCH + 500);
    expect(new win.Date(0).getTime()).toBe(0); // 带参数的构造不受影响
    clock.setTime(1000);
    expect(seen).toEqual([500, 1000]);
    clock.uninstall();
    clock = undefined;
    expect(win.performance.now()).toBe(123456);
    expect(win.Date).toBe(RealDate);
  });

  it('setTime 暂停所有 Web Animations 并把 currentTime 设为虚拟时间（含 shadow root）', () => {
    const win = testWin();
    const a = { pause: vi.fn(), currentTime: 0 as number | null };
    const b = { pause: vi.fn(), currentTime: 0 as number | null };
    (document as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [a];
    clock = installVirtualClock(win);
    clock.addRoot({ getAnimations: () => [a, b] } as unknown as ShadowRoot);
    clock.setTime(frameToMs(45, 30));
    expect(a.pause).toHaveBeenCalledTimes(1); // 去重
    expect(b.pause).toHaveBeenCalledTimes(1);
    expect([a.currentTime, b.currentTime]).toEqual([1500, 1500]);
    delete (document as unknown as { getAnimations?: unknown }).getAnimations;
  });
});

describe('镜头场景与净化', () => {
  it('code 镜头：HTML 走共享白名单，CSS 危险片段或引号内换行整段丢弃，样式在 shadow root 里', () => {
    expect(shotHtml('<div onclick="x()">a</div><script>alert(1)</script><img src=x onerror=alert(1)>')).toBe('<div>a</div>');
    expect(shotCss('.a{background:url(http://x)}')).toBe('');
    expect(shotCss('.a{content:"x\n}"}')).toBe('');
    expect(shotCss('@keyframes k { from { opacity: 0 } }')).toContain('@keyframes k');
    const host = document.createElement('div');
    const sr = mountShot(host, CODE, {});
    expect(sr.querySelector('.title')?.textContent).toBe('星河 2027');
    expect(sr.querySelector('style')?.textContent).toContain('@keyframes rise');
    expect(host.childElementCount).toBe(0); // 内容不在 light DOM
  });

  it('ai 镜头：静帧 → 首张参考图 → 占位；只接受 data:image', () => {
    const host = document.createElement('div');
    expect(mountShot(host, AI, { r1: 'data:image/png;base64,AAAA' }).querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    const ph = mountShot(host, AI, { r1: 'https://evil.example/x.png' });
    expect(ph.querySelector('img')).toBeNull();
    expect(ph.querySelector('.shot-ph')?.textContent).toContain('AI 镜头待生成');
    expect(ph.querySelector('.shot-ph span')?.textContent).toBe('城市夜景航拍');
  });

  it('叠加层：半开帧区间、文字转义、非法颜色回退', () => {
    expect(visibleOverlays(CODE.overlays, 9).map((o) => o.id)).toEqual([]);
    expect(visibleOverlays(CODE.overlays, 10).map((o) => o.id)).toEqual(['sub']);
    expect(visibleOverlays(CODE.overlays, 25).map((o) => o.id)).toEqual(['sub', 'chart']);
    expect(visibleOverlays(CODE.overlays, 30).map((o) => o.id)).toEqual(['chart']);
    expect(overlayKey(CODE.overlays, 12)).toBe(overlayKey(CODE.overlays, 19));
    const svg = overlaySvg(CODE.overlays, 12, { width: 1280, height: 720 }, approxMeasure);
    expect(svg).toContain('第一句&lt;b&gt;字幕&lt;/b&gt;');
    expect(svg).not.toContain('<b>');
    const bad = overlaySvg([{ ...CODE.overlays[0], color: 'red;"><script>' } as never], 12, { width: 1280, height: 720 });
    expect(bad).toContain('fill="#ffffff"');
    expect(bad).not.toContain('<script');
  });
});

describe('逐帧渲染的确定性', () => {
  it('同一帧多次 seek 结果一致，与之前所在帧和真实时间无关', async () => {
    const win = testWin();
    clock = installVirtualClock(win);
    const anim = { pause: vi.fn(), currentTime: 0 as number | null };
    clock.addRoot({ getAnimations: () => [anim] } as unknown as ShadowRoot);
    const root = document.createElement('div');
    const post = vi.fn();
    const stage = createVideoStage(root, { post, clock, measure: approxMeasure });
    await stage.render(msg(CODE, 15));
    const snap = (): string => `${root.querySelector('.dv-shot')!.shadowRoot!.innerHTML}|${root.querySelector('.dv-overlay')!.innerHTML}`;
    const first = snap();
    expect(anim.currentTime).toBe(500);
    expect(clock.time).toBe(500);
    expect(post).toHaveBeenLastCalledWith({ type: 'video-frame', shotId: 's1', frame: 15, frames: 60, playing: false });

    await stage.seek(40);
    expect(snap()).not.toBe(first); // 字幕已消失、图表出现
    expect(anim.currentTime).toBeCloseTo(1333.333, 2);
    vi.spyOn(globalThis.Date, 'now').mockReturnValue(9e12); // 真实时钟跳变不影响
    await stage.seek(15);
    expect(snap()).toBe(first);
    expect(anim.currentTime).toBe(500);
    // 越界帧夹到镜头内
    await stage.seek(999);
    expect(stage.frame).toBe(59);
    stage.destroy();
  });
});

describe('预览运行时的视频消息', () => {
  function fakeWin(boot?: unknown): { win: Window; parent: { postMessage: ReturnType<typeof vi.fn> }; dispatch(data: unknown, source: unknown): void } {
    const parent = { postMessage: vi.fn() };
    const listeners = new Set<(e: MessageEvent) => void>();
    const win = {
      ...testWin(),
      parent,
      __DESIGN_BOOT__: boot,
      addEventListener: (_: string, l: (e: MessageEvent) => void) => listeners.add(l),
      removeEventListener: (_: string, l: (e: MessageEvent) => void) => listeners.delete(l),
    } as unknown as Window;
    return { win, parent, dispatch: (data, source) => listeners.forEach((l) => l({ data, source } as MessageEvent)) };
  }

  it('消息形状校验', () => {
    expect(isRenderVideoMessage(msg(CODE, 0))).toBe(true);
    expect(isRenderVideoMessage({ ...msg(CODE, 0), format: { aspectRatio: '4:3', fps: 30 } })).toBe(false);
    expect(isRenderVideoMessage({ ...msg(CODE, 0), frame: Number.NaN })).toBe(false);
    expect(isRenderVideoMessage({ ...msg(CODE, 0), shot: { ...CODE, kind: 'html' } })).toBe(false);
  });

  it('只接受父窗口发来的 render-video（防伪），渲染后回传 video-frame', async () => {
    const { win, parent, dispatch } = fakeWin();
    const root = document.createElement('div');
    stop = startPreview(win, root);
    dispatch(msg(CODE, 5), { postMessage() {} }); // 其他来源
    await new Promise((r) => setTimeout(r, 80));
    expect(root.querySelector('.dv-stage')).toBeNull();
    dispatch(msg(CODE, 5), win.parent);
    await vi.waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: 'video-frame', shotId: 's1', frame: 5, frames: 60, playing: false }, '*'));
    expect(root.querySelector('.dv-stage')).not.toBeNull();
  });

  it('主进程启动数据：自动挂载并暴露 __DESIGN_VIDEO__（默认不画叠加层）', async () => {
    const { win } = fakeWin({ video: { format: fmt, shot: CODE } });
    const root = document.createElement('div');
    stop = startPreview(win, root);
    const handle = (win as Window).__DESIGN_VIDEO__!;
    expect(handle).toBeDefined();
    await handle.ready;
    expect([handle.width, handle.height, handle.fps, handle.frames]).toEqual([1280, 720, 30, 60]);
    await handle.seek(12);
    expect(root.querySelector('.dv-overlay')!.innerHTML).toBe(''); // clip 不含叠加层
    expect(handle.overlaySvg(12)).toContain('data-overlay-id="sub"'); // 合成时单独取叠加层
  });
});
