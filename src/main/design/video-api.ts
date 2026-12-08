import { setTimeout as delay } from 'node:timers/promises';
import { estimateTokens } from '@shared/context';
import type { DesignEstimate, GeminiVideoRoute, VideoFormat, VideoShot } from '@shared/design/types';
import { DesignFailure } from './errors';
import { MAX_VIDEO_BYTES, videoBytes, type VideoBytes } from './video-bytes';

export const GEMINI_VIDEO_MODEL = 'gemini-omni-1.2-flash';
const endpoint = 'https://generativelanguage.googleapis.com/v1beta';
type AIShot = Extract<VideoShot, { kind: 'ai' }>;
type Reference = { type: 'image'; data: string; mime_type: 'image/png' | 'image/jpeg' | 'image/webp' };
type VideoOutput = { type?: string; data?: string; uri?: string };
type Interaction = { id?: string; status?: string; output_video?: VideoOutput; steps?: { type: string; content?: VideoOutput[] }[] };

export function videoEstimate(shot: AIShot, route: GeminiVideoRoute): DesignEstimate {
  const inputTokens = estimateTokens(shot.prompt) + 1000 * shot.referenceAssetIds.length;
  const outputTokens = 5792 * (shot.durationFrames / 30);
  return {
    route: { ...route, model: GEMINI_VIDEO_MODEL }, inputTokens, outputTokens,
    costUsd: Math.ceil((outputTokens * 12 + inputTokens * 1.5) / 10_000) / 100,
    quotaHint: 'AI 视频只能走 Google API 按量付费（720p 约 $0.07/秒，参考图另计输入费用）。任务提交给 Google 后取消等待，厂商端仍可能正常计费。',
  };
}

async function responseBytes(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw failed();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw failed('Gemini 返回的视频超过 128 MB 大小限制');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function failed(message = 'Gemini 未返回有效的视频文件，请稍后重试'): DesignFailure {
  return new DesignFailure('VIDEO_API_FAILED', message, true);
}

export async function requestGeminiVideo(
  shot: AIShot, format: VideoFormat, references: Reference[], apiKey: string, signal: AbortSignal,
  submit: () => Promise<void>, fetcher: typeof fetch = fetch, pollMs = 5000,
): Promise<VideoBytes> {
  async function request(url: string, init?: RequestInit, withKey = true): Promise<Response> {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init, signal, redirect: 'manual',
        headers: { ...(withKey && { 'x-goog-api-key': apiKey }), ...init?.headers },
      });
    } catch (error) {
      signal.throwIfAborted();
      throw failed('无法连接 Gemini 视频 API，请检查网络或代理设置后重试');
    }
    return response;
  }
  function check(response: Response): Response {
    if (!response.ok) throw failed(`Gemini 视频 API 调用失败（HTTP ${response.status}）`);
    return response;
  }
  async function json<T>(response: Response): Promise<T> {
    try {
      return JSON.parse((await responseBytes(check(response), Math.ceil(MAX_VIDEO_BYTES * 1.4))).toString('utf8')) as T;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DesignFailure) throw error;
      throw failed();
    }
  }
  const body = JSON.stringify({
    model: GEMINI_VIDEO_MODEL, background: true, store: true,
    input: [...references, { type: 'text', text: shot.prompt }],
    response_format: { type: 'video', delivery: 'uri', duration: `${shot.durationFrames / format.fps}s`,
      resolution: '720p', aspect_ratio: format.aspectRatio },
  });
  await submit();
  let interaction = await json<Interaction>(await request(`${endpoint}/interactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  }));
  const id = interaction?.id;
  while (interaction?.status === 'in_progress' || interaction?.status === 'queued' || interaction?.status === 'pending') {
    if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id)) throw failed();
    await delay(pollMs, undefined, { signal });
    interaction = await json<Interaction>(await request(`${endpoint}/interactions/${id}`));
  }
  if (interaction?.status !== 'completed') throw failed('Gemini 视频生成失败，请检查提示词、参考图及 API 密钥与额度后重试');
  const output = interaction.output_video ?? (Array.isArray(interaction.steps) ? interaction.steps : [])
    .filter((step) => step?.type === 'model_output' && Array.isArray(step.content))
    .flatMap((step) => step.content!).find((item) => item?.type === 'video');
  let bytes: Buffer;
  if (typeof output?.data === 'string') {
    bytes = Buffer.from(output.data, 'base64');
  } else {
    // Only accept Google's Files API URLs, then rebuild the checked destination ourselves.
    const file = /^(?:https:\/\/generativelanguage\.googleapis\.com\/v1beta\/)?files\/([\w-]{1,200})(?::download)?(?:\?alt=media)?$/.exec(output?.uri ?? '');
    if (!file) throw failed();
    const fileUrl = `${endpoint}/files/${file[1]}`;
    for (;;) {
      const result = await json<{ state?: string }>(await request(fileUrl));
      if (result?.state === 'ACTIVE') break;
      if (result?.state !== 'PROCESSING') throw failed('Gemini 服务端视频文件处理失败，请稍后重试');
      await delay(pollMs, undefined, { signal });
    }
    let response = await request(`${fileUrl}:download?alt=media`);
    const location = response.headers.get('Location');
    if (response.status >= 300 && response.status < 400 && location) {
      const signed = new URL(location, fileUrl);
      if (signed.origin !== 'https://storage.googleapis.com' || signed.username || signed.password) throw failed();
      response = await request(signed.href, undefined, false);
    }
    bytes = await responseBytes(check(response), MAX_VIDEO_BYTES);
  }
  const video = videoBytes(bytes);
  if (video.mime !== 'video/mp4') throw failed();
  return video;
}
export type GeminiVideoReference = Reference;
