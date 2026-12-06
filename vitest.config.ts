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
    ],
  },
});
