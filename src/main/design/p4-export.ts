import { BrowserWindow } from 'electron';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrandCard, BrandExportFormat, SlidesCard, SlidesExportFormat, SlidesRenderInput } from '@shared/design/types';
import { DesignFailure } from './errors';
import { bootDesignRuntime, writeDesignExport } from './export';
import type { ChromiumImageRenderer } from './image-render';
import { safeSvg } from './image-svg';
import type { DesignStore } from './store';

export async function printSlides(html: string, aspectRatio: SlidesCard['spec']['aspectRatio'], signal?: AbortSignal): Promise<Buffer> {
  const checkCancelled = () => {
    if (signal?.aborted) throw new DesignFailure('CANCELLED', '幻灯片 PDF 导出已取消', true);
  };
  checkCancelled();
  const dir = await mkdtemp(join(tmpdir(), 'triumvir-slides-'));
  let window: BrowserWindow | undefined;
  let cleanup = () => {};
  try {
    const file = join(dir, 'preview.html');
    await writeFile(file, html, { flag: 'wx', mode: 0o600 });
    checkCancelled();
    const preview = window = new BrowserWindow({
      show: false,
      webPreferences: { partition: 'design-slides-runtime', sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, webSecurity: true },
    });
    preview.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    preview.webContents.on('will-navigate', (event) => event.preventDefault());
    const interrupted = new Promise<never>((_resolve, reject) => {
      const failed = () => reject(new DesignFailure('SLIDES_EXPORT_FAILED', '幻灯片预览渲染进程意外退出', true));
      const cancel = () => {
        reject(new DesignFailure('CANCELLED', '幻灯片 PDF 导出已取消', true));
        if (!preview.isDestroyed()) preview.destroy();
      };
      const timeout = setTimeout(() => reject(new DesignFailure('TIMEOUT', '幻灯片 PDF 导出超时', true)), 30_000);
      const contents = preview.webContents;
      contents.once('render-process-gone', failed);
      preview.once('closed', failed);
      signal?.addEventListener('abort', cancel, { once: true });
      cleanup = () => {
        clearTimeout(timeout);
        if (!contents.isDestroyed()) contents.removeListener('render-process-gone', failed);
        preview.removeListener('closed', failed);
        signal?.removeEventListener('abort', cancel);
      };
    });
    return await Promise.race([
      (async () => {
        await preview.loadFile(file);
        const ready = await preview.webContents.executeJavaScript(`(async () => {
          if (!window.__DESIGN_SLIDES__?.ready) return false;
          await window.__DESIGN_SLIDES__.ready;
          return true;
        })()`);
        if (ready !== true) throw new DesignFailure('RUNTIME_INVALID', '预览运行时尚未支持幻灯片导出', true);
        return preview.webContents.printToPDF({
          pageSize: { width: (aspectRatio === '4:3' ? 960 : 1280) / 96, height: 720 / 96 },
          preferCSSPageSize: true, printBackground: true, margins: { top: 0, bottom: 0, left: 0, right: 0 },
        });
      })(),
      interrupted,
    ]);
  } catch (error) {
    if (error instanceof DesignFailure) throw error;
    throw new DesignFailure('SLIDES_EXPORT_FAILED', '无法导出幻灯片 PDF，请检查预览运行时', true);
  } finally {
    cleanup();
    if (window && !window.isDestroyed()) window.destroy();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function exportSlides(store: DesignStore, projectId: string, card: SlidesCard, format: SlidesExportFormat,
  selectedDir: string, runtimeDir: string, signal?: AbortSignal,
): Promise<{ dir: string; files: string[] }> {
  const ids = new Set(card.spec.slides.flatMap(({ imageAssetId }) => imageAssetId ? [imageAssetId] : []));
  const assets = Object.fromEntries(await Promise.all([...ids].map(async (id) => [id, await store.assetUrl(projectId, id)])));
  const slides: SlidesRenderInput = { spec: card.spec, assets, mode: format === 'pdf' ? 'print' : 'document' };
  const html = await bootDesignRuntime(runtimeDir, { slides });
  const content = format === 'html' ? html : await printSlides(html, card.spec.aspectRatio, signal);
  if (format === 'pdf' && signal?.aborted) throw new DesignFailure('CANCELLED', '幻灯片 PDF 导出已取消', true);
  return writeDesignExport(selectedDir, format, new Map([[`slides.${format}`, content]]));
}

export async function exportBrand(store: DesignStore, projectId: string, card: BrandCard, format: BrandExportFormat,
  renderer: ChromiumImageRenderer, selectedDir: string,
): Promise<{ dir: string; files: string[] }> {
  const { logo, name, palette, fonts } = card.spec;
  if (format === 'tokens-json') {
    return writeDesignExport(selectedDir, format, new Map([['tokens.json', JSON.stringify({ name, palette, fonts }, null, 2) + '\n']]));
  }
  const svg = safeSvg(logo.kind === 'svg' ? logo.svg : Buffer.from(
    (await store.assetUrl(projectId, logo.assetId)).replace(/^data:image\/svg\+xml;base64,/, ''), 'base64',
  ).toString('utf8'));
  if (format === 'svg') return writeDesignExport(selectedDir, format, new Map([['logo.svg', svg]]));
  const png = await renderer.raster(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, { width: 1024, height: 1024 }, undefined, true);
  return writeDesignExport(selectedDir, format, new Map([['logo.png', png.bytes]]));
}
