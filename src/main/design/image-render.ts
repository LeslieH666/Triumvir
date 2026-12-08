import { BrowserWindow } from 'electron';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageCard, ImageComposition, ImageRect } from '@shared/design/types';
import { DesignFailure } from './errors';
import { bootDesignRuntime, writeDesignExport } from './export';
import { assertBitmapDimensions, imageDataUrl, type RasterImage } from './image-bytes';
import type { ImageRasterizer } from './image-generate';
import { assertEmbeddedBitmapSizes } from './image-svg';
import type { DesignStore } from './store';

type Size = Pick<ImageRect, 'width' | 'height'>;
const blank = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">';

async function isolated<T>(run: (window: BrowserWindow) => Promise<T>): Promise<T> {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: 'design-image-runtime', sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(window),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new DesignFailure('TIMEOUT', '图片渲染超时，请重试', true)), 30_000);
      }),
    ]);
  } catch (error) {
    if (error instanceof DesignFailure) throw error;
    throw new DesignFailure('IMAGE_RENDER_FAILED', '无法渲染图片，请检查素材格式及预览运行时', true);
  } finally {
    clearTimeout(timeout);
    window.destroy();
  }
}

function pngResult(url: unknown): RasterImage {
  if (typeof url !== 'string' || !url.startsWith('data:image/png;base64,')) {
    throw new DesignFailure('IMAGE_RENDER_FAILED', '图片运行时未输出 PNG', true);
  }
  const bytes = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new DesignFailure('IMAGE_RENDER_FAILED', '图片运行时输出的 PNG 无效', true);
  }
  return { bytes, mime: 'image/png', extension: 'png' };
}

function rasterCanvas({ source, size, crop, fit, cropSize }: { source: string; size: Size; crop?: ImageRect; fit?: boolean; cropSize?: Size }): Promise<string> {
  return (async () => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement('canvas');
    const scale = fit ? Math.min(size.width / image.naturalWidth, size.height / image.naturalHeight, 1) : 1;
    const width = fit ? Math.max(1, Math.round(image.naturalWidth * scale)) : size.width;
    const height = fit ? Math.max(1, Math.round(image.naturalHeight * scale)) : size.height;
    canvas.width = cropSize?.width ?? crop?.width ?? width;
    canvas.height = cropSize?.height ?? crop?.height ?? height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    if (crop) {
      const sx = image.naturalWidth / size.width;
      const sy = image.naturalHeight / size.height;
      context.drawImage(image, crop.x * sx, crop.y * sy, crop.width * sx, crop.height * sy, 0, 0, canvas.width, canvas.height);
    } else {
      context.drawImage(image, 0, 0, width, height);
    }
    return canvas.toDataURL('image/png');
  })();
}

export class ChromiumImageRenderer implements ImageRasterizer {
  constructor(private readonly runtimeDir: string) {}

  async raster(source: string, size: Size, crop?: ImageRect, fit = false, cropSize?: Size): Promise<RasterImage> {
    const bitmap = /^data:(image\/(?!svg\+xml)[^;,]+);base64,/i.exec(source);
    if (bitmap) assertBitmapDimensions(Buffer.from(source.slice(bitmap[0].length), 'base64'), bitmap[1].toLowerCase());
    const svgHeader = 'data:image/svg+xml;base64,';
    if (source.startsWith(svgHeader)) {
      assertEmbeddedBitmapSizes(Buffer.from(source.slice(svgHeader.length), 'base64').toString('utf8'));
    }
    return isolated(async (window) => {
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(blank)}`);
      return pngResult(await window.webContents.executeJavaScript(`(${rasterCanvas.toString()})(${JSON.stringify({ source, size, crop, fit, cropSize })})`));
    });
  }

  async composition(composition: ImageComposition, assets: Record<string, string>): Promise<RasterImage> {
    return pngResult(await this.render(composition, assets, 'png'));
  }

  async render(composition: ImageComposition, assets: Record<string, string>, format: 'png' | 'svg'): Promise<string> {
    const urls = Object.fromEntries(await Promise.all(Object.entries(assets).map(async ([id, url]) => {
      if (!/^data:image\/(?:avif|bmp);/.test(url)) return [id, url] as const;
      // Older imports include these formats; normalize them for the preview runtime's image allowlist.
      const image = await this.raster(url, { width: composition.width, height: composition.height }, undefined, true);
      return [id, imageDataUrl(image)] as const;
    })));
    const html = await bootDesignRuntime(this.runtimeDir, { image: { composition, assets: urls } });
    const dir = await mkdtemp(join(tmpdir(), 'triumvir-image-render-'));
    try {
      const file = join(dir, 'preview.html');
      await writeFile(file, html, { flag: 'wx', mode: 0o600 });
      return await isolated(async (window) => {
        await window.loadFile(file);
        const result: unknown = await window.webContents.executeJavaScript(`(async () => {
          const image = window.__DESIGN_IMAGE__;
          if (!image) return null;
          await image.ready;
          return image.${format}();
        })()`);
        if (typeof result !== 'string' || (format === 'svg' && !result.startsWith('<svg '))) {
          throw new DesignFailure('RUNTIME_INVALID', '设计预览运行时未返回图片，请重新构建或更新 Triumvir', true);
        }
        return result;
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function exportImage(store: DesignStore, projectId: string, card: ImageCard, renderer: ChromiumImageRenderer,
  format: 'png' | 'svg', selectedDir: string,
): Promise<{ dir: string; files: string[] }> {
  const ids = new Set(card.composition.layers.flatMap((layer) =>
    layer.kind === 'image' ? [layer.assetId] : layer.kind === 'ai' && layer.resultAssetId ? [layer.resultAssetId] : []));
  const assets = Object.fromEntries(await Promise.all([...ids].map(async (id) => [id, await store.assetUrl(projectId, id)])));
  const result = await renderer.render(card.composition, assets, format);
  return writeDesignExport(selectedDir, format, new Map([[`image.${format}`, format === 'png' ? pngResult(result).bytes : result]]));
}
