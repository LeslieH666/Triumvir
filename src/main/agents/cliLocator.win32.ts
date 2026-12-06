import { win32 } from 'node:path';
import type { CliAgentId, CliCandidate, CliLocatorDeps } from './cliLocator';
import { compareSemverDesc, findFilesBounded, isRegularFile, safeReaddir } from './cliLocator';

const WIN32_NPM_PREFIX_TIMEOUT_MS = 5000;

function win32PathDirs(deps: CliLocatorDeps): string[] {
  const raw = deps.env.PATH ?? deps.env.Path ?? '';
  const dirs: string[] = [];
  for (const part of raw.split(';')) {
    const dir = part.trim().replace(/^"(.*)"$/, '$1');
    if (dir) dirs.push(dir);
  }
  return dirs;
}

/**
 * Windows PATH 查找：只认 .exe，绝不直接运行 .cmd / .bat / 无后缀 shim。
 */
export function collectWin32PathCandidates(agent: CliAgentId, deps: CliLocatorDeps): CliCandidate[] {
  const exeName = `${agent}.exe`;
  return win32PathDirs(deps).map((dir) => ({ path: win32.join(dir, exeName), source: 'path' as const }));
}

/**
 * Windows 下读取 npm 全局 prefix：绝不执行 npm.cmd，
 * 改为在 PATH 中查找 node.exe，并用它直接运行 `<node 所在目录>\node_modules\npm\bin\npm-cli.js prefix -g`。
 */
export async function findWin32NpmPrefix(
  deps: CliLocatorDeps,
  timeoutMs = WIN32_NPM_PREFIX_TIMEOUT_MS,
): Promise<string | null> {
  const checkedNodes = new Set<string>();
  const effectiveTimeout = Math.max(1, Math.min(WIN32_NPM_PREFIX_TIMEOUT_MS, timeoutMs));

  for (const dir of win32PathDirs(deps)) {
    const nodeExe = win32.join(dir, 'node.exe');
    const key = nodeExe.toLowerCase();
    if (checkedNodes.has(key)) continue;
    checkedNodes.add(key);

    if (!isRegularFile(nodeExe, deps.fs)) continue;

    // 优先查 `<node 所在目录>\node_modules\npm\bin\npm-cli.js`；若 node.exe 是链接也检查 realpath 目录
    const npmCliCandidates = [win32.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')];
    let execNode = nodeExe;
    if (deps.fs.realpathSync) {
      try {
        const real = deps.fs.realpathSync(nodeExe);
        if (real.toLowerCase().endsWith('.exe')) {
          execNode = real;
          const realNpmCli = win32.join(win32.dirname(real), 'node_modules', 'npm', 'bin', 'npm-cli.js');
          if (!npmCliCandidates.some((p) => p.toLowerCase() === realNpmCli.toLowerCase())) {
            npmCliCandidates.push(realNpmCli);
          }
        }
      } catch {
        // 保持原 nodeExe
      }
    }

    const npmCliJs = npmCliCandidates.find((p) => isRegularFile(p, deps.fs));
    if (!npmCliJs) continue;

    try {
      const res = await deps.exec(execNode, [npmCliJs, 'prefix', '-g'], {
        timeout: effectiveTimeout,
        windowsHide: true,
        env: deps.env,
      });
      if (res.exitCode !== undefined && res.exitCode !== 0) continue;
      const line = String(res.stdout ?? '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (line) return line;
    } catch {
      // 当前 node/npm-cli 失败时尝试 PATH 中的下一个 node.exe
    }
  }
  return null;
}

/** 收集 Windows 常见安装位置、桌面版及已知 npm 前缀候选路径（无需拉起子进程） */
export function collectWin32FastCommonCandidates(agent: CliAgentId, deps: CliLocatorDeps): CliCandidate[] {
  const userProfile = deps.env.USERPROFILE?.trim() || deps.home;
  const appData = deps.env.APPDATA?.trim() || (userProfile ? win32.join(userProfile, 'AppData', 'Roaming') : '');
  const localAppData = deps.env.LOCALAPPDATA?.trim() || (userProfile ? win32.join(userProfile, 'AppData', 'Local') : '');
  const programFiles = [
    localAppData ? win32.join(localAppData, 'Programs') : '',
    deps.env.ProgramFiles?.trim() || '',
    deps.env['ProgramFiles(x86)']?.trim() || '',
  ].filter(Boolean);

  const out: CliCandidate[] = [];

  if (agent === 'claude') {
    if (userProfile) {
      out.push({ path: win32.join(userProfile, '.local', 'bin', 'claude.exe'), source: 'common' });
    }
    for (const base of programFiles) {
      out.push({ path: win32.join(base, 'claude', 'claude.exe'), source: 'common' });
    }

    // Claude 桌面版自带：%APPDATA%\Claude\claude-code\<版本>\**\claude.exe（按 semver 取最高版本）
    if (appData) {
      for (const p of findWin32ClaudeDesktopBinaries(appData, deps)) {
        out.push({ path: p, source: 'desktop-app' });
      }
    }

    // 快速 npm 全局路径（环境变量 + %APPDATA%\npm）
    for (const nmDir of collectWin32FastNpmNodeModules(appData, deps)) {
      for (const exe of findWin32NpmClaudeExes(nmDir, deps)) {
        out.push({ path: exe, source: 'common' });
      }
    }
    return out;
  }

  // codex (Windows)
  // 1. %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe（有多个时按修改时间 mtimeMs 降序取最新）
  if (localAppData) {
    for (const p of findWin32CodexHashBinaries(localAppData, deps)) {
      out.push({ path: p, source: 'desktop-app' });
    }
  }

  // 2. %LOCALAPPDATA%\Programs / %ProgramFiles% / %ProgramFiles(x86)% 下的 Codex / OpenAI / ChatGPT
  for (const base of programFiles) {
    for (const sub of ['Codex', win32.join('OpenAI', 'Codex'), 'OpenAI', 'ChatGPT']) {
      const dir = win32.join(base, sub);
      for (const exe of findFilesBounded(dir, (name) => name.toLowerCase() === 'codex.exe', deps.fs, win32, 4)) {
        out.push({ path: exe, source: 'desktop-app' });
      }
    }
  }

  // 3. 快速 npm 全局路径（环境变量 + %APPDATA%\npm）+ ~/.local/bin/codex.exe
  for (const nmDir of collectWin32FastNpmNodeModules(appData, deps)) {
    for (const exe of findWin32NpmCodexExes(nmDir, deps)) {
      out.push({ path: exe, source: 'common' });
    }
  }
  if (userProfile) {
    out.push({ path: win32.join(userProfile, '.local', 'bin', 'codex.exe'), source: 'common' });
  }

  return out;
}

/** 根据 Windows `node.exe npm-cli.js prefix -g` 得到的自定义 prefix 收集原生 exe 候选 */
export function collectWin32NpmPrefixCandidates(
  agent: CliAgentId,
  prefix: string,
  deps: CliLocatorDeps,
): CliCandidate[] {
  const trimmed = prefix.trim();
  if (!trimmed) return [];
  const nmDir = win32.join(trimmed, 'node_modules');
  const exes = agent === 'claude' ? findWin32NpmClaudeExes(nmDir, deps) : findWin32NpmCodexExes(nmDir, deps);
  return exes.map((exe) => ({ path: exe, source: 'common' as const }));
}

function findWin32ClaudeDesktopBinaries(appData: string, deps: CliLocatorDeps): string[] {
  const base = win32.join(appData, 'Claude', 'claude-code');
  const versions = safeReaddir(base, deps.fs).sort(compareSemverDesc);
  const results: string[] = [];
  for (const ver of versions) {
    const verDir = win32.join(base, ver);
    const found = findFilesBounded(verDir, (name) => name.toLowerCase() === 'claude.exe', deps.fs, win32, 4);
    results.push(...found);
  }
  return results;
}

function findWin32CodexHashBinaries(localAppData: string, deps: CliLocatorDeps): string[] {
  const base = win32.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const entries = safeReaddir(base, deps.fs);
  const candidates: { path: string; mtimeMs: number }[] = [];

  // 支持直接位于 bin\codex.exe 或 bin\<hash>\codex.exe
  const direct = win32.join(base, 'codex.exe');
  if (isRegularFile(direct, deps.fs)) {
    try {
      candidates.push({ path: direct, mtimeMs: deps.fs.statSync(direct).mtimeMs });
    } catch {
      // ignore
    }
  }

  for (const entry of entries) {
    const exe = win32.join(base, entry, 'codex.exe');
    if (!isRegularFile(exe, deps.fs)) continue;
    try {
      const st = deps.fs.statSync(exe);
      candidates.push({ path: exe, mtimeMs: st.mtimeMs });
    } catch {
      // ignore
    }
  }

  // 修改时间最新的优先
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.map((c) => c.path);
}

function collectWin32FastNpmNodeModules(appData: string, deps: CliLocatorDeps): string[] {
  const seen = new Set<string>();
  const addPrefix = (prefix?: string | null): void => {
    const t = prefix?.trim();
    if (!t) return;
    seen.add(win32.join(t, 'node_modules'));
  };
  addPrefix(deps.env.npm_config_prefix);
  if (appData) addPrefix(win32.join(appData, 'npm'));
  return [...seen];
}

function findWin32NpmClaudeExes(nodeModulesDir: string, deps: CliLocatorDeps): string[] {
  const archOrder = deps.arch === 'arm64' ? ['arm64', 'x64'] : ['x64', 'arm64'];
  const results: string[] = [];

  for (const a of archOrder) {
    const pkgDirect = win32.join(nodeModulesDir, '@anthropic-ai', `claude-code-win32-${a}`, 'claude.exe');
    if (isRegularFile(pkgDirect, deps.fs)) results.push(pkgDirect);
    const pkgNested = win32.join(
      nodeModulesDir,
      '@anthropic-ai',
      'claude-code',
      'node_modules',
      '@anthropic-ai',
      `claude-code-win32-${a}`,
      'claude.exe',
    );
    if (isRegularFile(pkgNested, deps.fs)) results.push(pkgNested);
  }

  const pkgDir = win32.join(nodeModulesDir, '@anthropic-ai', 'claude-code');
  const directExe = win32.join(pkgDir, 'claude.exe');
  if (isRegularFile(directExe, deps.fs)) results.push(directExe);

  const vendorDir = win32.join(pkgDir, 'vendor');
  for (const exe of findFilesBounded(vendorDir, (name) => name.toLowerCase() === 'claude.exe', deps.fs, win32, 4)) {
    results.push(exe);
  }
  return results;
}

function findWin32NpmCodexExes(nodeModulesDir: string, deps: CliLocatorDeps): string[] {
  const archOrder = deps.arch === 'arm64' ? ['arm64', 'x64'] : ['x64', 'arm64'];
  const vendorRoots: string[] = [];
  for (const a of archOrder) {
    vendorRoots.push(win32.join(nodeModulesDir, '@openai', `codex-win32-${a}`, 'vendor'));
    vendorRoots.push(win32.join(nodeModulesDir, '@openai', 'codex', 'node_modules', '@openai', `codex-win32-${a}`, 'vendor'));
  }
  vendorRoots.push(win32.join(nodeModulesDir, '@openai', 'codex', 'vendor'));

  const results: string[] = [];
  for (const vendorDir of vendorRoots) {
    for (const triple of safeReaddir(vendorDir, deps.fs)) {
      for (const sub of ['bin', 'codex']) {
        const bin = win32.join(vendorDir, triple, sub, 'codex.exe');
        if (isRegularFile(bin, deps.fs)) results.push(bin);
      }
    }
  }
  return results;
}

export function win32SearchedSummary(agent: CliAgentId): string {
  if (agent === 'claude') {
    return '已检查你设置的路径、常见安装位置和 Claude 桌面版。';
  }
  return '已检查你设置的路径、常见安装位置以及 ChatGPT 和 Codex 桌面版。';
}
