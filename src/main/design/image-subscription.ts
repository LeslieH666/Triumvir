import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { DesignRoute } from '@shared/design/types';
import type { AgentAdapter } from '../agents/types';
import { ImageCapacityError, ImageSubagentUnavailableError } from '../agents/antigravity';
import { DesignFailure, designAgentFailure } from './errors';
import { imageBytes, type RasterImage } from './image-bytes';

const THREAD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function entries(dir: string): Promise<string[]> {
  return readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

export async function subscriptionImage(adapter: AgentAdapter, route: DesignRoute, prompt: string,
  refs: RasterImage[], cwd: string, signal: AbortSignal,
  codexImages = join(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')), 'generated_images'),
): Promise<RasterImage> {
  const referencePaths = await Promise.all(refs.map(async (ref, index) => {
    const file = join(cwd, `reference-${index + 1}.${ref.extension}`);
    await writeFile(file, ref.bytes, { flag: 'wx', signal });
    return file;
  }));
  // 生图使用新线程。开始前已存在的线程目录均不能成为此次产物。
  const before = route.agent === 'codex' ? new Set(await entries(codexImages)) : undefined;
  const tool = route.agent === 'codex' ? '内置 image_gen' : 'invoke_subagent(image-generator) 并让子 Agent 使用 generate_image';
  const request = [
    `仅调用一次${tool}生成一张位图。不要调用其他工具，不要写代码或复制文件，不要重试。`,
    prompt,
    referencePaths.length ? `将以下本地图片作为参考图传给生图工具：${JSON.stringify(referencePaths)}` : '',
  ].join('\n');
  let thread: string | undefined;
  let file: string | undefined;
  try {
    for await (const event of adapter.run({
      prompt: request, cwd, readOnly: true, model: route.agent === 'codex' ? route.model : undefined,
    }, { mcpUrl: '', signal, designImage: { referencePaths }, requestPermission: async () => false })) {
      signal.throwIfAborted();
      if (event.kind === 'session') thread = event.sessionId;
      if (event.kind === 'tool' && route.agent === 'codex') {
        throw new DesignFailure('UNEXPECTED_TOOL', 'Codex 生图会话尝试使用额外工具');
      }
      if (event.kind !== 'done') continue;
      if (before && thread && THREAD_ID.test(thread) && !before.has(thread)) {
        const dir = join(codexImages, thread);
        if ((await lstat(dir).catch(() => undefined))?.isDirectory()) {
          const images = (await entries(dir)).filter((name) => /\.(?:png|jpe?g|webp)$/i.test(name)).sort();
          if (images.length) file = join(dir, images[0]);
        }
      } else if (!before) {
        file = event.media?.find((media) => media.kind === 'image' && isAbsolute(media.path))?.path;
      }
    }
  } catch (error) {
    if (error instanceof DesignFailure) throw error;
    if (error instanceof ImageCapacityError || error instanceof ImageSubagentUnavailableError) throw new DesignFailure('PROVIDER_UNAVAILABLE', error.message, true);
    throw designAgentFailure(error, `${route.agent === 'codex' ? 'Codex' : 'Antigravity'} 订阅生图失败，请检查登录状态和额度`);
  }
  if (!file) throw new DesignFailure('IMAGE_MISSING', '订阅通道未返回新生成的图片', true);
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > 20 * 1024 * 1024) throw new DesignFailure('INVALID_ASSET', '生成图片不可读取或超过 20 MB');
  return imageBytes(await readFile(file, { signal }));
}
