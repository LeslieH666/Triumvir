import { defineProject } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

/**
 * renderer 的测试项目（jsdom + React Testing Library）。
 * 单独运行：npx vitest run -c src/renderer/vitest.config.ts
 * 或在根 vitest.config.ts 中：test: { projects: ['src/renderer/vitest.config.ts', …] }
 */
export default defineProject({
  root: r('.'),
  plugins: [react()],
  resolve: { alias: { '@shared': r('../shared') } },
  test: {
    name: 'renderer',
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
  },
});
