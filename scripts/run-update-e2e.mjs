// npm run e2e:update -- <参数>：用 vite ssrLoadModule 加载 TS 脚本（带 @shared 别名），与 smoke:remote 同一方式。
import { resolve } from 'node:path';
import { createServer } from 'vite';

const server = await createServer({
  root: process.cwd(),
  configFile: false,
  logLevel: 'error',
  resolve: { alias: { '@shared': resolve('src/shared') } },
  server: { middlewareMode: true },
});
let code = 1;
try {
  const mod = await server.ssrLoadModule('/scripts/github-update-e2e.ts');
  code = await mod.main(process.argv.slice(2));
} catch (err) {
  console.error(`✗ 端到端验证失败：${err instanceof Error ? err.stack || err.message : String(err)}`);
} finally {
  await server.close();
}
process.exit(code);
