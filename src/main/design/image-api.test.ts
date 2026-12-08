import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageApiSettings, parseApiImage, requestApiImage, type ResolvedImageApi } from './image-api';
import { imageBytes } from './image-bytes';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c4xkAAAAASUVORK5CYII=';
const image = imageBytes(Buffer.from(png, 'base64'));
const openai: ResolvedImageApi = { provider: 'openai', model: 'gpt-image-2.6-flare', apiKey: 'fake', credentialVersion: 'fixture' };
const google: ResolvedImageApi = { ...openai, provider: 'google', model: 'gemini-nano-banana-2.1' };
const params = { width: 800, height: 600, prompt: 'Blue star', refs: [] };
const signal = new AbortController().signal;

it('OpenAI generation 发出单图 JSON 请求并解析 b64_json', async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: png }] }));
  await expect(requestApiImage(openai, params, signal, send)).resolves.toEqual(image);
  const [url, request] = send.mock.calls[0];
  expect(url).toBe('https://api.openai.com/v1/images/generations');
  expect(request).toMatchObject({ method: 'POST', redirect: 'error', signal, headers: { Authorization: 'Bearer fake' } });
  expect(JSON.parse(String(request?.body))).toMatchObject({ model: openai.model, n: 1, quality: 'medium', size: '1536x1024' });
});

it('OpenAI edits 通过 multipart 发送参考图和原生 mask', async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: png }] }));
  await expect(requestApiImage(openai, { ...params, refs: [image, image], mask: image }, signal, send)).resolves.toEqual(image);
  const [url, request] = send.mock.calls[0];
  expect(url).toBe('https://api.openai.com/v1/images/edits');
  const form = request?.body as FormData;
  expect(form.getAll('image[]')).toHaveLength(2);
  const mask = form.get('mask') as File;
  expect(mask.name).toBe('mask.png');
  expect(mask.type).toBe('image/png');
  expect(Buffer.from(await mask.arrayBuffer())).toEqual(image.bytes);
});

it('Gemini Interactions 发送图片参考数据，读取 model_output 并兼容 output_image', async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({
    steps: [
      { type: 'thought', content: [{ type: 'image', data: 'must-be-ignored' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'ok' }, { type: 'image', data: png }] },
    ],
  }));
  await expect(requestApiImage(google, { ...params, refs: [image] }, signal, send)).resolves.toEqual(image);
  const [url, request] = send.mock.calls[0];
  expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
  expect(request?.headers).toMatchObject({ 'x-goog-api-key': 'fake' });
  expect(JSON.parse(String(request?.body))).toMatchObject({
    model: google.model, store: false, response_format: { type: 'image', image_size: '1K', aspect_ratio: '3:2' },
    input: [{ type: 'text', text: params.prompt }, { type: 'image', mime_type: 'image/png', data: png }],
  });
  expect(parseApiImage('google', { output_image: { data: png, mime_type: 'image/png' } })).toEqual(image);
});

it('HTTP 错误只返回状态且不重试，拒绝 URL、非图片数据和缺失结果', async () => {
  const send = vi.fn<typeof fetch>(async () => new Response('fake credential in provider error body', { status: 503 }));
  await expect(requestApiImage(google, params, signal, send)).rejects.toMatchObject({
    code: 'IMAGE_API_FAILED', message: '图片 API 调用失败（HTTP 503）', retryable: true,
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(() => parseApiImage('openai', { data: [{ url: 'https://example.com/image' }] })).toThrow(/未返回/);
  expect(() => parseApiImage('google', { output_image: { data: '!!!' } })).toThrow(/未返回/);
  expect(() => parseApiImage('google', { output_image: { data: 'bm90IGEgdmFsaWQgaW1hZ2UgYnl0ZSBzdHJpbmc=' } })).toThrow(/格式/);
});

describe('图片 API 密钥配置', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'design-image-api-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const backend = {
    isEncryptionAvailable: () => true,
    encryptString: (key: string) => Buffer.from(key.split('').reverse().join('')),
    decryptString: (cipher: Buffer) => cipher.toString().split('').reverse().join(''),
  };

  it('safeStorage 密文落盘，读接口不给出密钥，省略保留，null 清除', async () => {
    const settings = new ImageApiSettings(dir, backend);
    const input = { provider: 'openai', model: openai.model } as const;
    expect(settings.set({ ...input, apiKey: 'fixture-secret' })).toEqual({ ...input, hasApiKey: true });
    const disk = await readFile(join(dir, 'design-image-api.json'), 'utf8');
    expect(disk).not.toContain('fixture-secret');
    expect(disk).toContain(backend.encryptString('fixture-secret').toString('base64'));
    expect(new ImageApiSettings(dir, backend).list()[0]).toEqual({ ...input, hasApiKey: true });
    settings.set({ ...input, model: 'gpt-image-2.6-sunburst' });
    expect(settings.resolve('openai').apiKey).toBe('fixture-secret');
    expect(settings.set({ ...input, apiKey: null })).toEqual({ ...input, hasApiKey: false });
    expect(() => settings.resolve('openai')).toThrow(/配置图片 API 密钥/);
  });

  it('清除密钥时移除旧版备份，主文件缺失或损坏时不会回退', async () => {
    const file = join(dir, 'design-image-api.json');
    const backup = `${file}.bak`;
    const settings = new ImageApiSettings(dir, backend);
    const input = { provider: 'openai', model: openai.model } as const;
    settings.set({ ...input, apiKey: 'fixture-secret' });
    const old = await readFile(file);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    await writeFile(backup, old);
    settings.set({ ...input, apiKey: null });
    await expect(stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(backup, old);
    for (const damaged of [true, false]) {
      if (damaged) await writeFile(file, 'malformed JSON');
      else await rm(file);
      expect(settings.list()[0]).toEqual({ ...input, hasApiKey: false });
      expect(() => settings.resolve('openai')).toThrow(/配置图片 API 密钥/);
    }
    expect(new ImageApiSettings(dir, backend).list()[0].hasApiKey).toBe(false);
    await expect(stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('拒绝无报价模型和不安全的密钥存储后端', () => {
    const storage = new ImageApiSettings(dir, { ...backend, getSelectedStorageBackend: () => 'basic_text' });
    expect(() => storage.set({ provider: 'openai', model: 'unknown' })).toThrow(/暂无报价/);
    expect(() => storage.set({ provider: 'openai', model: openai.model, apiKey: 'fixture' })).toThrow(/系统密钥库/);
  });
});
