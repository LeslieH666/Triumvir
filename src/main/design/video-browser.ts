import type * as Media from 'mediabunny';
import type * as MP4 from 'mp4-muxer';

type Size = { width: number; height: number; fps: number };
export type ComposeShot = { url: string; start: number; end: number; fade: number };
export type OverlayChange = { frame: number; shotIndex: number; svg: string };

// Serialized into a dedicated Chromium window. Keep all browser runtime dependencies inside this function.
export function videoBrowser(media: typeof Media, mp4: typeof MP4) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { alpha: false })!;
  let dimensions: Size;
  let encodeFrame: (frame: number) => Promise<void>;
  let finishEncoder: () => Promise<ArrayBuffer>;
  let entries: ComposeShot[] = [];
  type Source = {
    input: Media.Input;
    frames: AsyncGenerator<Media.VideoSample | null, void, unknown>;
    last?: Media.VideoSample;
    overlay?: HTMLImageElement;
    surface: OffscreenCanvas;
    context: OffscreenCanvasRenderingContext2D;
  };
  const sources = new Map<number, Source>();

  function hasAvcConfiguration(description: VideoDecoderConfig['description']): boolean {
    if (!description || description.byteLength < 7) return false;
    const bytes = ArrayBuffer.isView(description)
      ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
      : new Uint8Array(description);
    return bytes[0] === 1; // AVCDecoderConfigurationRecord.configurationVersion
  }

  async function init(size: Size, forceWebm = false) {
    dimensions = size;
    const { fps, width, height } = size;
    canvas.width = width;
    canvas.height = height;
    if (typeof VideoEncoder === 'undefined') return false;
    // Probe by actually encoding a frame. Some Windows drivers report support but fail on configure/encode.
    const base: VideoEncoderConfig = { codec: '', width, height, framerate: fps, bitrate: 5_000_000, latencyMode: 'realtime' };
    const candidates: VideoEncoderConfig[] = [
      { ...base, codec: 'avc1.420028', avc: { format: 'avc' } },
      { ...base, codec: 'avc1.4d0028', avc: { format: 'avc' } },
      { ...base, codec: 'vp09.00.31.08', hardwareAcceleration: 'prefer-software' },
    ];
    let config: VideoEncoderConfig | undefined;
    for (const candidate of candidates) {
      if (forceWebm && candidate.avc) continue;
      let probe: VideoEncoder | undefined;
      let failed = false;
      let producedKeyFrame = false;
      try {
        if (!(await VideoEncoder.isConfigSupported(candidate)).supported) continue;
        probe = new VideoEncoder({
          output: (chunk, metadata) => {
            if (chunk.type === 'key' && chunk.byteLength > 0 &&
                (!candidate.avc || hasAvcConfiguration(metadata?.decoderConfig?.description))) {
              producedKeyFrame = true;
            }
          },
          error: () => { failed = true; },
        });
        probe.configure(candidate);
        const frame = new VideoFrame(canvas, { timestamp: 0, duration: Math.round(1e6 / fps) });
        try { probe.encode(frame, { keyFrame: true }); } finally { frame.close(); }
        await probe.flush();
        if (!failed && producedKeyFrame) {
          config = candidate;
          break;
        }
      } catch {
        // Try the next codec when the platform's encoder cannot open.
      } finally {
        if (probe && probe.state !== 'closed') probe.close();
      }
    }
    if (!config) return false;
    let addChunk: (chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) => void;
    let finishMux: () => Promise<ArrayBuffer>;
    let error: unknown;
    let outputSize = 0;
    const pending: Promise<void>[] = [];
    if (config.avc) {
      const target = new mp4.ArrayBufferTarget();
      const muxer = new mp4.Muxer({ target, video: { codec: 'avc', width, height, frameRate: fps }, fastStart: 'in-memory' });
      addChunk = (chunk, metadata) => muxer.addVideoChunk(chunk, metadata);
      finishMux = async () => {
        muxer.finalize();
        return target.buffer;
      };
    } else {
      const target = new media.BufferTarget();
      const output = new media.Output({ format: new media.WebMOutputFormat(), target });
      const track = new media.EncodedVideoPacketSource('vp9');
      output.addVideoTrack(track, { frameRate: fps });
      await output.start();
      addChunk = (chunk, metadata) => {
        pending.push(track.add(media.EncodedPacket.fromEncodedChunk(chunk), metadata).catch((failure) => { error = failure; }));
      };
      finishMux = async () => {
        await output.finalize();
        return target.buffer!;
      };
    }
    const encoder = new VideoEncoder({
      error: (failure) => { error = failure; },
      output: (chunk, metadata) => {
        try {
          outputSize += chunk.byteLength;
          if (outputSize > 120 * 1024 * 1024) throw new Error('VIDEO_SIZE_LIMIT');
          if (!error) addChunk(chunk, metadata);
        } catch (failure) {
          error = failure;
        }
      },
    });
    encoder.configure(config);
    encodeFrame = async (index) => {
      if (error) throw error;
      const timestamp = Math.round(index * 1e6 / fps);
      const duration = Math.round((index + 1) * 1e6 / fps) - timestamp;
      const frame = new VideoFrame(canvas, { timestamp, duration });
      try { encoder.encode(frame, { keyFrame: index % fps === 0 }); } finally { frame.close(); }
      if (encoder.encodeQueueSize >= 8 || pending.length >= 8) await encoder.flush();
      if (pending.length) await Promise.all(pending.splice(0));
      if (error) throw error;
    };
    finishEncoder = async () => {
      try {
        await encoder.flush();
        await Promise.all(pending);
        if (error) throw error;
        return await finishMux();
      } finally {
        if (encoder.state !== 'closed') encoder.close();
      }
    };
    return true;
  }

  async function getSource(index: number) {
    const live = sources.get(index);
    if (live) return live;
    const entry = entries[index];
    const { width, height, fps } = dimensions;
    const input = new media.Input({
      source: new media.UrlSource(entry.url, { maxCacheSize: 8 * 1024 * 1024 }),
      formats: [media.MP4, media.WEBM],
    });
    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track || !await track.canDecode()) throw new Error('VIDEO_DECODER_UNAVAILABLE');
      const first = await track.getFirstTimestamp();
      const sink = new media.VideoSampleSink(track);
      const times = Array.from({ length: entry.end - entry.start }, (_unused, frame) => first + (frame + 0.49) / fps);
      const surface = new OffscreenCanvas(width, height);
      const source: Source = { input, frames: sink.samplesAtTimestamps(times), surface, context: surface.getContext('2d', { alpha: false })! };
      sources.set(index, source);
      return source;
    } catch (error) {
      input.dispose();
      throw error;
    }
  }

  async function release(index: number) {
    const source = sources.get(index);
    if (!source) return;
    sources.delete(index);
    source.last?.close();
    // Disposing the input cancels decoding and outstanding range reads.
    source.input.dispose();
    await source.frames.return().catch(() => {});
  }

  return {
    init,
    async image(url: string, index: number) {
      const image = new Image();
      image.src = url;
      await image.decode();
      context.drawImage(image, 0, 0, dimensions.width, dimensions.height);
      await encodeFrame(index);
    },
    compose(shots: ComposeShot[]) {
      entries = shots;
    },
    async step(start: number, end: number, changes: OverlayChange[]) {
      let nextChange = 0;
      const { width, height } = dimensions;
      for (let frame = start; frame < end; frame++) {
        for (const index of sources.keys()) if (entries[index].end <= frame) await release(index);
        while (changes[nextChange]?.frame === frame) {
          const { shotIndex, svg } = changes[nextChange++];
          const source = await getSource(shotIndex);
          const image = new Image();
          image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
          await image.decode();
          source.overlay = image;
        }
        context.fillStyle = '#000';
        context.fillRect(0, 0, width, height);
        let drawn = 0;
        for (const [index, entry] of entries.entries()) {
          if (frame < entry.start || frame >= entry.end) continue;
          const source = await getSource(index);
          const sample = (await source.frames.next()).value;
          if (sample) {
            source.last?.close();
            source.last = sample;
          }
          if (!source.last) throw new Error('VIDEO_EMPTY');
          const ctx = source.context;
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, width, height);
          const { displayWidth, displayHeight } = source.last;
          const scale = Math.min(width / displayWidth, height / displayHeight);
          source.last.draw(ctx, (width - displayWidth * scale) / 2, (height - displayHeight * scale) / 2,
            displayWidth * scale, displayHeight * scale);
          if (source.overlay) ctx.drawImage(source.overlay, 0, 0, width, height);
          const overlap = drawn ? entries[index - 1].fade : 0;
          context.globalAlpha = overlap ? (frame - entry.start + 1) / (overlap + 1) : 1;
          context.drawImage(source.surface, 0, 0);
          context.globalAlpha = 1;
          drawn++;
        }
        await encodeFrame(frame);
      }
    },
    async finish() {
      for (const index of sources.keys()) await release(index);
      const bytes = await finishEncoder();
      return new Uint8Array(bytes);
    },
  };
}
