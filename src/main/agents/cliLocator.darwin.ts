import { posix } from 'node:path';
import type { CliAgentId, CliCandidate, CliLocatorDeps } from './cliLocator';
import { compareSemverDesc, findFilesBounded, isRegularFile, safeReaddir } from './cliLocator';

const SHELL_TIMEOUT_MS = 5000;

export interface DarwinShellCacheState {
  gen: Map<CliAgentId, number>;
  values: Map<CliAgentId, { gen: number; value: string | null }>;
  inflight: Map<CliAgentId, { gen: number; promise: Promise<string | null> }>;
}

export function createDarwinShellCache(): DarwinShellCacheState {
  return {
    gen: new Map(),
    values: new Map(),
    inflight: new Map(),
  };
}

export function invalidateDarwinShellCache(cache: DarwinShellCacheState, agent?: CliAgentId): void {
  const targets: CliAgentId[] = agent ? [agent] : ['claude', 'codex'];
  for (const a of targets) {
    cache.gen.set(a, (cache.gen.get(a) ?? 0) + 1);
    cache.values.delete(a);
    cache.inflight.delete(a);
  }
}

/**
 * macOS 登录 shell PATH 查找：GUI 应用不继承 shell PATH，通过 `$SHELL -lic 'command -v <agent>'` 获取。
 * 并发调用共享同一个 Promise；清缓存递增代数，旧结果不会写回。
 */
export async function findInDarwinLoginShell(
  agent: CliAgentId,
  deps: CliLocatorDeps,
  cache: DarwinShellCacheState,
  timeoutMs = SHELL_TIMEOUT_MS,
): Promise<string | null> {
  const curGen = cache.gen.get(agent) ?? 0;
  const cached = cache.values.get(agent);
  if (cached && cached.gen === curGen) return cached.value;

  const running = cache.inflight.get(agent);
  if (running && running.gen === curGen) return running.promise;

  const shellBin = deps.env.SHELL?.trim() || '/bin/zsh';
  const effectiveTimeout = Math.max(1, Math.min(SHELL_TIMEOUT_MS, timeoutMs));
  const promise = (async (): Promise<string | null> => {
    let found: string | null = null;
    try {
      const { stdout } = await deps.exec(shellBin, ['-lic', `command -v ${agent}`], {
        timeout: effectiveTimeout,
        windowsHide: true,
        env: deps.env,
      });
      // 交互式登录 shell 可能在真实输出前打印欢迎语，只取最后一行以 / 开头的绝对路径
      const lines = String(stdout ?? '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('/'));
      if (lines.length > 0) {
        found = lines[lines.length - 1];
      }
    } catch {
      found = null;
    }
    if ((cache.gen.get(agent) ?? 0) === curGen) {
      cache.values.set(agent, { gen: curGen, value: found });
    }
    return found;
  })().finally(() => {
    if (cache.inflight.get(agent)?.promise === promise) {
      cache.inflight.delete(agent);
    }
  });

  cache.inflight.set(agent, { gen: curGen, promise });
  return promise;
}

/** 从 env.PATH 收集候选项（作为登录 shell 查找的补充） */
export function collectDarwinEnvPathCandidates(agent: CliAgentId, deps: CliLocatorDeps): CliCandidate[] {
  const raw = deps.env.PATH ?? '';
  const out: CliCandidate[] = [];
  for (const dir of raw.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    out.push({ path: posix.join(trimmed, agent), source: 'path' });
  }
  return out;
}

/** 收集 macOS 常见位置（不含需子进程探测的 npm prefix） */
export function collectDarwinFastCommonCandidates(agent: CliAgentId, deps: CliLocatorDeps): CliCandidate[] {
  const home = deps.home;
  const out: CliCandidate[] = [];
  const fastPrefixes = collectDarwinFastNpmPrefixes(deps);

  if (agent === 'claude') {
    out.push(
      { path: posix.join(home, '.local', 'bin', 'claude'), source: 'common' },
      { path: posix.join(home, '.claude', 'local', 'claude'), source: 'common' },
      { path: '/opt/homebrew/bin/claude', source: 'common' },
      { path: '/usr/local/bin/claude', source: 'common' },
    );
    for (const prefix of fastPrefixes) {
      out.push({ path: posix.join(prefix, 'bin', 'claude'), source: 'common' });
    }
    if (deps.env.NVM_BIN?.trim()) {
      out.push({ path: posix.join(deps.env.NVM_BIN.trim(), 'claude'), source: 'common' });
    }
    return out;
  }

  // codex (macOS)
  out.push(
    { path: '/opt/homebrew/bin/codex', source: 'common' },
    { path: '/usr/local/bin/codex', source: 'common' },
  );
  for (const prefix of fastPrefixes) {
    for (const vendorBin of findNpmCodexVendorBins(posix.join(prefix, 'lib', 'node_modules'), deps)) {
      out.push({ path: vendorBin, source: 'common' });
    }
    out.push({ path: posix.join(prefix, 'bin', 'codex'), source: 'common' });
  }
  if (deps.env.NVM_BIN?.trim()) {
    const nvmBin = deps.env.NVM_BIN.trim();
    const nvmNodeModules = posix.resolve(nvmBin, '..', 'lib', 'node_modules');
    for (const vendorBin of findNpmCodexVendorBins(nvmNodeModules, deps)) {
      out.push({ path: vendorBin, source: 'common' });
    }
    out.push({ path: posix.join(nvmBin, 'codex'), source: 'common' });
  }
  return out;
}

/** 根据 `npm prefix -g` 收集额外全局安装路径（仅在前序位置均未命中时才调用） */
export function collectDarwinNpmPrefixCandidates(
  agent: CliAgentId,
  prefix: string,
  deps: CliLocatorDeps,
): CliCandidate[] {
  const trimmed = prefix.trim();
  if (!trimmed) return [];
  if (agent === 'claude') {
    return [{ path: posix.join(trimmed, 'bin', 'claude'), source: 'common' }];
  }
  const out: CliCandidate[] = [];
  for (const vendorBin of findNpmCodexVendorBins(posix.join(trimmed, 'lib', 'node_modules'), deps)) {
    out.push({ path: vendorBin, source: 'common' });
  }
  out.push({ path: posix.join(trimmed, 'bin', 'codex'), source: 'common' });
  return out;
}

/** 收集 macOS 桌面版自带 CLI 候选路径（Claude 桌面版 / ChatGPT 桌面版 / Codex.app） */
export function collectDarwinDesktopAppCandidates(agent: CliAgentId, deps: CliLocatorDeps): CliCandidate[] {
  const home = deps.home;
  const out: CliCandidate[] = [];

  if (agent === 'claude') {
    for (const p of findClaudeDesktopBinaries(home, deps)) {
      out.push({ path: p, source: 'desktop-app' });
    }
    return out;
  }

  out.push({ path: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', source: 'desktop-app' });
  out.push({
    path: posix.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
    source: 'desktop-app',
  });

  for (const appRoot of [
    '/Applications/Codex.app/Contents/Resources',
    posix.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources'),
  ]) {
    for (const p of findFilesBounded(appRoot, (name) => name === 'codex', deps.fs, posix, 4)) {
      out.push({ path: p, source: 'desktop-app' });
    }
  }
  return out;
}

function collectDarwinFastNpmPrefixes(deps: CliLocatorDeps): string[] {
  const seen = new Set<string>();
  const add = (p?: string | null): void => {
    const t = p?.trim();
    if (t) seen.add(t);
  };
  add(deps.env.npm_config_prefix);
  add(posix.join(deps.home, '.npm-global'));
  add('/opt/homebrew');
  add('/usr/local');
  return [...seen];
}

function findClaudeDesktopBinaries(home: string, deps: CliLocatorDeps): string[] {
  const base = posix.join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
  const versions = safeReaddir(base, deps.fs).sort(compareSemverDesc);
  const results: string[] = [];

  for (const ver of versions) {
    const verDir = posix.join(base, ver);
    const subEntries = safeReaddir(verDir, deps.fs);
    // 常见结构：<版本>/<hash>/claude.app/Contents/MacOS/claude
    for (const sub of subEntries) {
      const subDir = posix.join(verDir, sub);
      const appBin = posix.join(subDir, 'claude.app', 'Contents', 'MacOS', 'claude');
      if (isRegularFile(appBin, deps.fs)) {
        results.push(appBin);
        continue;
      }
      const directInHash = posix.join(subDir, 'claude');
      if (isRegularFile(directInHash, deps.fs)) {
        results.push(directInHash);
      }
    }
    // 兼容无 hash 层级：<版本>/claude.app/Contents/MacOS/claude 或 <版本>/claude
    const flatAppBin = posix.join(verDir, 'claude.app', 'Contents', 'MacOS', 'claude');
    if (isRegularFile(flatAppBin, deps.fs)) results.push(flatAppBin);
    const flatBin = posix.join(verDir, 'claude');
    if (isRegularFile(flatBin, deps.fs)) results.push(flatBin);
  }
  return results;
}

function findNpmCodexVendorBins(nodeModulesDir: string, deps: CliLocatorDeps): string[] {
  const archOrder = deps.arch === 'x64' ? ['x64', 'arm64'] : ['arm64', 'x64'];
  const vendorRoots: string[] = [];
  for (const a of archOrder) {
    vendorRoots.push(posix.join(nodeModulesDir, '@openai', `codex-darwin-${a}`, 'vendor'));
    vendorRoots.push(posix.join(nodeModulesDir, '@openai', 'codex', 'node_modules', '@openai', `codex-darwin-${a}`, 'vendor'));
  }
  vendorRoots.push(posix.join(nodeModulesDir, '@openai', 'codex', 'vendor'));

  const results: string[] = [];
  for (const vendorDir of vendorRoots) {
    for (const triple of safeReaddir(vendorDir, deps.fs)) {
      for (const sub of ['bin', 'codex']) {
        const bin = posix.join(vendorDir, triple, sub, 'codex');
        if (isRegularFile(bin, deps.fs)) results.push(bin);
      }
    }
  }
  return results;
}

export function darwinSearchedSummary(agent: CliAgentId): string {
  if (agent === 'claude') {
    return '已检查你设置的路径、常见安装位置和 Claude 桌面版。';
  }
  return '已检查你设置的路径、常见安装位置以及 ChatGPT 和 Codex 桌面版。';
}
