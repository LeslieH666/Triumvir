import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: { '@shared': resolve('src/shared') } },
        test: { name: 'main', environment: 'node', include: ['src/main/**/*.test.ts'] },
      },
      'src/renderer/vitest.config.ts',
      {
        // 设计预览运行时（纯 DOM）：骨架组件快照、净化、postMessage
        resolve: { alias: { '@shared': resolve('src/shared') } },
        test: { name: 'design-runtime', environment: 'jsdom', include: ['src/design-runtime/**/*.test.ts'] },
      },
    ],
  },
});
