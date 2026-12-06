import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareFilesToManifest,
  main,
  parseE2eArgs,
  parseWinYml,
  runMacE2e,
  runWinE2e,
} from '../../../scripts/github-update-e2e';
import { scanAppManifest, type MacBlobLocation, type MacLatestManifest } from './manifest';

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'triumvir-e2e-test-'));
  tempDirs.push(dir);
  return dir;
}

interface MockServer {
  baseUrl: string;
  rangeRequests: string[];
}

/** 最小 GitHub 模拟：releases 列表 / latest + releases/download/<tag>/<asset>（支持单段 Range） */
async function startMock(releases: unknown[], assets: Record<string, Buffer>): Promise<MockServer> {
  const rangeRequests: string[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url)) {
      const stable = (releases as Array<{ prerelease?: boolean }>).find((r) => !r.prerelease);
      res.writeHead(stable ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stable ?? { message: 'Not Found' }));
      return;
    }
    if (/^\/repos\/[^/]+\/[^/]+\/releases(\?|$)/.test(url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(releases));
      return;
    }
    const m = /^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\/([^/?]+)$/.exec(url);
    const buf = m ? assets[`${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`] : undefined;
    if (!buf) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const range = req.headers.range;
    const rm = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (rm) {
      rangeRequests.push(range!);
      const start = Number(rm[1]);
      const end = Math.min(buf.length - 1, Number(rm[2]));
      res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${buf.length}`, 'content-length': end - start + 1 });
      res.end(buf.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'content-length': buf.length });
    res.end(buf);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  const { port } = srv.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${port}`, rangeRequests };
}

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const plist = (v: string): string =>
  `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>${v}</string></dict></plist>`;

function writeApp(app: string, version: string, files: Record<string, string>): void {
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), plist(version));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(app, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  chmodSync(join(app, 'Contents', 'MacOS', 'Triumvir'), 0o755);
}

async function buildMacRelease(root: string, tag: string, version: string) {
  const targetApp = join(root, 'target', 'Triumvir.app');
  writeApp(targetApp, version, {
    'Contents/MacOS/Triumvir': `bin-${version}`,
    'Contents/Resources/shared.dat': 'unchanged-shared-data',
    'Contents/Resources/added.txt': 'brand-new',
  });
  symlinkSync('Resources/shared.dat', join(targetApp, 'Contents', 'link'));
  const scan = await scanAppManifest(targetApp);
  const chunks: Buffer[] = [];
  const blobLocations: Record<string, MacBlobLocation> = {};
  let offset = 0;
  const packName = `mac-pack-${version}-1.bin`;
  for (const [rel, entry] of Object.entries(scan.files)) {
    if (entry.type === 'symlink' || blobLocations[entry.sha256]) continue;
    const content = readFileSync(join(targetApp, ...rel.split('/')));
    chunks.push(content);
    blobLocations[entry.sha256] = { tag, asset: packName, offset, size: content.length };
    offset += content.length;
  }
  const manifest: MacLatestManifest = {
    version,
    releasedAt: Date.now(),
    notes: '',
    fullBytes: scan.fullBytes,
    files: scan.files,
    blobLocations,
  };
  return { manifest, pack: Buffer.concat(chunks), packName };
}

function winAssets(tag: string, version: string, exe: Buffer, opts: { jsonVersion?: string; badSha?: boolean } = {}) {
  const exeName = `Triumvir-Setup-${version}.exe`;
  const sha512 = opts.badSha ? createHash('sha512').update('x').digest('base64') : createHash('sha512').update(exe).digest('base64');
  const yml = [
    `version: ${version}`,
    'files:',
    `  - url: ${exeName}`,
    `    sha512: ${sha512}`,
    `    size: ${exe.length}`,
    `path: ${exeName}`,
    `sha512: ${sha512}`,
    `releaseDate: '2026-12-06T00:00:00.000Z'`,
    '',
  ].join('\n');
  const json = {
    version: opts.jsonVersion ?? version,
    releasedAt: 0,
    notes: '',
    fullBytes: exe.length,
    ymlFile: 'beta.yml',
    files: [{ url: exeName, sha256: createHash('sha256').update(exe).digest('hex'), size: exe.length }],
  };
  return {
    [`${tag}/beta.yml`]: Buffer.from(yml),
    [`${tag}/latest.yml`]: Buffer.from(yml),
    [`${tag}/latest-win.json`]: Buffer.from(JSON.stringify(json)),
    [`${tag}/${exeName}`]: exe,
  };
}

describe('scripts/github-update-e2e 纯函数', () => {
  it('parseE2eArgs 默认 beta / 官方来源，校验取值', () => {
    const a = parseE2eArgs(['--platform', 'win']);
    expect(a).toMatchObject({ source: '', channel: 'beta', platform: 'win', keep: false });
    expect(parseE2eArgs(['--platform', 'mac', '--from', '/x.app', '--channel', 'stable', '--keep']).channel).toBe('stable');
    expect(() => parseE2eArgs(['--platform', 'mac'])).toThrow('--from');
    expect(() => parseE2eArgs(['--channel', 'nightly', '--platform', 'win'])).toThrow('stable 或 beta');
    expect(() => parseE2eArgs(['--bogus'])).toThrow('未知参数');
  });

  it('parseWinYml 解析 electron-builder yml（含引号与 CRLF）', () => {
    const y = parseWinYml("version: '1.2.3-beta.1'\r\nfiles:\r\n  - url: A.exe\r\n    sha512: abc==\r\n    size: 42\r\npath: A.exe\r\n");
    expect(y.version).toBe('1.2.3-beta.1');
    expect(y.files).toEqual([{ url: 'A.exe', sha512: 'abc==', size: 42 }]);
  });

  it('compareFilesToManifest 报告缺失、多出、权限与符号链接差异', () => {
    const exp = {
      a: { sha256: '1', size: 1, mode: 0o644 },
      l: { type: 'symlink' as const, target: 'a', sha256: 'x', size: 0, mode: 0o755 },
      m: { sha256: '2', size: 2, mode: 0o755 },
    };
    const act = {
      a: { sha256: '1', size: 1, mode: 0o600 },
      l: { type: 'symlink' as const, target: 'b', sha256: 'y', size: 0, mode: 0o755 },
      extra: { sha256: '3', size: 3, mode: 0o644 },
    };
    const p = compareFilesToManifest(act, exp);
    expect(p.some((s) => s.startsWith('权限不一致：a'))).toBe(true);
    expect(p.some((s) => s.startsWith('符号链接目标不一致：l'))).toBe(true);
    expect(p).toContain('缺少文件：m');
    expect(p).toContain('多出文件：extra');
  });
});

describe('scripts/github-update-e2e 对模拟 GitHub 端到端', () => {
  it('mac 模式：选 beta Release、Range 取 pack 增量暂存，并逐文件比对通过', async () => {
    const root = makeTempDir();
    const tag = 'v0.2.0-beta.1';
    const { manifest, pack, packName } = await buildMacRelease(root, tag, '0.2.0-beta.1');
    const oldApp = join(root, 'old', 'Triumvir.app');
    writeApp(oldApp, '0.1.0', {
      'Contents/MacOS/Triumvir': 'bin-0.1.0',
      'Contents/Resources/shared.dat': 'unchanged-shared-data',
      'Contents/Resources/removed.txt': 'gone',
    });
    const mock = await startMock(
      [
        { tag_name: 'v0.1.0', prerelease: false, assets: [{ name: 'latest-mac.json' }] },
        { tag_name: tag, prerelease: true, assets: [{ name: 'latest-mac.json' }, { name: packName }] },
      ],
      { [`${tag}/latest-mac.json`]: Buffer.from(JSON.stringify(manifest)), [`${tag}/${packName}`]: pack },
    );
    const env = { TRIUMVIR_GITHUB_API_BASE: mock.baseUrl, TRIUMVIR_GITHUB_WEB_BASE: mock.baseUrl };
    const logs: string[] = [];
    const work = makeTempDir();
    const r = await runMacE2e({ source: '', channel: 'beta', platform: 'mac', from: oldApp, keep: false }, work, {
      env,
      log: (l) => logs.push(l),
      fetchOptions: { retries: 0 },
    });
    expect(r.tag).toBe(tag);
    expect(r.fromVersion).toBe('0.1.0');
    expect(r.toVersion).toBe('0.2.0-beta.1');
    expect(r.rangeRequests).toBe(mock.rangeRequests.length);
    expect(r.rangeRequests).toBeGreaterThan(0);
    // shared.dat 未变化，不应下载
    expect(r.downloadBytes).toBeLessThan(r.fullBytes);
    // 旧版保持原样
    expect(readFileSync(join(oldApp, 'Contents', 'Resources', 'removed.txt'), 'utf8')).toBe('gone');

    // main：成功退出 0；清单被篡改时非 0 并打印中文原因
    const out: string[] = [];
    expect(await main(['--platform', 'mac', '--from', oldApp], { env, log: (l) => out.push(l), fetchOptions: { retries: 0 } })).toBe(0);
    expect(out.at(-1)).toBe('✓ 端到端验证通过');
  });

  it('mac 模式：暂存结果与清单版本不一致时非 0 退出并打印中文原因', async () => {
    const root = makeTempDir();
    const tag = 'v0.2.0';
    const { manifest, pack, packName } = await buildMacRelease(root, tag, '0.2.0');
    const oldApp = join(root, 'old', 'Triumvir.app');
    writeApp(oldApp, '0.1.0', { 'Contents/MacOS/Triumvir': 'bin-0.1.0' });
    // 清单声称 0.3.0，但文件内容（Info.plist）仍是 0.2.0；pack 跨 tag 复用 v0.2.0 的附件
    const tampered2 = { ...manifest, version: '0.3.0' };
    const mock2 = await startMock(
      [{ tag_name: 'v0.3.0', prerelease: false, assets: [{ name: 'latest-mac.json' }] }],
      { 'v0.3.0/latest-mac.json': Buffer.from(JSON.stringify(tampered2)), [`${tag}/${packName}`]: pack },
    );
    const out2: string[] = [];
    const code2 = await main(['--platform', 'mac', '--from', oldApp, '--channel', 'stable'], {
      env: { TRIUMVIR_GITHUB_API_BASE: mock2.baseUrl, TRIUMVIR_GITHUB_WEB_BASE: mock2.baseUrl },
      log: (l) => out2.push(l),
      fetchOptions: { retries: 0 },
    });
    expect(code2).toBe(1);
    expect(out2.join('\n')).toContain('Info.plist 版本 0.2.0 与清单版本 0.3.0 不一致');
  });

  it('win 模式：解析 tag/feedUrl、下载 beta.yml 与安装包并校验 sha512 与 latest-win.json', async () => {
    const tag = 'v0.2.0-beta.1';
    const exe = Buffer.alloc(300_000, 7);
    const mock = await startMock(
      [{ tag_name: tag, prerelease: true, assets: [{ name: 'beta.yml' }, { name: 'latest-win.json' }] }],
      winAssets(tag, '0.2.0-beta.1', exe),
    );
    const env = { TRIUMVIR_GITHUB_API_BASE: mock.baseUrl, TRIUMVIR_GITHUB_WEB_BASE: mock.baseUrl };
    const work = makeTempDir();
    const r = await runWinE2e({ source: '', channel: 'beta', platform: 'win', keep: true }, work, {
      env,
      log: () => {},
      fetchOptions: { retries: 0 },
    });
    expect(r.tag).toBe(tag);
    expect(r.feedUrl).toBe(`${mock.baseUrl}/LeslieH666/Triumvir/releases/download/${encodeURIComponent(tag)}`);
    expect(r.size).toBe(exe.length);
    expect(readFileSync(r.installerPath).equals(exe)).toBe(true);
  });

  it('win 模式：sha512 或 latest-win.json 版本不一致时非 0 退出并给出中文原因', async () => {
    const tag = 'v0.2.0';
    const exe = Buffer.from('installer-bytes');
    for (const [opts, expected] of [
      [{ badSha: true }, 'sha512 与 beta.yml 不一致'],
      [{ jsonVersion: '0.1.9' }, 'latest-win.json 版本 0.1.9 与 beta.yml 版本 0.2.0 不一致'],
    ] as const) {
      const mock = await startMock(
        [{ tag_name: tag, prerelease: false, assets: [{ name: 'beta.yml' }] }],
        winAssets(tag, '0.2.0', exe, opts),
      );
      const out: string[] = [];
      const code = await main(['--platform', 'win'], {
        env: { TRIUMVIR_GITHUB_API_BASE: mock.baseUrl, TRIUMVIR_GITHUB_WEB_BASE: mock.baseUrl },
        log: (l) => out.push(l),
        fetchOptions: { retries: 0 },
      });
      expect(code).toBe(1);
      expect(out.join('\n')).toContain(expected);
    }
  });

  it('没有任何 Release 时给出清晰中文提示并非 0 退出', async () => {
    const mock = await startMock([], {});
    const out: string[] = [];
    const code = await main(['--platform', 'win'], {
      env: { TRIUMVIR_GITHUB_API_BASE: mock.baseUrl, TRIUMVIR_GITHUB_WEB_BASE: mock.baseUrl },
      log: (l) => out.push(l),
      fetchOptions: { retries: 0 },
    });
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('暂无满足该通道和平台附件要求的 Release');
  });
});
