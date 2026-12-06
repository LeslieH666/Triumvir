import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ROLES, type AgentAvailability, type AgentHealth, type AvailabilityMap, type QuotaMap } from '@shared/types';
import type { QuotaService } from '../quota';
import { SettingsStore } from '../settings';
import { remapRoles } from '../workflow/roles';
import { AvailabilityService, deriveAvailability } from './availability';
import { ClaudeAdapter } from './claude';
import {
  applyCliPathSetting,
  compareSemverDesc,
  createCliLocator,
  matchCliVersion,
  parseCliVersion,
  resolveDefaultDevFallback,
  type CliExecFn,
  type CliFs,
  type CliLocatorDeps,
  type CliStat,
} from './cliLocator';
import { buildCodexEnv, CodexAdapter, resolveCodexCompanionPathDirs } from './codex';

interface VirtualEntry {
  kind: 'file' | 'dir';
  mtimeMs?: number;
}

/** 轻量内存文件系统（同时支持 POSIX 与 Windows 路径） */
function makeVirtualFs(entries: Record<string, VirtualEntry | 'file' | 'dir'>, caseInsensitive = false): CliFs {
  const map = new Map<string, VirtualEntry>();
  const norm = (p: string): string => {
    const trimmed = p.replace(/[\\/]+$/, '') || p;
    return caseInsensitive ? trimmed.toLowerCase() : trimmed;
  };
  const sepOf = (p: string): string => (p.includes('\\') ? '\\' : '/');

  const ensureParents = (p: string): void => {
    const sep = sepOf(p);
    const parts = p.split(/[\\/]/).filter(Boolean);
    const hasLeadingSlash = p.startsWith('/');
    let cur = hasLeadingSlash ? '' : parts[0] ?? '';
    const startIdx = hasLeadingSlash ? 0 : 1;
    for (let i = startIdx; i < parts.length - 1; i++) {
      cur = cur ? `${cur}${sep}${parts[i]}` : `${hasLeadingSlash ? '/' : ''}${parts[i]}`;
      if (!map.has(norm(cur))) {
        map.set(norm(cur), { kind: 'dir', mtimeMs: 1000 });
      }
    }
  };

  // 保存原始文件名，便于 readdirSync 返回准确子项名
  const rawPaths: string[] = [];
  for (const [p, v] of Object.entries(entries)) {
    const entry: VirtualEntry = typeof v === 'string' ? { kind: v, mtimeMs: 1000 } : v;
    map.set(norm(p), entry);
    rawPaths.push(p);
    ensureParents(p);
  }

  // 补齐中间目录到 rawPaths 以便 readdirSync 发现它们
  const allPaths = new Map<string, string>();
  for (const p of rawPaths) {
    allPaths.set(norm(p), p);
    const sep = sepOf(p);
    const parts = p.split(/[\\/]/).filter(Boolean);
    const hasLeadingSlash = p.startsWith('/');
    let cur = hasLeadingSlash ? '' : parts[0] ?? '';
    const startIdx = hasLeadingSlash ? 0 : 1;
    for (let i = startIdx; i < parts.length - 1; i++) {
      cur = cur ? `${cur}${sep}${parts[i]}` : `${hasLeadingSlash ? '/' : ''}${parts[i]}`;
      const k = norm(cur);
      if (!allPaths.has(k)) allPaths.set(k, cur);
    }
  }

  return {
    existsSync: (p) => map.has(norm(p)),
    statSync: (p): CliStat => {
      const e = map.get(norm(p));
      if (!e) throw new Error(`ENOENT: ${p}`);
      return {
        isFile: () => e.kind === 'file',
        isDirectory: () => e.kind === 'dir',
        mtimeMs: e.mtimeMs ?? 1000,
      };
    },
    readdirSync: (dir) => {
      const dirNorm = norm(dir);
      const entry = map.get(dirNorm);
      if (!entry || entry.kind !== 'dir') throw new Error(`ENOTDIR: ${dir}`);
      const children = new Set<string>();
      const sep = sepOf(dir);
      const prefix = dirNorm.endsWith(sep) ? dirNorm : `${dirNorm}${sep}`;
      for (const [k, raw] of allPaths.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = raw.slice(dir.replace(/[\\/]+$/, '').length + 1);
        const first = rest.split(/[\\/]/)[0];
        if (first) children.add(first);
      }
      return [...children];
    },
  };
}

function baseDarwinDeps(overrides: Partial<CliLocatorDeps> = {}): CliLocatorDeps {
  return {
    platform: 'darwin',
    arch: 'arm64',
    env: { SHELL: '/bin/zsh', PATH: '' },
    home: '/Users/tester',
    fs: makeVirtualFs({}),
    exec: vi.fn<CliExecFn>(async () => {
      throw new Error('unexpected exec');
    }),
    isPackaged: true,
    ...overrides,
  };
}

function baseWin32Deps(overrides: Partial<CliLocatorDeps> = {}): CliLocatorDeps {
  return {
    platform: 'win32',
    arch: 'x64',
    env: {
      USERPROFILE: 'C:\\Users\\alice',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      PATH: '',
    },
    home: 'C:\\Users\\alice',
    fs: makeVirtualFs({}, true),
    exec: vi.fn<CliExecFn>(async () => {
      throw new Error('unexpected exec');
    }),
    isPackaged: true,
    ...overrides,
  };
}

describe('cliLocator 基础工具', () => {
  it('parseCliVersion 提取标准版本号', () => {
    expect(parseCliVersion('2.1.335 (Claude Code)\n')).toBe('2.1.335');
    expect(parseCliVersion('codex-cli 0.173.0-alpha.4.1')).toBe('0.173.0-alpha.4.1');
    expect(parseCliVersion('v1.2.3')).toBe('1.2.3');
    expect(parseCliVersion('')).toBeUndefined();
  });

  it('matchCliVersion 严格正向匹配品牌版本行，拒绝空输出与其他程序', () => {
    expect(matchCliVersion('claude', '2.1.335 (Claude Code)\n')).toBe('2.1.335');
    expect(matchCliVersion('claude', '  2.2.0-beta.1 (Claude Code)\n')).toBe('2.2.0-beta.1');
    expect(matchCliVersion('codex', 'codex-cli 0.173.0-alpha.4.1\n')).toBe('0.173.0-alpha.4.1');
    expect(matchCliVersion('codex', 'codex 0.174.0')).toBe('0.174.0');

    // 空输出、无品牌标识、其他程序或跨品牌一律拒绝
    expect(matchCliVersion('claude', '')).toBeNull();
    expect(matchCliVersion('claude', '   \n')).toBeNull();
    expect(matchCliVersion('claude', '2.1.335')).toBeNull();
    expect(matchCliVersion('claude', 'git version 2.45.0')).toBeNull();
    expect(matchCliVersion('claude', 'codex-cli 0.173.0')).toBeNull();
    expect(matchCliVersion('codex', '')).toBeNull();
    expect(matchCliVersion('codex', 'v20.11.0')).toBeNull();
    expect(matchCliVersion('codex', '2.1.335 (Claude Code)')).toBeNull();
  });

  it('compareSemverDesc 按 semver 降序排列版本目录', () => {
    const sorted = ['2.1.40', '2.10.0', '2.1.335', '2.1.335-beta.1', 'not-semver', '2.2.0'].sort(compareSemverDesc);
    expect(sorted).toEqual(['2.10.0', '2.2.0', '2.1.335', '2.1.335-beta.1', '2.1.40', 'not-semver']);
  });
});

describe('cliLocator 来源优先级与回退（macOS）', () => {
  it('按优先级 custom > env > path > common > desktop-app 选中第一个可用二进制', async () => {
    const customBin = '/custom/bin/claude';
    const envBin = '/env/bin/claude';
    const shellBin = '/shell/bin/claude';
    const commonBin = '/opt/homebrew/bin/claude';
    const desktopBin =
      '/Users/tester/Library/Application Support/Claude/claude-code/2.1.335/abc123/claude.app/Contents/MacOS/claude';

    const fs = makeVirtualFs({
      [customBin]: 'file',
      [envBin]: 'file',
      [shellBin]: 'file',
      [commonBin]: 'file',
      [desktopBin]: 'file',
    });

    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file === '/bin/zsh' && args[1] === 'command -v claude') return { stdout: `${shellBin}\n`, stderr: '' };
      if (args[0] === '--version') return { stdout: '2.1.335 (Claude Code)\n', stderr: '' };
      throw new Error('not found');
    });

    // 1. custom 最高优先级
    let customPath: string | undefined = customBin;
    let envVal: string | undefined = envBin;
    let shellReturns: string | null = shellBin;

    const makeLocator = (extraFs: Record<string, VirtualEntry | 'file' | 'dir'> = {}) =>
      createCliLocator(
        baseDarwinDeps({
          env: { SHELL: '/bin/zsh', PATH: '', ...(envVal ? { TRIUMVIR_CLAUDE_PATH: envVal } : {}) },
          getCustomPath: () => customPath,
          fs: Object.keys(extraFs).length ? makeVirtualFs(extraFs) : fs,
          exec: vi.fn<CliExecFn>(async (file, args) => {
            if (file === '/bin/zsh' && args[1] === 'command -v claude') {
              if (!shellReturns) throw new Error('not in shell');
              return { stdout: `${shellReturns}\n`, stderr: '' };
            }
            if (args[0] === '--version') return { stdout: '2.1.335 (Claude Code)\n', stderr: '' };
            throw new Error('fail');
          }),
        }),
      );

    // 命中 custom
    const r1 = await makeLocator().locate('claude');
    expect(r1.found).toEqual({ path: customBin, source: 'custom', version: '2.1.335' });

    // 移除 custom → 命中 env
    customPath = undefined;
    const r2 = await makeLocator().locate('claude');
    expect(r2.found).toEqual({ path: envBin, source: 'env', version: '2.1.335' });

    // 移除 env → 命中登录 shell path
    envVal = undefined;
    const r3 = await makeLocator().locate('claude');
    expect(r3.found).toEqual({ path: shellBin, source: 'path', version: '2.1.335' });

    // 移除 shell path → 命中 common（Homebrew）
    shellReturns = null;
    const r4 = await makeLocator().locate('claude');
    expect(r4.found).toEqual({ path: commonBin, source: 'common', version: '2.1.335' });

    // 仅保留 desktop-app → 命中 desktop-app
    const r5 = await makeLocator({ [desktopBin]: 'file' }).locate('claude');
    expect(r5.found).toEqual({ path: desktopBin, source: 'desktop-app', version: '2.1.335' });

    // 确认 exec 被调用过（防止未使用 lint）
    expect(exec).toBeDefined();
  });

  it('Claude 桌面版存在多个版本目录时按 semver 取最高版本', async () => {
    const vOld =
      '/Users/tester/Library/Application Support/Claude/claude-code/2.1.40/aaa/claude.app/Contents/MacOS/claude';
    const vMid =
      '/Users/tester/Library/Application Support/Claude/claude-code/2.1.335/bbb/claude.app/Contents/MacOS/claude';
    const vHigh =
      '/Users/tester/Library/Application Support/Claude/claude-code/2.10.2/ccc/claude.app/Contents/MacOS/claude';

    const fs = makeVirtualFs({ [vOld]: 'file', [vMid]: 'file', [vHigh]: 'file' });
    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file === vHigh && args[0] === '--version') return { stdout: '2.10.2 (Claude Code)\n', stderr: '' };
      if (file === vMid && args[0] === '--version') return { stdout: '2.1.335 (Claude Code)\n', stderr: '' };
      if (file === vOld && args[0] === '--version') return { stdout: '2.1.40 (Claude Code)\n', stderr: '' };
      throw new Error('fail');
    });

    const locator = createCliLocator(baseDarwinDeps({ fs, exec }));
    const res = await locator.locate('claude');
    expect(res.found).toEqual({ path: vHigh, source: 'desktop-app', version: '2.10.2' });
  });

  it('高优先级候选 `--version` 执行失败时自动跳过，继续尝试下一个候选', async () => {
    const brokenCustom = '/broken/claude';
    const brokenCommon = '/opt/homebrew/bin/claude';
    const workingDesktop =
      '/Users/tester/Library/Application Support/Claude/claude-code/2.1.335/b86f1352acdc/claude.app/Contents/MacOS/claude';

    const fs = makeVirtualFs({
      [brokenCustom]: 'file',
      [brokenCommon]: 'file',
      [workingDesktop]: 'file',
    });

    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file === brokenCustom) throw new Error('EACCES');
      if (file === brokenCommon) throw new Error('ETIMEDOUT');
      if (file === workingDesktop && args[0] === '--version') return { stdout: '2.1.335 (Claude Code)', stderr: '' };
      throw new Error('not found');
    });

    const locator = createCliLocator(baseDarwinDeps({ fs, exec, getCustomPath: () => brokenCustom }));
    const res = await locator.locate('claude');
    expect(res.found).toEqual({ path: workingDesktop, source: 'desktop-app', version: '2.1.335' });
    expect(res.checkedPaths).toEqual([brokenCustom, brokenCommon, workingDesktop]);
  });

  it('开发模式（isPackaged=false）在以上均未找到时回退 node_modules；打包模式绝不回退', async () => {
    const devBin = '/repo/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude';
    const fs = makeVirtualFs({ [devBin]: 'file' });
    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file === devBin && args[0] === '--version') return { stdout: '2.1.337 (Claude Code)', stderr: '' };
      throw new Error('fail');
    });

    const devLocator = createCliLocator(
      baseDarwinDeps({
        fs,
        exec,
        isPackaged: false,
        resolveDevFallback: () => devBin,
      }),
    );
    const devRes = await devLocator.locate('claude');
    expect(devRes.found).toEqual({ path: devBin, source: 'common', version: '2.1.337' });

    const prodLocator = createCliLocator(
      baseDarwinDeps({
        fs,
        exec,
        isPackaged: true,
        resolveDevFallback: () => devBin,
      }),
    );
    const prodRes = await prodLocator.locate('claude');
    expect(prodRes.found).toBeNull();
  });

  it('支持查找结果缓存与清除缓存（clearCache）', async () => {
    const binA = '/opt/homebrew/bin/codex';
    const binB = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
    let currentCustom: string | undefined = undefined;
    const fs = makeVirtualFs({ [binA]: 'file', [binB]: 'file' });

    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file === '/bin/zsh') throw new Error('not in shell');
      if (args[0] === '--version') return { stdout: 'codex-cli 0.173.0-alpha.4.1', stderr: '' };
      throw new Error('fail');
    });

    const locator = createCliLocator(
      baseDarwinDeps({
        fs,
        exec,
        getCustomPath: () => currentCustom,
      }),
    );

    const first = await locator.locate('codex');
    expect(first.found?.path).toBe(binA);
    const execCountAfterFirst = exec.mock.calls.length;

    // 第二次命中缓存，不再执行任何子进程
    const second = await locator.locate('codex');
    expect(second.found?.path).toBe(binA);
    expect(exec.mock.calls.length).toBe(execCountAfterFirst);

    // 修改 customPath 并清除缓存后，重新探测到新路径
    currentCustom = binB;
    locator.clearCache('codex');
    const third = await locator.locate('codex');
    expect(third.found).toEqual({ path: binB, source: 'custom', version: '0.173.0-alpha.4.1' });
    expect(exec.mock.calls.length).toBeGreaterThan(execCountAfterFirst);
  });
  it('退出码 0 但输出为空或其他程序版本号时，自动查找与 validate 均拒绝；符号链接解析为 realpath', async () => {
    const emptyBin = '/fake/empty-claude';
    const otherProg = '/fake/git-claude';
    const symlinkPath = '/opt/homebrew/bin/claude';
    const realTarget = '/opt/homebrew/Cellar/claude/2.1.335/bin/claude';

    const baseFs = makeVirtualFs({
      [emptyBin]: 'file',
      [otherProg]: 'file',
      [symlinkPath]: 'file',
      [realTarget]: 'file',
    });
    const fs: CliFs = {
      ...baseFs,
      realpathSync: (p) => (p === symlinkPath ? realTarget : p),
    };

    const exec = vi.fn<CliExecFn>(async (file) => {
      if (file === emptyBin) return { stdout: '', stderr: '', exitCode: 0 };
      if (file === otherProg) return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 };
      if (file === realTarget) return { stdout: '2.1.335 (Claude Code)\n', stderr: '', exitCode: 0 };
      throw new Error('not found');
    });

    const locator = createCliLocator(
      baseDarwinDeps({
        env: { SHELL: '/bin/zsh', PATH: '', TRIUMVIR_CLAUDE_PATH: otherProg },
        getCustomPath: () => emptyBin,
        fs,
        exec,
      }),
    );

    // 1. validate 拒绝空输出、其他程序版本号、相对路径
    expect((await locator.validate('claude', emptyBin)).ok).toBe(false);
    expect((await locator.validate('claude', otherProg)).ok).toBe(false);
    expect((await locator.validate('claude', 'relative/claude')).ok).toBe(false);

    // 2. validate 对符号链接返回 realpath 规范绝对路径
    const valid = await locator.validate('claude', symlinkPath);
    expect(valid).toEqual({ ok: true, version: '2.1.335', resolvedPath: realTarget });

    // 3. 自动查找跳过空输出和 git 输出，最终选中并规范化为 realpath
    const located = await locator.locate('claude');
    expect(located.found).toEqual({ path: realTarget, source: 'common', version: '2.1.335' });
  });

  it('并发 locate 共享探测与 npm prefix Promise，后到请求不会拿到 null', async () => {
    const customPrefix = '/custom/npm-global';
    const claudeBin = `${customPrefix}/bin/claude`;
    const codexBin = `${customPrefix}/bin/codex`;
    const fs = makeVirtualFs({ [claudeBin]: 'file', [codexBin]: 'file' });

    let npmCalls = 0;
    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file === '/bin/zsh') throw new Error('not in shell');
      if (file === 'npm' && args[0] === 'prefix') {
        npmCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { stdout: `${customPrefix}\n`, stderr: '', exitCode: 0 };
      }
      if (file === claudeBin && args[0] === '--version') return { stdout: '2.1.335 (Claude Code)\n', stderr: '' };
      if (file === codexBin && args[0] === '--version') return { stdout: 'codex-cli 0.174.0\n', stderr: '' };
      throw new Error('fail');
    });

    const locator = createCliLocator(baseDarwinDeps({ fs, exec }));
    // 同时发起 claude（含同 agent 重复并发）和 codex 查找
    const [c1, c2, x1] = await Promise.all([
      locator.locate('claude'),
      locator.locate('claude'),
      locator.locate('codex'),
    ]);

    expect(c1.found).toEqual({ path: claudeBin, source: 'common', version: '2.1.335' });
    expect(c2).toBe(c1);
    expect(x1.found).toEqual({ path: codexBin, source: 'common', version: '0.174.0' });
    // npm prefix -g 仅执行 1 次，且两个 Agent 都拿到了非空结果
    expect(npmCalls).toBe(1);
  });

  it('整轮查找受总时限约束，候选挂起超时后按已有结果返回', async () => {
    const slowBin = '/opt/homebrew/bin/claude';
    const fs = makeVirtualFs({ [slowBin]: 'file' });
    const exec = vi.fn<CliExecFn>(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ stdout: '2.1.335 (Claude Code)', stderr: '' }), 2000);
        }),
    );

    const locator = createCliLocator(baseDarwinDeps({ fs, exec, totalTimeoutMs: 50 }));
    const start = Date.now();
    const res = await locator.locate('claude');
    expect(res.found).toBeNull();
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('开发模式兜底不依赖 @openai/codex-sdk/package.json 导出，可在本仓库解析原生二进制', () => {
    const codexDev = resolveDefaultDevFallback('codex', process.platform, process.arch);
    expect(codexDev).toBeTruthy();
    expect(codexDev).toMatch(/codex(?:\.exe)?$/);

    const claudeDev = resolveDefaultDevFallback('claude', process.platform, process.arch);
    expect(claudeDev).toBeTruthy();
    expect(claudeDev).toMatch(/claude(?:\.exe)?$/);
  });
});

describe('cliLocator Windows 平台规则', () => {
  it('Windows 上绝不运行 .cmd，只认 PATH 里的 .exe 或 npm 原生 .exe', async () => {
    const cmdInPath = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd';
    const nativeNpmExe =
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code-win32-x64\\claude.exe';

    const fs = makeVirtualFs({ [cmdInPath]: 'file', [nativeNpmExe]: 'file' }, true);
    const exec = vi.fn<CliExecFn>(async (file, args) => {
      if (file.toLowerCase().endsWith('.cmd')) {
        throw new Error('NEVER EXECUTE .cmd ON WINDOWS');
      }
      if (file === nativeNpmExe && args[0] === '--version') {
        return { stdout: '2.1.335 (Claude Code)', stderr: '' };
      }
      throw new Error('fail');
    });

    const locator = createCliLocator(
      baseWin32Deps({
        env: {
          ...baseWin32Deps().env,
          PATH: 'C:\\Users\\alice\\AppData\\Roaming\\npm',
        },
        fs,
        exec,
      }),
    );

    const res = await locator.locate('claude');
    expect(res.found).toEqual({ path: nativeNpmExe, source: 'common', version: '2.1.335' });
    expect(exec.mock.calls.every(([file]) => !file.toLowerCase().endsWith('.cmd'))).toBe(true);
  });

  it('Windows Claude 桌面版存在多个版本目录时按 semver 取最高版本', async () => {
    const v1 = 'C:\\Users\\alice\\AppData\\Roaming\\Claude\\claude-code\\2.1.9\\hash1\\claude.exe';
    const v2 = 'C:\\Users\\alice\\AppData\\Roaming\\Claude\\claude-code\\2.1.335\\hash2\\claude.exe';
    const fs = makeVirtualFs({ [v1]: 'file', [v2]: 'file' }, true);
    const exec = vi.fn<CliExecFn>(async (file) => {
      if (file === v2) return { stdout: '2.1.335 (Claude Code)', stderr: '' };
      return { stdout: '2.1.9 (Claude Code)', stderr: '' };
    });

    const locator = createCliLocator(baseWin32Deps({ fs, exec }));
    const res = await locator.locate('claude');
    expect(res.found).toEqual({ path: v2, source: 'desktop-app', version: '2.1.335' });
  });

  it('Windows Codex 存在多个 hash 目录时取修改时间（mtimeMs）最新的', async () => {
    const older = 'C:\\Users\\alice\\AppData\\Local\\OpenAI\\Codex\\bin\\1111aaaa\\codex.exe';
    const newer = 'C:\\Users\\alice\\AppData\\Local\\OpenAI\\Codex\\bin\\5449c1f0f26f1f98\\codex.exe';
    const fs = makeVirtualFs(
      {
        [older]: { kind: 'file', mtimeMs: 1_700_000_000_000 },
        [newer]: { kind: 'file', mtimeMs: 1_750_000_000_000 },
      },
      true,
    );
    const exec = vi.fn<CliExecFn>(async (file) => {
      if (file === newer) return { stdout: 'codex-cli 0.174.0', stderr: '' };
      return { stdout: 'codex-cli 0.160.0', stderr: '' };
    });

    const locator = createCliLocator(baseWin32Deps({ fs, exec }));
    const res = await locator.locate('codex');
    expect(res.found).toEqual({ path: newer, source: 'desktop-app', version: '0.174.0' });
  });
  it('Windows 通过 PATH 中的 node.exe 运行 npm-cli.js 读取自定义 npm prefix，不运行 .cmd', async () => {
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
    const npmCliJs = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
    const customPrefix = 'D:\\npm-global';
    const claudeExe = 'D:\\npm-global\\node_modules\\@anthropic-ai\\claude-code-win32-x64\\claude.exe';

    const fs = makeVirtualFs(
      {
        [nodeExe]: 'file',
        [npmCliJs]: 'file',
        'D:\\npm-global\\claude.cmd': 'file',
        [claudeExe]: 'file',
      },
      true,
    );

    const exec = vi.fn<CliExecFn>(async (file, args, options) => {
      if (file.toLowerCase().endsWith('.cmd')) {
        throw new Error('NEVER EXECUTE .cmd ON WINDOWS');
      }
      if (file === nodeExe && args[0] === npmCliJs && args[1] === 'prefix' && args[2] === '-g') {
        expect(options.windowsHide).toBe(true);
        expect(options.timeout).toBeLessThanOrEqual(5000);
        return { stdout: `${customPrefix}\r\n`, stderr: '', exitCode: 0 };
      }
      if (file === claudeExe && args[0] === '--version') {
        return { stdout: '2.1.335 (Claude Code)\r\n', stderr: '', exitCode: 0 };
      }
      throw new Error(`unexpected exec: ${file}`);
    });

    const locator = createCliLocator(
      baseWin32Deps({
        env: {
          ...baseWin32Deps().env,
          PATH: 'D:\\npm-global;C:\\Program Files\\nodejs',
        },
        fs,
        exec,
      }),
    );

    const res = await locator.locate('claude');
    expect(res.found).toEqual({ path: claudeExe, source: 'common', version: '2.1.335' });
    expect(exec.mock.calls.every(([file]) => file.toLowerCase().endsWith('.exe'))).toBe(true);
  });
});

describe('setCliPath 校验、保存、清缓存与可用性刷新', () => {
  it('校验文件不存在、是目录、Windows .cmd、--version 失败与选错程序', async () => {
    const fs = makeVirtualFs({
      '/dir/only': 'dir',
      '/bin/broken': 'file',
      '/bin/wrong-codex': 'file',
      '/bin/good-claude': 'file',
    });
    const exec = vi.fn<CliExecFn>(async (file) => {
      if (file === '/bin/broken') throw new Error('exit code 1');
      if (file === '/bin/wrong-codex') return { stdout: 'codex-cli 0.173.0', stderr: '' };
      if (file === '/bin/good-claude') return { stdout: '2.1.335 (Claude Code)', stderr: '' };
      throw new Error('fail');
    });

    const macLocator = createCliLocator(baseDarwinDeps({ fs, exec }));
    expect((await macLocator.validate('claude', '/not/exists')).ok).toBe(false);
    expect((await macLocator.validate('claude', '/dir/only')).ok).toBe(false);
    expect((await macLocator.validate('claude', '/bin/broken')).ok).toBe(false);
    const wrong = await macLocator.validate('claude', '/bin/wrong-codex');
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toContain('Claude');

    const ok = await macLocator.validate('claude', '/bin/good-claude');
    expect(ok).toEqual({ ok: true, version: '2.1.335', resolvedPath: '/bin/good-claude' });

    // Windows 拒绝 .cmd
    const winLocator = createCliLocator(
      baseWin32Deps({
        fs: makeVirtualFs({ 'C:\\npm\\claude.cmd': 'file' }, true),
      }),
    );
    const winCmd = await winLocator.validate('claude', 'C:\\npm\\claude.cmd');
    expect(winCmd.ok).toBe(false);
    expect(winCmd.error).toContain('.exe');
  });

  it('applyCliPathSetting 校验通过才保存、清缓存并触发可用性刷新；传 null 清除配置', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'triumvir-cli-settings-'));
    try {
      const settings = new SettingsStore(join(tmp, 'settings.json'));
      const clearCache = vi.fn();
      const refreshAvailability = vi.fn(async () => undefined);

      // 校验失败：不保存、不清缓存、不刷新
      const failRes = await applyCliPathSetting('claude', '/bad/path', {
        validate: async () => ({ ok: false, error: '找不到文件' }),
        savePath: (a, p) => settings.setCliPath(a, p),
        clearCache,
        refreshAvailability,
      });
      expect(failRes).toEqual({ ok: false, error: '找不到文件' });
      expect(settings.cliPaths()).toEqual({});
      expect(clearCache).not.toHaveBeenCalled();
      expect(refreshAvailability).not.toHaveBeenCalled();

      // 校验成功：保存 realpath 规范绝对路径、清缓存并刷新可用性
      const okRes = await applyCliPathSetting('claude', '/link/claude', {
        validate: async () => ({ ok: true, version: '2.1.335', resolvedPath: '/real/claude' }),
        savePath: (a, p) => settings.setCliPath(a, p),
        clearCache,
        refreshAvailability,
      });
      expect(okRes).toEqual({ ok: true, version: '2.1.335' });
      expect(settings.cliPaths()).toEqual({ claude: '/real/claude' });
      expect(clearCache).toHaveBeenCalledWith('claude');
      expect(refreshAvailability).toHaveBeenCalledTimes(1);

      // 重新从磁盘加载验证持久化
      const reloaded = new SettingsStore(join(tmp, 'settings.json'));
      expect(reloaded.cliPaths()).toEqual({ claude: '/real/claude' });

      // 传 null：清除自定义路径，清缓存并刷新可用性
      const clearRes = await applyCliPathSetting('claude', null, {
        validate: async () => ({ ok: false, error: 'should not validate null' }),
        savePath: (a, p) => settings.setCliPath(a, p),
        clearCache,
        refreshAvailability,
      });
      expect(clearRes).toEqual({ ok: true });
      expect(settings.cliPaths()).toEqual({});
      expect(clearCache).toHaveBeenCalledTimes(2);
      expect(refreshAvailability).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('未安装时的 health()、run() 与可用性 / 分工接任', () => {
  it('ClaudeAdapter / CodexAdapter 未安装时 health() 返回 installed: false 与清晰 detail，run() 抛中文错误', async () => {
    const claude = new ClaudeAdapter(async () => ({
      found: null,
      searchedSummary: '已查找自定义路径与常见位置',
      checkedPaths: [],
    }));
    const codex = new CodexAdapter(async () => ({
      found: null,
      searchedSummary: '已查找自定义路径与桌面版',
      checkedPaths: [],
    }));

    const ch = await claude.health();
    expect(ch).toEqual({
      id: 'claude',
      installed: false,
      loggedIn: false,
      label: '未安装',
      detail: '已查找自定义路径与常见位置',
    });

    const xh = await codex.health();
    expect(xh).toEqual({
      id: 'codex',
      installed: false,
      loggedIn: false,
      label: '未安装',
      detail: '已查找自定义路径与桌面版',
    });

    const dummyCtx = {
      mcpUrl: 'http://127.0.0.1:47821/mcp',
      permissionMode: 'auto' as const,
      signal: new AbortController().signal,
    };
    const claudeIter = claude.run({ prompt: 'hi', cwd: '/tmp' }, dummyCtx)[Symbol.asyncIterator]();
    await expect(claudeIter.next()).rejects.toThrow(/本机找不到 Claude Code/);

    const codexIter = codex.run({ prompt: 'hi', cwd: '/tmp' }, dummyCtx)[Symbol.asyncIterator]();
    await expect(codexIter.next()).rejects.toThrow(/本机找不到 Codex/);
  });

  it('deriveAvailability 与 remapRoles 将未安装与未登录同等处理（Claude 未安装时 Codex 接任统筹）', () => {
    const claudeAvail: AgentAvailability = deriveAvailability({
      id: 'claude',
      installed: false,
      loggedIn: false,
      label: '未安装',
      detail: '未找到 claude',
    });
    expect(claudeAvail).toEqual({ agent: 'claude', state: 'not-installed', detail: '未找到 claude' });

    const availMap: AvailabilityMap = {
      claude: claudeAvail,
      codex: { agent: 'codex', state: 'ready' },
      antigravity: { agent: 'antigravity', state: 'ready' },
    };

    const res = remapRoles(DEFAULT_ROLES, 'default', availMap);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.lead).toBe('codex');
      expect(res.source).toBe('fallback');
      expect(res.unavailable).toEqual({ claude: 'not-installed' });
      expect(res.roles).toEqual({ frontend: 'antigravity', backend: 'codex', review: 'antigravity' });
    }

    // Claude 和 Codex 都未安装：无法担任统筹
    const bothMissing = remapRoles(DEFAULT_ROLES, 'default', {
      claude: claudeAvail,
      codex: { agent: 'codex', state: 'not-installed' },
      antigravity: { agent: 'antigravity', state: 'ready' },
    });
    expect(bothMissing.ok).toBe(false);
    if (!bothMissing.ok) {
      expect(bothMissing.error).toContain('未安装');
      expect(bothMissing.error).toContain('担任统筹');
    }
  });
});

describe('AvailabilityService 代数计数与过期探测拦截', () => {
  function makeStubQuota(): QuotaService {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      get: async () => ({} as QuotaMap),
    }) as unknown as QuotaService;
  }

  it('在途旧探测被 invalidate / refresh 取代后，旧结果既不写回缓存也不触发 change 推送', async () => {
    let releaseFirst!: (h: AgentHealth) => void;
    let releaseSecond!: (h: AgentHealth) => void;
    let callIdx = 0;

    const svc = new AvailabilityService(makeStubQuota(), {
      onRefresh: vi.fn(),
      healthCheckers: {
        claude: () => {
          callIdx += 1;
          if (callIdx === 1) {
            return new Promise<AgentHealth>((r) => {
              releaseFirst = r;
            });
          }
          return new Promise<AgentHealth>((r) => {
            releaseSecond = r;
          });
        },
        codex: async () => ({ id: 'codex', installed: true, loggedIn: true }),
        antigravity: async () => ({ id: 'antigravity', installed: true, loggedIn: true }),
      },
    });

    const pushed: AvailabilityMap[] = [];
    svc.on('change', (m) => pushed.push(m));

    // 启动第一轮探测（在途，尚未返回）
    const firstPromise = svc.get(false);

    // 模拟保存新 CLI 路径：失效并触发第二轮探测，保存 IPC 需等待第二轮完成
    let saveDone = false;
    const savePromise = applyCliPathSetting('claude', '/real/claude', {
      validate: async () => ({ ok: true, version: '2.1.335', resolvedPath: '/real/claude' }),
      savePath: () => undefined,
      clearCache: () => undefined,
      refreshAvailability: async () => {
        svc.invalidate();
        await svc.get(false);
      },
    }).then((r) => {
      saveDone = true;
      return r;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(callIdx).toBe(2);
    expect(saveDone).toBe(false);

    // 第二轮先返回 ready：保存完成，状态推送 ready
    releaseSecond({ id: 'claude', installed: true, loggedIn: true, version: '2.1.335' });
    const saveRes = await savePromise;
    expect(saveRes).toEqual({ ok: true, version: '2.1.335' });
    expect(saveDone).toBe(true);
    expect(pushed).toHaveLength(1);
    expect(pushed[0].claude.state).toBe('ready');

    // 第一轮（过期）随后才返回 not-installed：绝不能覆盖缓存或再次推送旧红标
    releaseFirst({ id: 'claude', installed: false, loggedIn: false, label: '未安装' });
    await firstPromise;

    expect(pushed).toHaveLength(1);
    const latest = await svc.get(false);
    expect(latest.claude.state).toBe('ready');
  });
});

describe('Codex 配套工具目录（codex-path / path）环境变量注入', () => {
  it('ChatGPT 桌面版与 npm vendor 布局正确将配套目录前置到 PATH 并保留其余环境变量', () => {
    const chatgptBin = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
    const chatgptCompanion = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex-path';
    const chatgptInnerBin = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

    const macDirs = new Set([chatgptCompanion]);
    expect(
      resolveCodexCompanionPathDirs(chatgptBin, { platform: 'darwin', isDirectory: (p) => macDirs.has(p) }),
    ).toEqual([chatgptCompanion]);
    expect(
      resolveCodexCompanionPathDirs(chatgptInnerBin, { platform: 'darwin', isDirectory: (p) => macDirs.has(p) }),
    ).toEqual([chatgptCompanion]);

    const macEnv = buildCodexEnv(
      chatgptBin,
      { HOME: '/Users/tester', OPENAI_API_KEY: 'sk-test', PATH: '/usr/bin:/bin' },
      { platform: 'darwin', isDirectory: (p) => macDirs.has(p) },
    );
    expect(macEnv).toBeDefined();
    expect(macEnv!.PATH).toBe(`${chatgptCompanion}:/usr/bin:/bin`);
    expect(macEnv!.HOME).toBe('/Users/tester');
    expect(macEnv!.OPENAI_API_KEY).toBe('sk-test');

    // Windows npm legacy vendor/<triple>/codex/codex.exe -> vendor/<triple>/path
    const winLegacyBin = 'C:\\npm\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe';
    const winLegacyPath = 'C:\\npm\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\path';
    const winEnv = buildCodexEnv(
      winLegacyBin,
      { Path: 'C:\\Windows\\System32', PATH: 'C:\\Old', USERPROFILE: 'C:\\Users\\alice' },
      { platform: 'win32', isDirectory: (p) => p.toLowerCase() === winLegacyPath.toLowerCase() },
    );
    expect(winEnv).toBeDefined();
    expect(winEnv!.Path).toBe(`${winLegacyPath};C:\\Windows\\System32`);
    expect(winEnv!.PATH).toBeUndefined();
    expect(winEnv!.USERPROFILE).toBe('C:\\Users\\alice');

    // 无配套目录时返回 undefined，交由 SDK 默认继承 process.env
    expect(buildCodexEnv('/usr/local/bin/codex', { PATH: '/usr/bin' }, { platform: 'darwin', isDirectory: () => false })).toBeUndefined();
  });
});
