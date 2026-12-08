import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { invertPatch } from '@shared/design/patch';
import type { DesignEstimate, DesignProgress, GeminiVideoRoute, VideoCard, VideoShot } from '@shared/design/types';
import { DesignFailure } from './errors';
import { videoTimelineSchema } from './schema';
import { DesignStore } from './store';
import { requestGeminiVideo } from './video-api';
import { videoBytes } from './video-bytes';
import { VideoGenerator, type VideoRenderer } from './video-generate';
import { videoBrowser } from './video-browser';
import { videoByteRange } from './video-protocol';
import { compositionHash, shotHash, videoTimeline } from './video-timeline';

const code: Extract<VideoShot, { kind: 'code' }> = {
  id: 'a', name: '镜头', kind: 'code', durationFrames: 96, overlays: [], html: '<div>test</div>', css: '',
};
const ai: Extract<VideoShot, { kind: 'ai' }> = {
  id: 'b', name: '第二镜', kind: 'ai', durationFrames: 90, overlays: [], prompt: '森林', referenceAssetIds: [],
};
const card: VideoCard = {
  id: 'card', kind: 'video', name: '分镜', origin: 'local', x: 0, y: 0, createdAt: 0,
  timeline: { aspectRatio: '16:9', fps: 30, shots: [{ ...code, transitionToNext: { kind: 'crossfade', durationFrames: 6 } }, ai] },
};
const route: GeminiVideoRoute = { agent: 'antigravity', provider: 'google', channel: 'api' };
const mp4 = Buffer.from('00000010667479706d70343200000000', 'hex');
const noText = (): DesignEstimate => { throw new Error('unexpected text job'); };
const noAsk = async (): Promise<never> => { throw new Error('unexpected text job'); };

it('计算重叠镜头的半开区间，校验规格边界', () => {
  const { timeline } = card;
  expect(videoTimelineSchema.parse(timeline)).toEqual(timeline);
  const range = videoTimeline(timeline);
  expect(range.totalFrames).toBe(180);
  expect(range.shots.map(({ start, end, fade }) => [start, end, fade])).toEqual([[0, 96, 6], [90, 180, 0]]);
  expect(videoTimelineSchema.safeParse({ ...timeline, fps: 60 }).success).toBe(false);
  expect(videoTimelineSchema.safeParse({ ...timeline, shots: [code, { ...ai, durationFrames: 91 }] }).success).toBe(false);
  expect(videoTimelineSchema.safeParse({ ...timeline, shots: [code, { ...code }] }).success).toBe(false);
  expect(videoTimelineSchema.safeParse({ ...timeline, shots: [timeline.shots[0]] }).success).toBe(false);
  expect(videoTimelineSchema.safeParse({ ...timeline, shots: [
    timeline.shots[0], { ...code, id: 'middle', durationFrames: 10, transitionToNext: { kind: 'crossfade', durationFrames: 4 } }, ai,
  ] }).success).toBe(false);
  for (const rect of [{ x: 0, endFrame: 91 }, { x: 1280, endFrame: 90 }]) {
    expect(videoTimelineSchema.safeParse({ ...timeline, shots: [code, { ...ai, overlays: [{
      id: 'text', kind: 'text', startFrame: 0, y: 10, width: 20, height: 20, text: '字幕', fontSize: 14, color: '#ffffff', ...rect,
    }] }] }).success).toBe(false);
  }
});

it('前端补丁显式删除过期引用，后端拒绝遗漏删除且保留其它产物', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'design-video-artifacts-'));
  const store = new DesignStore(dir);
  try {
    const project = await store.create('已有成片');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c4xkAAAAASUVORK5CYII=', 'base64');
    const { project: seeded } = await store.commitMedia(project.id,
      [videoBytes(mp4), videoBytes(mp4), videoBytes(mp4), { bytes: png, mime: 'image/png', extension: 'png' }],
      (live, [a, b, out, poster]) => {
        const timeline = { ...card.timeline, shots: card.timeline.shots.map((shot, index) => {
          const sourceHash = shotHash(card.timeline, shot);
          return { ...shot, clip: { assetId: index ? b.id : a.id, sourceHash },
            ...(!index && { poster: { assetId: poster.id, sourceHash } }) };
        }) };
        return { ...live, assets: [a, b, out, poster], cards: [{ ...card, timeline,
          composition: { assetId: out.id, sourceHash: compositionHash(timeline) } }] };
      }, new AbortController().signal);
    const overlay = { op: 'add' as const, path: '/cards/0/timeline/shots/0/overlays/-', value: {
      id: 't', kind: 'text', text: '新字', x: 0, y: 0, width: 20, height: 20,
      startFrame: 0, endFrame: 1, color: '#ffffff', fontSize: 12,
    } };
    await expect(store.save(project.id, seeded.rev, [overlay])).rejects.toMatchObject({ code: 'INVALID_PROJECT' });
    expect(await store.open(project.id)).toEqual(seeded);
    const subtitlePatch = [overlay, { op: 'remove' as const, path: '/cards/0/composition' }];
    const edited = await store.save(project.id, seeded.rev, subtitlePatch);
    const editedCard = edited.cards[0] as VideoCard;
    expect(editedCard.composition).toBeUndefined();
    expect(editedCard.timeline.shots.map((shot) => shot.clip?.assetId)).toEqual(seeded.assets.slice(0, 2).map((asset) => asset.id));
    const css = { op: 'replace' as const, path: '/cards/0/timeline/shots/0/css', value: '.shot-root{color:blue}' };
    await expect(store.save(project.id, edited.rev, [css, { op: 'remove', path: '/cards/0/timeline/shots/0/clip' }]))
      .rejects.toMatchObject({ code: 'INVALID_PROJECT' });
    const cssPatch = [css, { op: 'remove' as const, path: '/cards/0/timeline/shots/0/clip' },
      { op: 'remove' as const, path: '/cards/0/timeline/shots/0/poster' }];
    const revised = await store.save(project.id, edited.rev, cssPatch);
    const shots = (revised.cards[0] as VideoCard).timeline.shots;
    expect(shots[0].clip).toBeUndefined();
    expect(shots[0].poster).toBeUndefined();
    expect(shots[1].clip?.assetId).toBe(seeded.assets[1].id);
    expect(revised.assets).toEqual(seeded.assets);
    expect(revised).not.toHaveProperty('videoArtifactHistory');
    const reopened = new DesignStore(dir);
    const beforeCss = await reopened.save(project.id, revised.rev, invertPatch(edited, cssPatch));
    const restored = await reopened.save(project.id, beforeCss.rev, invertPatch(seeded, subtitlePatch));
    expect(restored.cards).toEqual(seeded.cards);
    const deleteCard = [{ op: 'remove' as const, path: '/cards/0' }];
    const removed = await reopened.save(project.id, restored.rev, deleteCard);
    expect((await reopened.save(project.id, removed.rev, invertPatch(restored, deleteCard))).cards).toEqual(seeded.cards);
    const latest = await reopened.open(project.id);
    const valid = latest.cards[0] as VideoCard;
    // Same hash with a different, real video asset does not constitute a receipt for this shot.
    await expect(reopened.save(project.id, latest.rev, [
      { op: 'remove', path: '/cards/0/composition' },
      { op: 'replace', path: '/cards/0/timeline/shots/0/clip', value: { ...valid.timeline.shots[0].clip!, assetId: seeded.assets[1].id } },
    ])).rejects.toMatchObject({ code: 'INVALID_PATCH' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('受控素材读取支持单段 Range，拒绝越界和多段', () => {
  expect(videoByteRange(null, 100)).toEqual({ start: 0, end: 99 });
  expect(videoByteRange('bytes=10-20', 100)).toEqual({ start: 10, end: 20 });
  expect(videoByteRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
  expect(videoByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
  expect(videoByteRange('bytes=90-200', 100)).toEqual({ start: 90, end: 99 });
  for (const range of ['bytes=-0', 'bytes=0-1,2-4', 'bytes=1-0', 'bytes=100-']) {
    expect(videoByteRange(range, 100)).toBeUndefined();
  }
});

it('付费前绑定项目、rev、操作、密钥版本和报价，token 一次性', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'design-video-quote-'));
  const store = new DesignStore(dir);
  try {
    const initial = await store.create('demo');
    const project = await store.update(initial.id, (live) => ({ ...live, cards: [card] }));
    let version = 'initial-key';
    let posts = 0;
    const fetcher: typeof fetch = vi.fn(async () => {
      posts++;
      return Response.json({ id: 'job', status: 'completed', output_video: { data: mp4.toString('base64') } });
    });
    const video = new VideoGenerator(store, undefined, {
      resolveGoogleCredential() {
        if (!version) throw new DesignFailure('API_KEY_REQUIRED', 'missing');
        return { apiKey: 'mock', credentialVersion: version };
      },
    }, (shot, format, refs, key, signal, submit) => requestGeminiVideo(shot, format, refs, key, signal, submit, fetcher, 0));
    const op = { kind: 'video-render-shot' as const, cardId: card.id, shotId: ai.id, route };
    const quote = () => video.estimate(project, op, noText)[0].confirmation!.token;
    const authorize = (token?: string) => video.authorize(project, op, project.rev, token);
    const token = quote();
    expect(() => authorize()).toThrow(expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }));
    expect(() => video.authorize(project, { ...op, route: { ...route, model: 'gemini-omni-1.2-flash' } }, project.rev, token))
      .toThrow(expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }));
    expect(() => video.authorize(project, op, project.rev - 1, token)).toThrow(expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }));
    version = '';
    expect(quote).toThrow(expect.objectContaining({ code: 'API_KEY_REQUIRED' }));
    expect(() => authorize(token)).toThrow(expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }));
    version = 'replacement-key';
    expect(() => authorize(token)).toThrow(expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }));
    const fresh = quote();
    const concurrent = quote();
    const work = authorize(fresh);
    expect(() => authorize(concurrent)).toThrow(expect.objectContaining({ code: 'VIDEO_SHOT_BUSY' }));
    expect(quote).toThrow(expect.objectContaining({ code: 'VIDEO_SHOT_BUSY' }));
    expect(() => authorize(fresh)).toThrow(expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }));
    const events: DesignProgress[] = [];
    const signal = new AbortController().signal;
    await store.update(project.id, (live) => ({ ...live, name: '变更后的项目' }));
    await video.run('blocked', project, work, signal, (event) => events.push(event), noAsk, noText);
    expect(posts).toBe(0);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', error: expect.objectContaining({ code: 'PRICE_CONFIRMATION_REQUIRED' }) }));

    const latest = await store.open(project.id);
    const approved = video.estimate(latest, op, noText)[0];
    const confirmed = video.authorize(latest, op, latest.rev, approved.confirmation!.token);
    await video.run('approved', latest, confirmed, signal, (event) => events.push(event), noAsk, noText);
    expect(posts).toBe(1);
    const saved = await store.open(project.id);
    expect(saved.assets).toHaveLength(1);
    expect(saved.cards[0]).toMatchObject({ timeline: { shots: [card.timeline.shots[0], { ...ai,
      clip: { assetId: saved.assets[0].id, sourceHash: shotHash(card.timeline, ai) } }] } });
    expect(await store.assetUrl(project.id, saved.assets[0].id)).toMatch(/^design-video:\/\/asset\//);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('异步生成只提交一次，再轮询任务与文件并下载', async () => {
  const fetcher = vi.fn<typeof fetch>();
  fetcher.mockResolvedValueOnce(Response.json({ id: 'job-id', status: 'in_progress' }));
  fetcher.mockResolvedValueOnce(Response.json({ id: 'job-id', status: 'completed', steps: [
    { type: 'model_output', content: [{ type: 'video', uri: 'https://generativelanguage.googleapis.com/v1beta/files/video-id:download?alt=media' }] },
  ] }));
  fetcher.mockResolvedValueOnce(Response.json({ state: 'PROCESSING' }));
  fetcher.mockResolvedValueOnce(Response.json({ state: 'ACTIVE' }));
  fetcher.mockResolvedValueOnce(new Response(new Uint8Array(mp4)));
  const result = await requestGeminiVideo(ai, card.timeline, [], 'fake', new AbortController().signal, async () => {}, fetcher, 0);
  expect(result).toEqual(videoBytes(mp4));
  expect(fetcher.mock.calls.map(([url]) => String(url).split('/v1beta')[1])).toEqual([
    '/interactions', '/interactions/job-id', '/files/video-id', '/files/video-id', '/files/video-id:download?alt=media',
  ]);
  const options = fetcher.mock.calls[0][1]!;
  expect(options.method).toBe('POST');
  expect(JSON.parse(options.body as string)).toMatchObject({
    background: true, store: true, model: 'gemini-omni-1.2-flash',
    response_format: { duration: '3s', resolution: '720p', delivery: 'uri' },
  });
  expect(fetcher.mock.calls.slice(1).every(([, options]) => !options?.method)).toBe(true);
});

it('取消合成不发布资产，报告取消和结束', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'design-video-cancel-'));
  const store = new DesignStore(dir);
  try {
    const project = await store.create('取消合成');
    const controller = new AbortController();
    const seeded = await store.commitMedia(project.id, [videoBytes(mp4), videoBytes(mp4)], (live, assets) => ({
      ...live, assets, cards: [{ ...card, timeline: { ...card.timeline, shots: card.timeline.shots.map((shot, index) => ({
        ...shot, clip: { assetId: assets[index].id, sourceHash: shotHash(card.timeline, shot) },
      })) } }],
    }), controller.signal);
    const renderer: VideoRenderer = { poster: vi.fn(), render: vi.fn(), compose: async (_card, _urls, _signal, progress) => {
      progress(1, 180);
      controller.abort();
      return videoBytes(mp4);
    } };
    const generator = new VideoGenerator(store, renderer);
    const work = generator.authorize(seeded.project, { kind: 'video-compose', cardId: card.id }, seeded.project.rev);
    const send = vi.fn();
    await generator.run('cancel', seeded.project, work, controller.signal, send, noAsk, noText);
    expect(send.mock.calls.map(([event]) => event.type)).toEqual(['video-progress', 'video-progress', 'error', 'done']);
    expect(send.mock.calls[2][0].error.code).toBe('CANCELLED');
    expect(await store.open(project.id)).toEqual(seeded.project);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('合成报告跳过的镜头，重算帧数并只保留原相邻镜头的转场', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'design-video-skip-'));
  const store = new DesignStore(dir);
  try {
    const fade = { kind: 'crossfade', durationFrames: 6 } as const;
    const initial = await store.create('部分已渲染');
    const timeline = { ...card.timeline, shots: [
      { ...code, transitionToNext: fade }, ai, { ...code, id: 'c', transitionToNext: fade }, { ...code, id: 'd' },
    ] };
    const project = await store.update(initial.id, (live) => ({ ...live, cards: [{ ...card, timeline }] }));
    const signal = new AbortController().signal;
    const compose = vi.fn<VideoRenderer['compose']>(async (video, urls, _signal, progress) => {
      const range = videoTimeline(video.timeline);
      expect(range.shots.map(({ shot, start, end, fade }) => [shot.id, start, end, fade]))
        .toEqual([['a', 0, 96, 0], ['c', 96, 192, 6], ['d', 186, 282, 0]]);
      expect(urls).toHaveLength(3);
      progress(282, 282);
      return videoBytes(mp4);
    });
    const generator = new VideoGenerator(store, { poster: vi.fn(), render: vi.fn(), compose });
    const op = { kind: 'video-compose', cardId: card.id } as const;
    const send = vi.fn<(event: DesignProgress) => void>();
    await generator.run('empty', project, generator.authorize(project, op, project.rev), signal, send, noAsk, noText);
    expect(compose).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'video-progress', skippedShotIds: ['a', 'b', 'c', 'd'] }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', error: expect.objectContaining({ code: 'VIDEO_NOT_READY' }) }));
    send.mockClear();
    const { project: seeded } = await store.commitMedia(project.id, Array.from({ length: 3 }, () => videoBytes(mp4)),
      (live, [a, c, d]) => {
        const byShot = new Map([['a', a.id], ['c', c.id], ['d', d.id]]);
        const shots = timeline.shots.map((shot) => {
          const assetId = byShot.get(shot.id);
          return assetId ? { ...shot, clip: { assetId, sourceHash: shotHash(timeline, shot) } } : shot;
        });
        return { ...live, assets: [a, c, d], cards: [{ ...card, timeline: { ...timeline, shots } }] };
      }, signal);
    expect(generator.estimate(seeded, op, noText)).toEqual([]);
    await generator.run('partial', seeded, generator.authorize(seeded, op, seeded.rev), signal, send, noAsk, noText);
    expect(compose).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'video-progress', skippedShotIds: ['b'],
      progress: { completed: 282, total: 282, unit: 'frame' } }));
    const output = (await store.open(project.id)).cards[0] as VideoCard;
    expect(output.timeline.shots.map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
    expect(output.composition?.sourceHash).toBe(compositionHash(output.timeline));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('探测拒绝缺 avcC 或无输出的 H.264，继续试编码并选用 VP9', async () => {
  const configured: string[] = [];
  const codecs = ['avc1.420028', 'avc1.4d0028', 'vp09.00.31.08'];
  class MockEncoder {
    static async isConfigSupported() { return { supported: true }; }
    state = 'unconfigured';
    codec = '';
    constructor(private readonly callbacks: VideoEncoderInit) {}
    configure(config: VideoEncoderConfig): void {
      this.codec = config.codec;
      configured.push(this.codec);
    }
    encode(): void {
      if (this.codec !== codecs[1]) this.callbacks.output({ type: 'key', byteLength: 16 } as EncodedVideoChunk);
    }
    async flush() {}
    close(): void { this.state = 'closed'; }
  }
  const start = vi.fn();
  const audioVideoModules = {
    BufferTarget: class {},
    WebMOutputFormat: class {},
    EncodedVideoPacketSource: class {},
    Output: class { addVideoTrack() {} start = start; },
  } as unknown as Parameters<typeof videoBrowser>[0];
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({}) }) });
  vi.stubGlobal('VideoEncoder', MockEncoder);
  vi.stubGlobal('VideoFrame', class { close() {} });
  try {
    const muxer = vi.fn();
    const browser = videoBrowser(audioVideoModules, { Muxer: muxer } as unknown as Parameters<typeof videoBrowser>[1]);
    expect(await browser.init({ width: 1280, height: 720, fps: 30 })).toBe(true);
    expect(configured).toEqual([...codecs, codecs[2]]);
    expect(start).toHaveBeenCalledOnce();
    expect(muxer).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
