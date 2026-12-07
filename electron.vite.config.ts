import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const alias = { '@shared': resolve('src/shared') };

/**
 * 设计预览（preview.html）：
 * - 运行在 sandbox="allow-scripts"（无同源）的 iframe 里，文档是不透明源。生产环境从 file:// 加载时，
 *   Chromium 不允许不透明源文档再加载 file:// 子资源（module 和普通脚本都不行），
 *   所以构建时把运行时脚本内联进 preview.html，CSP 用该脚本的 sha256 放行。产物只有 preview.html 一个文件。
 * - 内联脚本前留有 <!--design-boot--> 标记：导出 HTML 时在这里插入 <script src="./boot.js"></script>（CSP 'self' 放行）。
 * - 开发时 Vite 需要内联脚本和 HMR 连接，只在 dev 下放宽 CSP。
 */
function designPreview(): Plugin {
  let serve = false;
  return {
    name: 'triumvir-design-preview',
    configResolved(c) {
      serve = c.command === 'serve';
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!serve || !ctx.path.endsWith('preview.html')) return html;
        return html.replace(
          "script-src 'self'",
          "script-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*; connect-src ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*",
        );
      },
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const html = bundle['preview.html'];
        const chunk = Object.values(bundle).find((c) => c.type === 'chunk' && c.isEntry && c.name === 'preview');
        if (!html || html.type !== 'asset' || !chunk || chunk.type !== 'chunk') return;
        if (chunk.imports.length || chunk.dynamicImports.length) {
          this.error('设计预览入口不能依赖其他 chunk（主界面代码不要引用 design-runtime 的运行时代码）');
        }
        // 内联脚本里不能出现 </script
        const code = chunk.code.replace(/<\/script/gi, '<\\/script');
        const hash = createHash('sha256').update(code).digest('base64');
        let out = String(html.source)
          .replace(/<script type="module" crossorigin src="[^"]*"><\/script>\s*/, '')
          .replace("script-src 'self'", `script-src 'self' 'sha256-${hash}'`);
        // 用函数作替换值：代码里的 $& / $' 等不能被当成替换模式（否则内联脚本与哈希不一致）
        out = out.replace('</body>', () => `    <!--design-boot-->\n    <script>${code}</script>\n  </body>`);
        html.source = out;
        delete bundle[chunk.fileName];
      },
    },
  };
}

export default defineConfig({
  main: { resolve: { alias } },
  preload: { resolve: { alias } },
  renderer: {
    resolve: { alias },
    plugins: [react(), designPreview()],
    // 预览 iframe 是不透明源，开发时请求 Vite 的模块要带 CORS 头
    server: { cors: true },
    build: {
      // 预览入口必须是单个自包含脚本（构建后内联进 preview.html）；Electron 本身支持 modulepreload，不需要 polyfill
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          preview: resolve('src/renderer/preview.html'),
        },
      },
    },
  },
});
