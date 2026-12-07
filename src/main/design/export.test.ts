import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { build } from 'vite';
import { sanitizeCss, scopeCustomCss } from '@shared/design/sanitize';
import { sampleSpec } from '@shared/design/test-fixture';
import type { CandidateCard } from '@shared/design/types';
import { exportDesign } from './export';

let dir: string;
const card: CandidateCard = {
  id: 'a', kind: 'candidate', origin: 'local', spec: sampleSpec(), annotations: [], createdAt: 0, x: 0, y: 0,
};
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'triumvir-design-export-')); });
afterEach(() => rm(dir, { recursive: true, force: true }));

it('为内联启动数据追加 CSP 哈希并保留原运行时', async () => {
  const runtime = join(dir, 'runtime');
  await expect(exportDesign(card, {}, 'html', dir, runtime)).rejects.toMatchObject({ code: 'RUNTIME_MISSING' });
  await mkdir(runtime);
  const runtimeCode = 'window.test = window.__DESIGN_BOOT__;\n';
  const hash = (code: string) => createHash('sha256').update(code).digest('base64');
  const policy = `default-src 'none'; script-src 'self' 'sha256-${hash(runtimeCode)}'; style-src 'unsafe-inline'; img-src data: blob:`;
  const source = [
    '<!doctype html>',
    '<html lang="zh-CN"><head>',
    `  <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
    '</head><body>',
    '  <div id="app"></div>',
    '  <!--design-boot-->',
    `  <script>${runtimeCode}</script>`,
    '</body></html>',
  ].join('\n');
  await writeFile(join(runtime, 'preview.html'), source);
  const mockData = { demo: '</script><script>alert(1)</script>' };
  const exported = await exportDesign(card, mockData, 'html', dir, runtime);
  expect(exported.files).toEqual(['preview.html']);
  const result = await readFile(join(exported.dir, 'preview.html'), 'utf8');
  const scripts = [...result.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  expect(scripts).toEqual([expect.stringMatching(/^window\.__DESIGN_BOOT__ = .+;$/), runtimeCode]);
  expect(JSON.parse(scripts[0].slice('window.__DESIGN_BOOT__ = '.length, -1))).toEqual({
    spec: card.spec, mockData, pageId: 'dashboard',
  });
  expect(result).toBe(source.replace('<!--design-boot-->', () => `<script>${scripts[0]}</script>`)
    .replace(`'sha256-${hash(runtimeCode)}';`, `'sha256-${hash(runtimeCode)}' 'sha256-${hash(scripts[0])}';`));

  await writeFile(join(runtime, 'preview.html'), source.replace(runtimeCode, '其他脚本'));
  await expect(exportDesign(card, {}, 'html', dir, runtime)).rejects.toMatchObject({ code: 'RUNTIME_INVALID' });
});

it('React 项目包含本地组件、内容、CSS tokens 与 Vite 入口', async () => {
  const exported = await exportDesign(card, { demo: true }, 'react', dir, join(dir, 'nonexistent'));
  const pkg = JSON.parse(await readFile(join(exported.dir, 'package.json'), 'utf8'));
  expect(pkg.scripts).toMatchObject({ dev: 'vite', build: 'vite build' });
  expect(exported.files).toContain(join('src', 'components', 'CandleChartBlock.tsx'));
  expect(await readFile(join(exported.dir, 'src', 'style.css'), 'utf8')).toContain('--ds-color-primary: #2f6bff');
  expect(await readFile(join(exported.dir, 'src', 'content.ts'), 'utf8')).toContain('"demo": true');
  await symlink(join(process.cwd(), 'node_modules'), join(exported.dir, 'node_modules'), 'junction');
  await build({ root: exported.dir, configFile: false, logLevel: 'silent' });
  expect(await readFile(join(exported.dir, 'dist', 'index.html'), 'utf8')).toContain('/assets/');
});

it('React 导出在写入源码前净化 HTML 和 CSS，再按安全上下文展开 token', async () => {
  const spec = sampleSpec();
  spec.tokens.font.family = '"Segoe UI", system-ui';
  spec.custom = [
    {
      id: 'example',
      html: '<main onclick="marker-event"><unknown><sub>保留子节点</sub></unknown>' +
        '<script>marker-script</script><img src="image" onerror="marker-error">' +
        '<a href="javascript:marker-link">文字</a>' +
        '<abbr data-label="{{font.family}}" title="{{font.family}}" style="color: {{color.primary}}">样式</abbr>' +
        '<span style="background: u/**/rl(https://styles.invalid/marker)">无外链</span></main>',
      css: '@import "https://styles.invalid/marker"; .bad { background: url(https://styles.invalid/marker); }',
    },
    {
      id: 'safe',
      html: '<div class="summary">摘要</div>',
      css: '.summary { color: {{color.primary}}; }',
    },
    { id: 'bad-braces', html: '<div>内容</div>', css: '.inside {} } .outside {}' },
  ];
  const exported = await exportDesign({ ...card, spec }, {}, 'react', dir, dir);
  const source = await readFile(join(exported.dir, 'src', 'content.ts'), 'utf8');
  expect(source).not.toMatch(/marker-|styles\.invalid|<script|on(?:click|error)=|javascript:|url\s*\(|\.outside/);
  expect(source).toContain('<main><sub>保留子节点</sub>文字');
  expect(source).toContain('data-label=\\"&quot;Segoe UI&quot;, system-ui\\"');
  expect(source).toContain('style=\\"color: #2f6bff\\"');
  expect(source).toContain('@scope ([data-custom-id=\\"safe\\"])');
  expect(source).toContain('.summary { color: #2f6bff; }');
  const customComponent = await readFile(join(exported.dir, 'src', 'components', 'Custom.tsx'), 'utf8');
  expect(customComponent).toContain('sandbox=""');
});

it.each([
  ['LF', '\n'],
  ['CR', '\r'],
  ['FF', '\f'],
])('共享净化和 React 导出均拒绝 CSS 字符串内的 %s', async (_label, newline) => {
  const css = `.a{content:"${newline}}} .victim{display:none} .b{content:"}`;
  expect(sanitizeCss(css)).toBe('');
  expect(scopeCustomCss(css, 'broken')).toBe('');

  const spec = sampleSpec();
  spec.custom = [{ id: 'broken', html: '<span class="a">内容</span>', css }];
  const exported = await exportDesign({ ...card, spec }, {}, 'react', dir, dir);
  const source = await readFile(join(exported.dir, 'src', 'content.ts'), 'utf8');
  expect(source).not.toContain('.victim');
  expect(source).toContain('"css": ""');
  expect(source).toContain('内容');
});

it('共享净化拒绝未闭合的字符串，仍接受完整字符串中的花括号', () => {
  const unclosed = '.a{content:"未闭合}';
  expect(sanitizeCss(unclosed)).toBe('');
  expect(scopeCustomCss(unclosed, 'broken')).toBe('');
  expect(scopeCustomCss('.a{content:"}"}\n.b{color:red}', 'safe')).toContain('.a{content:"}"}\n.b{color:red}');
  expect(sanitizeCss('.a{content:"/*\n*/"}')).toBe('');
  expect(scopeCustomCss('.a{content:"{{font.family}}"}', 'broken', () => '\n')).toBe('');
});
