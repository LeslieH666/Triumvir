import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '..');
const builtins = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);
const externals = new Set([
  '@anthropic-ai/claude-agent-sdk',
  '@openai/codex-sdk',
]);

await build({
  root,
  configFile: false,
  logLevel: 'info',
  resolve: {
    alias: {
      '@shared': resolve(root, 'src/shared'),
    },
  },
  build: {
    outDir: resolve(root, 'out/host'),
    emptyOutDir: true,
    target: 'node20',
    ssr: resolve(root, 'src/host/index.ts'),
    minify: false,
    sourcemap: false,
    rollupOptions: {
      external: (id) =>
        builtins.has(id) ||
        externals.has(id) ||
        id.startsWith('@anthropic-ai/claude-agent-sdk/') ||
        id.startsWith('@openai/codex-sdk/'),
      output: {
        format: 'cjs',
        entryFileNames: 'host.cjs',
        codeSplitting: false,
      },
    },
  },
  ssr: {
    noExternal: true,
    external: ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk'],
  },
});
