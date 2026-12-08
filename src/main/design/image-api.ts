import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ImageApiConfig, ImageApiConfigInput, ImageApiProvider } from '@shared/design/types';
import { writeJsonAtomic } from '../util/fsAtomic';
import { DesignFailure } from './errors';
import { imageBytes, type RasterImage } from './image-bytes';

const prices = {
  openai: {
    'gpt-image-2.6-flare': { output: 0.10, text: 5, reference: 8 },
    'gpt-image-2.6-sunburst': { output: 0.15, text: 5, reference: 8 },
  },
  google: {
    'gemini-nano-banana-2.1': { output: 0.0336, text: 1.5, reference: 1.5 },
  },
};
const defaults = { openai: 'gpt-image-2.6-flare', google: 'gemini-nano-banana-2.1' };
const providers = ['openai', 'google'] as const;
const inputSchema = z.strictObject({
  provider: z.enum(providers), model: z.string().trim().min(1).max(120),
  apiKey: z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/).nullable().optional(),
});
const encryptedConfigsSchema = z.partialRecord(z.enum(providers), z.object({
  model: z.string(), encrypted: z.string().optional(),
}));
type EncryptedConfigs = z.infer<typeof encryptedConfigsSchema>;

interface ProtectedStorage {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(key: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface ResolvedImageApi {
  provider: ImageApiProvider;
  model: string;
  credentialVersion: string;
  apiKey: string;
}

export class ImageApiSettings {
  private readonly file: string;
  constructor(userData: string, private readonly secureStorage: ProtectedStorage) {
    this.file = join(userData, 'design-image-api.json');
    // 清理旧版本遗留的备份。若暂时无法删除，读取仍只看主文件，下一次写入会重试删除。
    try {
      rmSync(`${this.file}.bak`, { force: true });
    } catch {
      // 防止用户目录暂时不可写时影响应用启动。
    }
  }

  list(): ImageApiConfig[] {
    const config = this.read();
    return providers.map((provider) => this.publicConfig(provider, config));
  }

  set(input: ImageApiConfigInput): ImageApiConfig {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new DesignFailure('INVALID_INPUT', '图片 API 配置无效');
    const { provider, model, apiKey } = parsed.data;
    priceOf(provider, model);
    const config = this.read();
    let encrypted = config[provider]?.encrypted;
    if (apiKey === null) encrypted = undefined;
    else if (apiKey !== undefined) encrypted = this.protected(() => this.secureStorage.encryptString(apiKey)).toString('base64');
    config[provider] = { model, encrypted };
    writeJsonAtomic(this.file, config, { privateFile: true });
    return this.publicConfig(provider, config);
  }

  resolve(provider: ImageApiProvider, requestedModel?: string): ResolvedImageApi {
    const config = this.configWithKey(provider);
    const model = requestedModel ?? config.model;
    priceOf(provider, model);
    return { provider, model, ...this.resolveCredential(config) };
  }

  resolveGoogleCredential(): Pick<ResolvedImageApi, 'apiKey' | 'credentialVersion'> {
    return this.resolveCredential(this.configWithKey('google'));
  }

  private configWithKey(provider: ImageApiProvider): { encrypted: string; model: string } {
    const config = this.read()[provider];
    if (!config?.encrypted) throw new DesignFailure('API_KEY_REQUIRED', '请先前往「设置 → 图片 API」配置图片 API 密钥');
    return { model: config.model, encrypted: config.encrypted };
  }

  private resolveCredential(config: { encrypted: string; model: string }): Pick<ResolvedImageApi, 'apiKey' | 'credentialVersion'> {
    return {
      credentialVersion: createHash('sha256').update(config.encrypted).update('\0').update(config.model).digest('hex'),
      apiKey: this.protected(() => this.secureStorage.decryptString(Buffer.from(config.encrypted, 'base64'))),
    };
  }

  private read(): EncryptedConfigs {
    try {
      const result = encryptedConfigsSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '')));
      return result.success ? result.data : {};
    } catch {
      return {};
    }
  }

  private publicConfig(provider: ImageApiProvider, config: EncryptedConfigs): ImageApiConfig {
    return { provider, model: config[provider]?.model ?? defaults[provider], hasApiKey: !!config[provider]?.encrypted };
  }

  private protected<T>(run: () => T): T {
    if (!this.secureStorage.isEncryptionAvailable() || this.secureStorage.getSelectedStorageBackend?.() === 'basic_text') {
      throw new DesignFailure('KEY_STORAGE_UNAVAILABLE', '系统密钥库不可用，请解锁系统密钥库后重试', true);
    }
    try {
      return run();
    } catch {
      throw new DesignFailure('KEY_STORAGE_UNAVAILABLE', '无法访问图片 API 密钥，请检查系统密钥库或重新填写密钥', true);
    }
  }
}

function priceOf(provider: ImageApiProvider, model: string): { output: number; text: number; reference: number } {
  const table: Record<string, { output: number; text: number; reference: number }> = prices[provider];
  if (!Object.hasOwn(table, model)) {
    throw new DesignFailure('UNSUPPORTED_MODEL', `所选图片 API 模型暂无报价。当前支持 ${Object.keys(table).join('、')}`);
  }
  return table[model];
}

// 固定一张图与约 1K 输出。输入图片在发送前合并为至多 1536px 的 PNG，按张粗估输入 token。
export function imageApiCost(config: ResolvedImageApi, inputTokens: number, refs: number): number {
  const { output, text, reference } = priceOf(config.provider, config.model);
  return Math.ceil((output + (inputTokens * text + refs * 2500 * reference) / 1_000_000) * 10_000) / 10_000;
}

export function openAiSize(width: number, height: number): { width: number; height: number } {
  const ratio = width / height;
  return ratio > 1.2 ? { width: 1536, height: 1024 } : ratio < 1 / 1.2
    ? { width: 1024, height: 1536 } : { width: 1024, height: 1024 };
}

interface ApiImageRequest {
  prompt: string;
  width: number;
  height: number;
  refs: RasterImage[];
  mask?: RasterImage;
  transparent?: boolean;
}

const openAiResponse = z.object({ data: z.array(z.object({ b64_json: z.string() })).min(1) });
const geminiPart = z.object({ type: z.literal('image').optional(), data: z.string() });
const geminiResponse = z.object({
  output_image: geminiPart.nullable().optional(),
  steps: z.array(z.object({ type: z.string(), content: z.array(z.unknown()).optional() })).optional(),
});

export function parseApiImage(provider: ImageApiProvider, body: unknown): RasterImage {
  let data: string | undefined;
  if (provider === 'openai') {
    const parsed = openAiResponse.safeParse(body);
    if (parsed.success) data = parsed.data.data[0].b64_json;
  } else {
    const parsed = geminiResponse.safeParse(body);
    if (parsed.success) {
      data = parsed.data.output_image?.data;
      for (const step of parsed.data.steps ?? []) {
        if (data || step.type !== 'model_output') continue;
        for (const value of step.content ?? []) {
          const part = geminiPart.safeParse(value);
          if (part.success && part.data.type === 'image') { data = part.data.data; break; }
        }
      }
    }
  }
  if (!data || data.length > Math.ceil(20 * 1024 * 1024 / 3) * 4 ||
      !/^[a-z0-9+/]+={0,2}$/i.test(data)) {
    throw new DesignFailure('IMAGE_MISSING', '图片 API 未返回可用的图片数据', true);
  }
  return imageBytes(Buffer.from(data, 'base64'));
}

export async function requestApiImage(config: ResolvedImageApi, request: ApiImageRequest,
  signal: AbortSignal, send: typeof fetch = fetch,
): Promise<RasterImage> {
  const { prompt, width, height, refs, mask } = request;
  let url: string;
  let init: RequestInit;
  if (config.provider === 'openai') {
    const size = openAiSize(width, height);
    const params = {
      model: config.model, prompt, size: `${size.width}x${size.height}`, quality: 'medium', output_format: 'png', n: 1,
      ...(request.transparent ? { background: 'transparent' } : {}),
    };
    const headers: Record<string, string> = { Authorization: `Bearer ${config.apiKey}` };
    if (refs.length) {
      url = 'https://api.openai.com/v1/images/edits';
      const form = new FormData();
      for (const [key, value] of Object.entries(params)) form.set(key, String(value));
      refs.forEach((image, i) => form.append('image[]', imageBlob(image), `reference-${i}.${image.extension}`));
      if (mask) form.set('mask', imageBlob(mask), 'mask.png');
      init = { headers, body: form };
    } else {
      url = 'https://api.openai.com/v1/images/generations';
      init = { headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(params) };
    }
  } else {
    url = 'https://generativelanguage.googleapis.com/v1beta/interactions';
    const aspect = width / height > 1.2 ? '3:2' : height / width > 1.2 ? '2:3' : '1:1';
    init = {
      headers: { 'x-goog-api-key': config.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model, store: false,
        input: [{ type: 'text', text: prompt }, ...refs.map((image) => ({
          type: 'image', mime_type: image.mime, data: image.bytes.toString('base64'),
        }))],
        response_format: { type: 'image', aspect_ratio: aspect, image_size: '1K' },
      }),
    };
  }
  let response: Response;
  try {
    response = await send(url, { ...init, method: 'POST', redirect: 'error', signal });
  } catch {
    signal.throwIfAborted();
    throw new DesignFailure('PROVIDER_UNAVAILABLE', '无法连接图片 API，请检查网络', true);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new DesignFailure('IMAGE_API_FAILED', `图片 API 调用失败（HTTP ${response.status}）`, response.status === 429 || response.status >= 500);
  }
  const body = await response.json().catch(() => undefined);
  signal.throwIfAborted();
  return parseApiImage(config.provider, body);
}

function imageBlob(image: RasterImage): Blob {
  return new Blob([Uint8Array.from(image.bytes)], { type: image.mime });
}
