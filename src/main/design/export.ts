import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CandidateCard, MockData, UiExportFormat } from '@shared/design/types';
import { DesignFailure } from './errors';
import { reactFiles } from './react-export';

export async function bootDesignRuntime(runtimeDir: string, data: unknown): Promise<string> {
  const html = await readFile(join(runtimeDir, 'preview.html'), 'utf8').catch(() => {
    throw new DesignFailure('RUNTIME_MISSING', '找不到设计预览文件，请先重新构建或更新 Triumvir 后重试', true);
  });
  const bootMarker = '<!--design-boot-->';
  const policy = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]+)(")/i;
  const scriptSource = /(^|;\s*)(script-src\s+[^;]+)/i;
  const csp = policy.exec(html)?.[2];
  const scriptDirective = csp && scriptSource.exec(csp)?.[2];
  const runtime = /<!--design-boot-->\s*<script>([\s\S]+?)<\/script>/i.exec(html)?.[1];
  if (!runtime || !scriptDirective?.split(/\s+/).includes(scriptHash(runtime))) {
    throw new DesignFailure('RUNTIME_INVALID', 'HTML 预览文件已损坏或版本不匹配，请重新构建或更新 Triumvir', true);
  }
  const json = JSON.stringify(data).replaceAll('<', '\\u003c');
  const boot = `window.__DESIGN_BOOT__ = ${json};`;
  // 保持运行时脚本的字节和现有 CSP 哈希，只给导出数据追加一个独立的哈希。
  return html.replace(policy, (_tag, start: string, content: string, end: string) =>
    start + content.replace(scriptSource, (directive) => `${directive.trimEnd()} ${scriptHash(boot)}`) + end,
  ).replace(bootMarker, () => `<script>${boot}</script>`);
}

function scriptHash(script: string): string {
  // HTML 解析器统一行尾，CSP 按解析后的脚本内容计算哈希。
  return `'sha256-${createHash('sha256').update(script.replace(/\r\n?/g, '\n')).digest('base64')}'`;
}

export async function exportDesign(card: CandidateCard, mockData: MockData, format: UiExportFormat,
  selectedDir: string, runtimeDir: string,
): Promise<{ dir: string; files: string[] }> {
  const files = format === 'html'
    ? new Map([['preview.html', await bootDesignRuntime(runtimeDir, { spec: card.spec, mockData, pageId: card.spec.pages[0].id })]])
    : reactFiles(card.spec, mockData);
  return writeDesignExport(selectedDir, format, files);
}

export async function writeDesignExport(selectedDir: string, format: string, files: Map<string, string | Buffer>):
  Promise<{ dir: string; files: string[] }> {
  const dir = await mkdtemp(join(selectedDir, `triumvir-${format}-`));
  try {
    for (const [relative, content] of files) {
      const file = join(dir, relative);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content, { flag: 'wx' });
    }
    return { dir, files: [...files.keys()] };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
