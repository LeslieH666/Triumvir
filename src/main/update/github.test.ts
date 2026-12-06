import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../settings';
import { applyMacDeltaUpdate, computeMacUpdatePlan } from './macUpdater';
import { scanAppManifest, sha256Buffer, type MacBlobLocation, type MacLatestManifest } from './manifest';
import { UpdateService } from './service';
import {
  DEFAULT_GITHUB_REPO,
  DEFAULT_GITHUB_SOURCE,
  formatSourceLabel,
  GITHUB_RATE_LIMIT_ERROR,
  mapNetworkErrorMessage,
  mergePackRanges,
  resolveSourceBase,
  selectBetaReleaseTag,
  selectReleaseTag,
  SOURCE_ERROR,
  UpdateSourceClient,
} from './source';
import { WinUpdaterDriver } from './winUpdater';

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(prefix = 'triumvir-gh-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface MockGithubServerOptions {
  latestRelease?: { status?: number; body?: unknown; delayMs?: number };
  releasesList?: { status?: number; body?: unknown; delayMs?: number };
  assets?: Record<string, Buffer>; // key: `${tag}/${asset}`
  supportRange?: boolean;
  assetStatusOverride?: Record<string, number>;
  customHandler?: (req: IncomingMessage, res: ServerResponse) => boolean;
}

interface MockGithubServer {
  baseUrl: string;
  requests: Array<{
    url: string;
    headers: IncomingMessage['headers'];
  }>;
  close(): Promise<void>;
}

async function startMockGithubServer(opts: MockGithubServerOptions): Promise<MockGithubServer> {
  const requests: MockGithubServer['requests'] = [];
  const supportRange = opts.supportRange !== false;

  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    requests.push({ url, headers: { ...req.headers } });

    if (opts.customHandler?.(req, res)) {
      return;
    }

    // GitHub API: /repos/:owner/:repo/releases/latest
    if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url)) {
      const send = () => {
        const status = opts.latestRelease?.status ?? 200;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(opts.latestRelease?.body ?? {}));
      };
      if (opts.latestRelease?.delayMs) setTimeout(send, opts.latestRelease.delayMs);
      else send();
      return;
    }

    // GitHub API: /repos/:owner/:repo/releases?per_page=30
    if (/^\/repos\/[^/]+\/[^/]+\/releases(\?|$)/.test(url)) {
      const send = () => {
        const status = opts.releasesList?.status ?? 200;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(opts.releasesList?.body ?? []));
      };
      if (opts.releasesList?.delayMs) setTimeout(send, opts.releasesList.delayMs);
      else send();
      return;
    }

    // GitHub Download: /:owner/:repo/releases/download/:tag/:asset
    const dlMatch = /^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\/([^/?]+)$/.exec(url);
    if (dlMatch) {
      const tag = decodeURIComponent(dlMatch[1]);
      const asset = decodeURIComponent(dlMatch[2]);
      const key = `${tag}/${asset}`;

      const forcedStatus = opts.assetStatusOverride?.[key];
      if (forcedStatus) {
        res.writeHead(forcedStatus, { 'content-type': 'text/plain' });
        res.end(`forced ${forcedStatus}`);
        return;
      }

      const buf = opts.assets?.[key];
      if (!buf) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not Found');
        return;
      }

      const rangeHeader = req.headers.range;
      if (rangeHeader && supportRange) {
        const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader.trim());
        if (!m) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number(m[1]);
        const end = Math.min(buf.length - 1, Number(m[2]));
        const slice = buf.subarray(start, end + 1);
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': slice.length,
          'content-range': `bytes ${start}-${end}/${buf.length}`,
          'accept-ranges': 'bytes',
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, {
        'content-type': asset.endsWith('.json') ? 'application/json' : 'application/octet-stream',
        'content-length': buf.length,
      });
      res.end(buf);
      return;
    }

    res.writeHead(404);
    res.end('Unknown path');
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  const addr = srv.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        const idx = servers.indexOf(srv);
        if (idx >= 0) servers.splice(idx, 1);
        srv.close(() => r());
      }),
  };
}

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('更新源字符串解析与规范化', () => {
  it('空字符串默认解析为官方 GitHub 仓库，支持 github: 与 https://github.com/ 多种形式', () => {
    expect(resolveSourceBase('')).toEqual({
      kind: 'github',
      owner: 'LeslieH666',
      repo: 'Triumvir',
      normalized: DEFAULT_GITHUB_SOURCE,
    });
    expect(resolveSourceBase('   ')).toEqual({
      kind: 'github',
      owner: 'LeslieH666',
      repo: 'Triumvir',
      normalized: DEFAULT_GITHUB_SOURCE,
    });
    expect(resolveSourceBase('github:LeslieH666/Triumvir')).toEqual({
      kind: 'github',
      owner: 'LeslieH666',
      repo: 'Triumvir',
      normalized: 'github:LeslieH666/Triumvir',
    });
    expect(resolveSourceBase('https://github.com/Alice-1/My.App_2/')).toEqual({
      kind: 'github',
      owner: 'Alice-1',
      repo: 'My.App_2',
      normalized: 'github:Alice-1/My.App_2',
    });
    expect(resolveSourceBase('https://github.com/Alice-1/My.App_2.git')).toEqual({
      kind: 'github',
      owner: 'Alice-1',
      repo: 'My.App_2',
      normalized: 'github:Alice-1/My.App_2',
    });
  });

  it('保留原有 http(s) 目录源与本机绝对路径，并拒绝非法来源', () => {
    expect(resolveSourceBase('http://192.168.5.20:47900/')).toEqual({
      kind: 'http',
      baseUrl: 'http://192.168.5.20:47900',
    });
    expect(resolveSourceBase('https://updates.example.com/triumvir/')).toEqual({
      kind: 'http',
      baseUrl: 'https://updates.example.com/triumvir',
    });
    expect(resolveSourceBase('/tmp/releases')).toEqual({
      kind: 'local',
      dir: resolve('/tmp/releases'),
    });
    expect(resolveSourceBase('D:\\releases').kind).toBe('local');

    for (const bad of [
      'github:invalid',
      'github:bad_owner/repo',
      'github:owner/repo/extra',
      'https://github.com/owner/repo/releases',
      'relative/path',
      'ftp://example.com/dir',
      'http://',
    ]) {
      expect(() => resolveSourceBase(bad)).toThrow(SOURCE_ERROR);
    }
  });

  it('formatSourceLabel 与 SettingsStore 校验/规范化一致', () => {
    expect(formatSourceLabel('')).toBe(`GitHub · ${DEFAULT_GITHUB_REPO}`);
    expect(formatSourceLabel('https://github.com/foo/bar.git')).toBe('GitHub · foo/bar');
    expect(formatSourceLabel('http://192.168.1.9:47900')).toBe('局域网 http://192.168.1.9:47900');
    expect(formatSourceLabel('/tmp/rel')).toBe(`本机 ${resolve('/tmp/rel')}`);

    const dir = makeTempDir();
    const store = new SettingsStore(join(dir, 'settings.json'));
    const saved = store.setUpdate({
      channel: 'stable',
      source: 'https://github.com/foo/bar.git/',
      checkIntervalHours: 4,
      autoDownload: false,
      serveOnLan: false,
    });
    expect(saved.source).toBe('github:foo/bar');

    expect(() =>
      store.setUpdate({
        channel: 'stable',
        source: 'github:bad/extra/path',
        checkIntervalHours: 4,
        autoDownload: false,
        serveOnLan: false,
      }),
    ).toThrow(SOURCE_ERROR);
  });
});

describe('GitHub Releases 选择、平台附件兜底回退、缓存与限流处理', () => {
  it('stable 走 /releases/latest，beta 在非 draft（含 prerelease 和正式版）中选 semver 最大者', async () => {
    expect(
      selectBetaReleaseTag([
        { tag_name: 'v0.9.0', draft: true, prerelease: false },
        { tag_name: 'v0.2.0-beta.202612061200', draft: false, prerelease: true },
        { tag_name: 'v0.2.0', draft: false, prerelease: false },
        { tag_name: 'v0.1.9', draft: false, prerelease: false },
      ]),
    ).toBe('v0.2.0');

    expect(
      selectBetaReleaseTag([
        { tag_name: 'v0.2.0', draft: false, prerelease: false },
        { tag_name: 'v0.2.1-beta.202612061400', draft: false, prerelease: true },
      ]),
    ).toBe('v0.2.1-beta.202612061400');

    const mock = await startMockGithubServer({
      latestRelease: {
        body: {
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          assets: [{ name: 'latest-mac.json' }, { name: 'latest.yml' }, { name: 'beta.yml' }],
        },
      },
      releasesList: {
        body: [
          { tag_name: 'v0.3.0', draft: true, prerelease: false, assets: [{ name: 'latest-mac.json' }] },
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            assets: [{ name: 'latest-mac.json' }, { name: 'latest.yml' }, { name: 'beta.yml' }],
          },
          {
            tag_name: 'v0.2.0-beta.202612061100',
            draft: false,
            prerelease: true,
            assets: [{ name: 'latest-mac.json' }, { name: 'beta.yml' }],
          },
        ],
      },
      assets: {
        'v0.2.0/latest-mac.json': Buffer.from(JSON.stringify({ version: '0.2.0', files: {} })),
      },
    });

    const client = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: mock.baseUrl,
      githubWebBaseUrl: mock.baseUrl,
      githubToken: 'test-token-123',
      retries: 0,
    });

    const stableManifest = await client.readJson<{ version: string }>('stable/latest-mac.json');
    expect(stableManifest.version).toBe('0.2.0');

    // 再次读取 stable/latest-mac.json 命中缓存
    await client.readJson<{ version: string }>('stable/latest-mac.json');
    const apiStableReqs = mock.requests.filter((r) => r.url.includes('/releases/latest'));
    expect(apiStableReqs.length).toBe(1);
    expect(apiStableReqs[0].headers['accept']).toBe('application/vnd.github+json');
    expect(apiStableReqs[0].headers['user-agent']).toBe('Triumvir-Updater');
    expect(apiStableReqs[0].headers['authorization']).toBe('Bearer test-token-123');

    // beta 通道遇到更新的 stable v0.2.0
    expect(await client.resolveGithubTag('beta', 'beta.yml')).toBe('v0.2.0');
    const apiBetaReqs = mock.requests.filter((r) => r.url.includes('/releases?per_page=30'));
    expect(apiBetaReqs.length).toBe(1);

    // Windows generic feedUrl 映射到 releases/download/<tag>
    const winDriver = new WinUpdaterDriver(makeTempDir(), {
      githubApiBaseUrl: mock.baseUrl,
      githubWebBaseUrl: mock.baseUrl,
      retries: 0,
    });
    const feedUrl = await winDriver.resolveFeedUrl('github:LeslieH666/Triumvir', 'beta', client);
    expect(feedUrl).toBe(`${mock.baseUrl}/LeslieH666/Triumvir/releases/download/v0.2.0`);
    await winDriver.dispose();
  });

  it('最新 Release 缺少当前平台附件时，stable 与 beta 通道均按 assets 回退到下一个满足条件的版本', async () => {
    const releases = [
      {
        tag_name: 'v0.3.0-beta.202612061600',
        draft: false,
        prerelease: true,
        assets: [{ name: 'latest-mac.json' }], // 缺少 Windows beta.yml
      },
      {
        tag_name: 'v0.2.0',
        draft: false,
        prerelease: false,
        assets: [{ name: 'latest-mac.json' }], // 正式版缺少 Windows latest.yml / beta.yml
      },
      {
        tag_name: 'v0.1.9',
        draft: false,
        prerelease: false,
        assets: [{ name: 'latest-mac.json' }, { name: 'latest.yml' }, { name: 'beta.yml' }],
      },
    ];

    // 纯函数验证
    expect(selectReleaseTag(releases, 'stable', 'latest.yml')).toBe('v0.1.9');
    expect(selectReleaseTag(releases, 'beta', 'beta.yml')).toBe('v0.1.9');
    expect(selectReleaseTag(releases, 'beta', 'latest-mac.json')).toBe('v0.3.0-beta.202612061600');

    // 端到端通过本地 mock GitHub API 验证 stable/latest 缺附件时的回退逻辑
    const mock = await startMockGithubServer({
      latestRelease: {
        body: {
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          assets: [{ name: 'latest-mac.json' }], // latest 缺少 latest.yml
        },
      },
      releasesList: { body: releases },
      assets: {
        'v0.2.0/latest-mac.json': Buffer.from(JSON.stringify({ version: '0.2.0', files: {} })),
      },
    });

    const client = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: mock.baseUrl,
      githubWebBaseUrl: mock.baseUrl,
      retries: 0,
    });

    // macOS 命中 v0.2.0
    const macManifest = await client.readJson<{ version: string }>('stable/latest-mac.json');
    expect(macManifest.version).toBe('0.2.0');

    // Windows stable 回退到包含 latest.yml 的 v0.1.9；beta 回退到包含 beta.yml 的 v0.1.9
    const winDriver = new WinUpdaterDriver(makeTempDir(), {
      githubApiBaseUrl: mock.baseUrl,
      githubWebBaseUrl: mock.baseUrl,
      retries: 0,
    });
    expect(await winDriver.resolveFeedUrl('github:LeslieH666/Triumvir', 'stable', client)).toBe(
      `${mock.baseUrl}/LeslieH666/Triumvir/releases/download/v0.1.9`,
    );
    expect(await winDriver.resolveFeedUrl('github:LeslieH666/Triumvir', 'beta', client)).toBe(
      `${mock.baseUrl}/LeslieH666/Triumvir/releases/download/v0.1.9`,
    );
    await winDriver.dispose();
  });

  it('403 / 429 限流返回可读中文错误且不重试', async () => {
    for (const status of [403, 429]) {
      const mock = await startMockGithubServer({
        latestRelease: { status, body: { message: 'API rate limit exceeded' } },
        releasesList: { status, body: { message: 'API rate limit exceeded' } },
      });
      const client = new UpdateSourceClient('', {
        githubApiBaseUrl: mock.baseUrl,
        githubWebBaseUrl: mock.baseUrl,
        retries: 2,
        retryDelayMs: 5,
      });

      await expect(client.readJson('stable/latest-mac.json')).rejects.toThrow(GITHUB_RATE_LIMIT_ERROR);
      await expect(client.readJson('beta/latest-mac.json')).rejects.toThrow(GITHUB_RATE_LIMIT_ERROR);
      expect(mock.requests.length).toBe(2);
      await mock.close();
    }
  });

  it('网络断连/超时错误统一映射为中文提示', async () => {
    expect(mapNetworkErrorMessage(new TypeError('fetch failed'), true)).toBe('无法连接 GitHub，请检查网络后重试');
    expect(mapNetworkErrorMessage(new Error('net::ERR_INTERNET_DISCONNECTED'), true)).toBe(
      '无法连接 GitHub，请检查网络后重试',
    );
    expect(mapNetworkErrorMessage(new Error('request timed out'), true)).toBe('连接 GitHub 超时，请检查网络后重试');
    expect(mapNetworkErrorMessage(new Error('HttpError: 429 Too Many Requests'), true)).toBe(GITHUB_RATE_LIMIT_ERROR);
    expect(mapNetworkErrorMessage(new TypeError('fetch failed'), false)).toBe('无法连接更新服务器，请检查网络后重试');

    // 真实访问已关闭的本地端口 -> 映射为中文“无法连接 GitHub”
    const closedServer = createServer();
    await new Promise<void>((r) => closedServer.listen(0, '127.0.0.1', r));
    const port = (closedServer.address() as { port: number }).port;
    await new Promise<void>((r) => closedServer.close(() => r()));

    const client = new UpdateSourceClient('', {
      githubApiBaseUrl: `http://127.0.0.1:${port}`,
      githubWebBaseUrl: `http://127.0.0.1:${port}`,
      retries: 0,
    });
    await expect(client.readJson('stable/latest-mac.json')).rejects.toThrow('无法连接 GitHub，请检查网络后重试');
  });
});

describe('macOS pack Range 合并下载、200 兜底、空闲超时、重试进度与安全清理', () => {
  it('相邻间隔 < 1MB 合并为单次 Range，>= 1MB 拆分为多次 Range', () => {
    const mkReq = (name: string, offset: number, size: number) => ({
      sha256: name,
      size,
      destPath: `/tmp/${name}`,
      location: { tag: 'v0.1.0', asset: 'mac-pack-0.1.0-1.bin', offset, size },
    });

    const merged = mergePackRanges([
      mkReq('c', 2 * 1024 * 1024, 100),
      mkReq('a', 0, 50),
      mkReq('b', 100, 80),
    ]);

    expect(merged.length).toBe(2);
    expect(merged[0]).toMatchObject({ start: 0, end: 179 });
    expect(merged[0].items.map((i) => i.sha256)).toEqual(['a', 'b']);
    expect(merged[1]).toMatchObject({ start: 2 * 1024 * 1024, end: 2 * 1024 * 1024 + 99 });
  });

  it('206 Range 合并切片与 200 整读兜底均可正确还原并校验跨 tag 复用的 blobs', async () => {
    const blobA = Buffer.from('alpha-blob-payload-111');
    const blobB = Buffer.from('beta-blob-payload-222222');
    const gapSmall = Buffer.alloc(128, 0x55);
    const gapLarge = Buffer.alloc(1024 * 1024 + 64, 0xaa);
    const blobC = Buffer.from('gamma-blob-payload-333333333');
    const packV2 = Buffer.concat([blobA, gapSmall, blobB, gapLarge, blobC]);

    const blobOld = Buffer.from('reused-from-v1-pack');
    const packV1 = Buffer.concat([Buffer.from('pad-'), blobOld]);

    const shaA = sha256Buffer(blobA);
    const shaB = sha256Buffer(blobB);
    const shaC = sha256Buffer(blobC);
    const shaOld = sha256Buffer(blobOld);
    const shaEmpty = sha256Buffer(Buffer.alloc(0));

    const locA: MacBlobLocation = { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: blobA.length };
    const locB: MacBlobLocation = {
      tag: 'v0.2.0',
      asset: 'mac-pack-0.2.0-1.bin',
      offset: blobA.length + gapSmall.length,
      size: blobB.length,
    };
    const locC: MacBlobLocation = {
      tag: 'v0.2.0',
      asset: 'mac-pack-0.2.0-1.bin',
      offset: blobA.length + gapSmall.length + blobB.length + gapLarge.length,
      size: blobC.length,
    };
    const locOld: MacBlobLocation = { tag: 'v0.1.0', asset: 'mac-pack-0.1.0-1.bin', offset: 4, size: blobOld.length };
    const locEmpty: MacBlobLocation = { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: 0 };

    const mock206 = await startMockGithubServer({
      supportRange: true,
      assets: {
        'v0.2.0/mac-pack-0.2.0-1.bin': packV2,
        'v0.1.0/mac-pack-0.1.0-1.bin': packV1,
      },
    });
    const out206 = makeTempDir();
    const client206 = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: mock206.baseUrl,
      githubWebBaseUrl: mock206.baseUrl,
      retries: 0,
    });

    let reported206 = 0;
    await client206.fetchVerifiedBlobsFromPacks(
      [
        { sha256: shaA, size: blobA.length, destPath: join(out206, shaA), location: locA },
        { sha256: shaB, size: blobB.length, destPath: join(out206, shaB), location: locB },
        { sha256: shaC, size: blobC.length, destPath: join(out206, shaC), location: locC },
        { sha256: shaOld, size: blobOld.length, destPath: join(out206, shaOld), location: locOld },
        { sha256: shaEmpty, size: 0, destPath: join(out206, shaEmpty), location: locEmpty },
      ],
      (n) => {
        reported206 += n;
      },
    );

    expect(readFileSync(join(out206, shaA)).equals(blobA)).toBe(true);
    expect(readFileSync(join(out206, shaB)).equals(blobB)).toBe(true);
    expect(readFileSync(join(out206, shaC)).equals(blobC)).toBe(true);
    expect(readFileSync(join(out206, shaOld)).equals(blobOld)).toBe(true);
    expect(readFileSync(join(out206, shaEmpty)).length).toBe(0);
    expect(reported206).toBe(blobA.length + blobB.length + blobC.length + blobOld.length);

    expect(mock206.requests.length).toBe(3);
    expect(mock206.requests[0].headers['range']).toBe(`bytes=0-${locB.offset + locB.size - 1}`);
    expect(mock206.requests[1].headers['range']).toBe(`bytes=${locC.offset}-${locC.offset + locC.size - 1}`);
    expect(mock206.requests[2].headers['range']).toBe(`bytes=4-${4 + blobOld.length - 1}`);

    // 200 整包兜底
    const mock200 = await startMockGithubServer({
      supportRange: false,
      assets: {
        'v0.2.0/mac-pack-0.2.0-1.bin': packV2,
        'v0.1.0/mac-pack-0.1.0-1.bin': packV1,
      },
    });
    const out200 = makeTempDir();
    const client200 = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: mock200.baseUrl,
      githubWebBaseUrl: mock200.baseUrl,
      retries: 0,
    });

    await client200.fetchVerifiedBlobsFromPacks([
      { sha256: shaA, size: blobA.length, destPath: join(out200, shaA), location: locA },
      { sha256: shaB, size: blobB.length, destPath: join(out200, shaB), location: locB },
      { sha256: shaC, size: blobC.length, destPath: join(out200, shaC), location: locC },
      { sha256: shaOld, size: blobOld.length, destPath: join(out200, shaOld), location: locOld },
    ]);

    expect(readFileSync(join(out200, shaA)).equals(blobA)).toBe(true);
    expect(readFileSync(join(out200, shaB)).equals(blobB)).toBe(true);
    expect(readFileSync(join(out200, shaC)).equals(blobC)).toBe(true);
    expect(readFileSync(join(out200, shaOld)).equals(blobOld)).toBe(true);
    expect(mock200.requests.length).toBe(2);
  });

  it('206 缺少或错配 Content-Range 时直接报错，不静默错位写入', async () => {
    const payload = Buffer.from('0123456789');
    const sha = sha256Buffer(payload);

    for (const contentRange of [undefined, 'bytes 1-9/10', 'bytes 0-8/10']) {
      const mock = await startMockGithubServer({
        customHandler: (_req, res) => {
          const headers: Record<string, string | number> = {
            'content-type': 'application/octet-stream',
            'content-length': payload.length,
          };
          if (contentRange) headers['content-range'] = contentRange;
          res.writeHead(206, headers);
          res.end(payload);
          return true;
        },
      });
      const outDir = makeTempDir();
      const client = new UpdateSourceClient('github:LeslieH666/Triumvir', {
        githubApiBaseUrl: mock.baseUrl,
        githubWebBaseUrl: mock.baseUrl,
        retries: 0,
      });

      await expect(
        client.fetchVerifiedBlobsFromPacks([
          {
            sha256: sha,
            size: payload.length,
            destPath: join(outDir, sha),
            location: { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: payload.length },
          },
        ]),
      ).rejects.toThrow('GitHub 返回的文件范围有误');
      expect(readdirSync(outDir)).toEqual([]);
      await mock.close();
    }
  });

  it('大文件流式下载按空闲超时控制，中途断流重试不重复累加进度且不残留 .part 文件', async () => {
    const payload = Buffer.from('part1-data--part2-data--part3-data');
    const sha = sha256Buffer(payload);

    // 1) 持续有数据流动（每次间隔 35ms，总耗时 140ms > idleTimeoutMs=90ms）应正常成功
    const slowOk = await startMockGithubServer({
      customHandler: (_req, res) => {
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
        });
        const chunks = [payload.subarray(0, 10), payload.subarray(10, 20), payload.subarray(20)];
        chunks.forEach((c, idx) => {
          setTimeout(() => {
            res.write(c);
            if (idx === chunks.length - 1) res.end();
          }, (idx + 1) * 35);
        });
        return true;
      },
    });
    const outSlow = makeTempDir();
    const slowClient = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: slowOk.baseUrl,
      githubWebBaseUrl: slowOk.baseUrl,
      idleTimeoutMs: 120,
      retries: 0,
    });
    await slowClient.fetchVerifiedBlobsFromPacks([
      {
        sha256: sha,
        size: payload.length,
        destPath: join(outSlow, sha),
        location: { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: payload.length },
      },
    ]);
    expect(readFileSync(join(outSlow, sha)).equals(payload)).toBe(true);

    // 2) 中途完全停流超过 idleTimeoutMs -> 超时中文提示且等待写流关闭后清理 .part
    const stalled = await startMockGithubServer({
      customHandler: (_req, res) => {
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
        });
        res.write(payload.subarray(0, 8));
        // 故意不结束，触发空闲超时
        return true;
      },
    });
    const outStalled = makeTempDir();
    const stalledClient = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: stalled.baseUrl,
      githubWebBaseUrl: stalled.baseUrl,
      idleTimeoutMs: 80,
      retries: 0,
    });
    await expect(
      stalledClient.fetchVerifiedBlobsFromPacks([
        {
          sha256: sha,
          size: payload.length,
          destPath: join(outStalled, sha),
          location: { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: payload.length },
        },
      ]),
    ).rejects.toThrow('连接 GitHub 超时，请检查网络后重试');
    expect(readdirSync(outStalled)).toEqual([]);

    // 3) 首次断流重试成功：进度上报字节数不重复累加
    let attempt = 0;
    const flaky = await startMockGithubServer({
      customHandler: (_req, res) => {
        attempt++;
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
        });
        if (attempt === 1) {
          res.write(payload.subarray(0, 12));
          setTimeout(() => res.end(), 10); // 提前截断，触发重试
        } else {
          res.end(payload);
        }
        return true;
      },
    });
    const outFlaky = makeTempDir();
    const flakyClient = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: flaky.baseUrl,
      githubWebBaseUrl: flaky.baseUrl,
      retries: 1,
      retryDelayMs: 10,
    });
    let totalReported = 0;
    await flakyClient.fetchVerifiedBlobsFromPacks(
      [
        {
          sha256: sha,
          size: payload.length,
          destPath: join(outFlaky, sha),
          location: { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: payload.length },
        },
      ],
      (delta) => {
        totalReported += delta;
      },
    );
    expect(attempt).toBe(2);
    expect(totalReported).toBe(payload.length); // 绝不超过真实字节数
    expect(readFileSync(join(outFlaky, sha)).equals(payload)).toBe(true);
    expect(readdirSync(outFlaky)).toEqual([sha]);
  });

  it('pack 中某 blob SHA-256 校验失败时报错并清理临时文件', async () => {
    const tamperedPack = Buffer.from('corrupted-payload-bytes');
    const expectedSha = sha256Buffer('original-expected-bytes');
    const mock = await startMockGithubServer({
      supportRange: true,
      assets: {
        'v0.2.0/mac-pack-0.2.0-1.bin': tamperedPack,
      },
    });

    const outDir = makeTempDir();
    const dest = join(outDir, expectedSha);
    const client = new UpdateSourceClient('github:LeslieH666/Triumvir', {
      githubApiBaseUrl: mock.baseUrl,
      githubWebBaseUrl: mock.baseUrl,
      retries: 0,
    });

    await expect(
      client.fetchVerifiedBlobsFromPacks([
        {
          sha256: expectedSha,
          size: tamperedPack.length,
          destPath: dest,
          location: { tag: 'v0.2.0', asset: 'mac-pack-0.2.0-1.bin', offset: 0, size: tamperedPack.length },
        },
      ]),
    ).rejects.toThrow('SHA-256');

    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('GitHub 源 mac 更新清单缺少 blobLocations 时明确报错，完整清单可端到端完成增量升级', async () => {
    const root = makeTempDir();
    const currentApp = join(root, 'apps', 'Triumvir.app');
    const targetApp = join(root, 'target', 'Triumvir.app');

    mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(currentApp, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
    writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'bin-v1');
    chmodSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);
    writeFileSync(join(currentApp, 'Contents', 'Resources', 'shared.dat'), 'unchanged-shared-data');

    mkdirSync(join(targetApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(targetApp, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(join(targetApp, 'Contents', 'Info.plist'), 'v2-gh');
    writeFileSync(join(targetApp, 'Contents', 'MacOS', 'Triumvir'), 'bin-v2-gh');
    chmodSync(join(targetApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);
    writeFileSync(join(targetApp, 'Contents', 'Resources', 'shared.dat'), 'unchanged-shared-data');
    writeFileSync(join(targetApp, 'Contents', 'Resources', 'added.txt'), 'new-file-from-pack');

    const scan = await scanAppManifest(targetApp);
    const { diff } = await computeMacUpdatePlan(currentApp, {
      version: '0.2.0',
      releasedAt: Date.now(),
      notes: '- gh update',
      fullBytes: scan.fullBytes,
      files: scan.files,
    });

    expect(diff.blobsToDownload.length).toBe(3);

    const packChunks: Buffer[] = [];
    const blobLocations: Record<string, MacBlobLocation> = {};
    let offset = 0;
    for (const [relPath, entry] of Object.entries(scan.files)) {
      if (entry.type === 'symlink' || blobLocations[entry.sha256]) continue;
      const content = readFileSync(join(targetApp, relPath));
      packChunks.push(content);
      blobLocations[entry.sha256] = {
        tag: 'v0.2.0',
        asset: 'mac-pack-0.2.0-1.bin',
        offset,
        size: content.length,
      };
      offset += content.length;
    }
    const packBuf = Buffer.concat(packChunks);

    const manifestNoLoc: MacLatestManifest = {
      version: '0.2.0',
      releasedAt: Date.now(),
      notes: '- missing locations',
      fullBytes: scan.fullBytes,
      files: scan.files,
    };

    const manifestWithLoc: MacLatestManifest = {
      ...manifestNoLoc,
      blobLocations,
    };

    const mock = await startMockGithubServer({
      latestRelease: {
        body: { tag_name: 'v0.2.0', draft: false, prerelease: false, assets: [{ name: 'latest-mac.json' }] },
      },
      assets: {
        'v0.2.0/latest-mac.json': Buffer.from(JSON.stringify(manifestWithLoc)),
        'v0.2.0/mac-pack-0.2.0-1.bin': packBuf,
      },
    });

    const client = new UpdateSourceClient('', {
      githubApiBaseUrl: mock.baseUrl,
      githubWebBaseUrl: mock.baseUrl,
      retries: 0,
    });

    await expect(
      applyMacDeltaUpdate({
        currentAppPath: currentApp,
        blobsDir: join(root, 'blobs-err'),
        channel: 'stable',
        manifest: manifestNoLoc,
        diff,
        source: client,
        signApp: async () => undefined,
        verifyApp: async () => undefined,
        getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
      }),
    ).rejects.toThrow('更新清单缺少 blob 位置');

    const staged = await applyMacDeltaUpdate({
      currentAppPath: currentApp,
      blobsDir: join(root, 'blobs-ok'),
      channel: 'stable',
      manifest: manifestWithLoc,
      diff,
      source: client,
      signApp: async () => undefined,
      verifyApp: async () => undefined,
      getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
    });
    expect(readFileSync(join(staged, 'Contents', 'Info.plist'), 'utf8')).toBe('v2-gh');
    expect(readFileSync(join(staged, 'Contents', 'Resources', 'added.txt'), 'utf8')).toBe('new-file-from-pack');

    const settings = new SettingsStore(join(root, 'settings.json'));
    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.0',
      platform: 'darwin',
      userDataDir: join(root, 'userData'),
      settings,
      macAppPath: currentApp,
      lanPort: 0,
      sourceClientOptions: {
        githubApiBaseUrl: mock.baseUrl,
        githubWebBaseUrl: mock.baseUrl,
        retries: 0,
      },
    });
    expect(svc.getStatus().sourceLabel).toBe(`GitHub · ${DEFAULT_GITHUB_REPO}`);
    const st = await svc.check();
    expect(st.phase).toBe('available');
    expect(st.version).toBe('0.2.0');
    expect(st.downloadBytes).toBe(diff.downloadBytes);
    expect(st.sourceLabel).toBe(`GitHub · ${DEFAULT_GITHUB_REPO}`);
    await svc.stop();
  });

  it('UpdateService 在检查进行中切换来源或通道时，丢弃旧修订号晚到的检查结果', async () => {
    const root = makeTempDir();
    const currentApp = join(root, 'apps', 'Triumvir.app');
    mkdirSync(join(currentApp, 'Contents'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');

    const mock = await startMockGithubServer({
      latestRelease: {
        delayMs: 120,
        body: { tag_name: 'v0.9.0', draft: false, prerelease: false, assets: [{ name: 'latest-mac.json' }] },
      },
      assets: {
        'v0.9.0/latest-mac.json': Buffer.from(
          JSON.stringify({
            version: '0.9.0',
            releasedAt: Date.now(),
            notes: 'stale stable result',
            fullBytes: 100,
            files: {},
          }),
        ),
      },
    });

    const settings = new SettingsStore(join(root, 'settings.json'));
    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.0',
      platform: 'darwin',
      userDataDir: join(root, 'userData'),
      settings,
      macAppPath: currentApp,
      lanPort: 0,
      sourceClientOptions: {
        githubApiBaseUrl: mock.baseUrl,
        githubWebBaseUrl: mock.baseUrl,
        retries: 0,
      },
    });

    const slowCheck = svc.check();
    // 检查尚未返回前切换到 beta + 新仓库
    await svc.setSettings({
      channel: 'beta',
      source: 'github:other/repo',
      checkIntervalHours: 0,
      autoDownload: false,
      serveOnLan: false,
    });
    await slowCheck;

    const st = svc.getStatus();
    expect(st.phase).toBe('idle');
    expect(st.version).toBeUndefined();
    expect(st.channel).toBe('beta');
    expect(st.sourceLabel).toBe('GitHub · other/repo');
    await svc.stop();
  });
});

interface ReleaseScriptModule {
  parseArgs(argv: string[], defaultPlatform?: string): {
    channel: string;
    platform: string;
    notes?: string;
    github: boolean;
    dryRun: boolean;
    repo: string;
  };
  validateGitPublishState(opts: {
    porcelain: string;
    headSha: string;
    remoteBranches: string | string[];
  }): { ok: boolean; headSha: string; errors: string[] };
  fetchPaginatedGithubReleases<T>(
    fetchPage: (page: number, perPage: number) => Promise<T[]> | T[],
    maxPages?: number,
  ): Promise<T[]>;
  deriveReleaseVersion(opts: {
    pkgVersion: string;
    channel: string;
    publishedVersion?: string;
    now?: Date;
  }): { version: string; writeBackPkgVersion: string | null };
  selectPublishedVersionFromReleases(
    releases: Array<{ tag_name?: string; draft?: boolean; prerelease?: boolean }>,
    channel: string,
  ): string | undefined;
  mergeExistingBlobLocations(
    manifests: Array<{ tag: string; manifest: { blobLocations?: Record<string, MacBlobLocation> } }>,
    validAssetsByTag?: Map<string, Set<string> | Map<string, number>>,
  ): Record<string, MacBlobLocation>;
  packMacBlobs(opts: {
    files: Record<string, { type?: string; sha256: string; size: number; mode: number }>;
    sourceFileBySha: Map<string, string>;
    existingBlobLocations?: Record<string, MacBlobLocation>;
    version: string;
    tag: string;
    outDir: string;
    maxPackBytes?: number;
  }): {
    blobLocations: Record<string, MacBlobLocation>;
    packFiles: Array<{ name: string; path: string; size: number; blobCount: number }>;
    newBlobs: number;
    reusedBlobs: number;
    packedBytes: number;
  };
  validateStagingAssets(stagingDir: string, assetPaths: string[]): string[];
  buildGithubReleasePlan(opts: {
    repo: string;
    tag: string;
    channel: string;
    notesFileName: string;
    targetCommit: string;
    existingRelease: { exists: boolean; isDraft: boolean } | null;
    assetFilenames: string[];
  }): { prepareArgs: string[]; uploadArgs: string[]; publishArgs: string[] };
}

describe('scripts/release.mjs 审查修复与纯函数单元测试（不调用 gh 写操作）', () => {
  const releaseScriptPath = resolve(import.meta.dirname, '../../../scripts/release.mjs');
  const loadReleaseModule = async (): Promise<ReleaseScriptModule> => {
    return (await import(pathToFileURL(releaseScriptPath).href)) as ReleaseScriptModule;
  };

  it('parseArgs 拒绝缺失值与把 --xxx 误吃成值（含 --github --notes --dry-run CLI 回归）', async () => {
    const mod = await loadReleaseModule();

    // 必须报错：--notes 后面紧跟 --dry-run，绝不能把 --dry-run 吃成 notes 导致进入真实发布
    expect(() => mod.parseArgs(['--github', '--notes', '--dry-run'], 'all')).toThrow('缺少值');
    expect(() => mod.parseArgs(['--github', '--notes'], 'all')).toThrow('缺少值');
    expect(() => mod.parseArgs(['--channel', '--github'], 'all')).toThrow('缺少值');
    expect(() => mod.parseArgs(['--platform', '-n', 'ok'], 'mac')).toThrow('缺少值');
    expect(() => mod.parseArgs(['--github', '--dry-run', '--repo', '--channel', 'beta'], 'mac')).toThrow('缺少值');
    expect(() => mod.parseArgs(['--dry-run'], 'mac')).toThrow('--dry-run');

    // 非 dry-run 的 --github 强制要求 --platform all
    expect(() => mod.parseArgs(['--github', '--platform', 'mac'], 'mac')).toThrow('--platform all');
    expect(mod.parseArgs(['--github', '--platform', 'all'], 'mac')).toMatchObject({
      channel: 'stable',
      platform: 'all',
      github: true,
      dryRun: false,
    });
    // --dry-run 允许单平台预演，且 --notes=... 允许以 -- 开头的内容，普通列表项 "- xxx" 也允许
    expect(
      mod.parseArgs(['--channel', 'beta', '--platform', 'mac', '--github', '--dry-run', '--notes=--raw-flag'], 'mac'),
    ).toMatchObject({
      channel: 'beta',
      platform: 'mac',
      github: true,
      dryRun: true,
      notes: '--raw-flag',
    });
    expect(
      mod.parseArgs(['--channel', 'beta', '--platform', 'mac', '--github', '--dry-run', '--notes', '- 修复问题'], 'mac')
        .notes,
    ).toBe('- 修复问题');

    // 子进程 CLI 回归：node scripts/release.mjs --github --notes --dry-run 必须非零退出且报错
    const cli = spawnSync(process.execPath, [releaseScriptPath, '--github', '--notes', '--dry-run'], {
      encoding: 'utf8',
    });
    expect(cli.status).not.toBe(0);
    expect(cli.stderr).toContain('缺少值');
  });

  it('版本推导按完整 semver 取基线：覆盖 0.1.9 遇到已发布 0.2.0 与跨线 beta', async () => {
    const mod = await loadReleaseModule();

    // 0.1.9 遇到已发布 0.2.0（stable）-> 0.2.1（绝不能推出更旧的 0.1.10）
    expect(
      mod.deriveReleaseVersion({
        pkgVersion: '0.1.9',
        channel: 'stable',
        publishedVersion: '0.2.0',
      }),
    ).toEqual({
      version: '0.2.1',
      writeBackPkgVersion: '0.2.1',
    });

    // 0.1.9 遇到已发布 0.2.0（beta）-> 0.2.1-beta.*（严格大于 0.2.0）
    const betaAfterMajorMinor = mod.deriveReleaseVersion({
      pkgVersion: '0.1.9',
      channel: 'beta',
      publishedVersion: '0.2.0',
      now: new Date(2026, 11, 6, 15, 30),
    });
    expect(betaAfterMajorMinor.version).toBe('0.2.1-beta.202612061530');

    // 0.1.9 遇到同分钟已发布 0.2.0-beta.202612061530 -> 0.2.0-beta.202612061531
    const betaCrossLine = mod.deriveReleaseVersion({
      pkgVersion: '0.1.9',
      channel: 'beta',
      publishedVersion: '0.2.0-beta.202612061530',
      now: new Date(2026, 11, 6, 15, 30),
    });
    expect(betaCrossLine.version).toBe('0.2.0-beta.202612061531');
  });

  it('fetchPaginatedGithubReleases 正确翻页且最多翻 5 页', async () => {
    const mod = await loadReleaseModule();

    // 3 页（100, 100, 25）-> 第 3 页后停止
    const visited1: number[] = [];
    const res1 = await mod.fetchPaginatedGithubReleases((page) => {
      visited1.push(page);
      if (page < 3) return Array.from({ length: 100 }, (_, i) => ({ tag_name: `v0.${page}.${i}` }));
      return Array.from({ length: 25 }, (_, i) => ({ tag_name: `v0.3.${i}` }));
    });
    expect(visited1).toEqual([1, 2, 3]);
    expect(res1.length).toBe(225);

    // 超过 5 页时最多翻 5 页
    const visited2: number[] = [];
    const res2 = await mod.fetchPaginatedGithubReleases((page) => {
      visited2.push(page);
      return Array.from({ length: 100 }, (_, i) => ({ tag_name: `v1.${page}.${i}` }));
    });
    expect(visited2).toEqual([1, 2, 3, 4, 5]);
    expect(res2.length).toBe(500);
  });

  it('validateGitPublishState 拒绝脏工作区或未推送到 origin 的 HEAD', async () => {
    const mod = await loadReleaseModule();
    const sha = 'a'.repeat(40);

    expect(
      mod.validateGitPublishState({ porcelain: '', headSha: sha, remoteBranches: '  origin/main\n' }),
    ).toEqual({ ok: true, headSha: sha, errors: [] });

    const dirty = mod.validateGitPublishState({
      porcelain: ' M package.json\n',
      headSha: sha,
      remoteBranches: '  origin/main\n',
    });
    expect(dirty.ok).toBe(false);
    expect(dirty.errors[0]).toContain('未提交改动');

    const unpushed = mod.validateGitPublishState({
      porcelain: '',
      headSha: sha,
      remoteBranches: '',
    });
    expect(unpushed.ok).toBe(false);
    expect(unpushed.errors[0]).toContain('尚未推送到 origin');
  });

  it('buildGithubReleasePlan 实现草稿原子发布流程并拒绝覆盖已公开 Release，validateStagingAssets 拦截非法文件名', async () => {
    const mod = await loadReleaseModule();
    const sha = 'b'.repeat(40);

    // 1) 新建 Release：create --draft --target <sha> -> upload -> edit --draft=false --latest
    const freshStable = mod.buildGithubReleasePlan({
      repo: 'LeslieH666/Triumvir',
      tag: 'v0.2.0',
      channel: 'stable',
      notesFileName: '.release-notes.md',
      targetCommit: sha,
      existingRelease: { exists: false, isDraft: false },
      assetFilenames: ['latest-mac.json', 'latest.yml', 'beta.yml'],
    });
    expect(freshStable.prepareArgs).toEqual([
      'release',
      'create',
      'v0.2.0',
      '--repo',
      'LeslieH666/Triumvir',
      '--draft',
      '--target',
      sha,
      '--title',
      'Triumvir v0.2.0',
      '--notes-file',
      '.release-notes.md',
    ]);
    expect(freshStable.uploadArgs).toEqual([
      'release',
      'upload',
      'v0.2.0',
      '--repo',
      'LeslieH666/Triumvir',
      '--clobber',
      'latest-mac.json',
      'latest.yml',
      'beta.yml',
    ]);
    expect(freshStable.publishArgs).toContain('--draft=false');
    expect(freshStable.publishArgs).toContain('--latest');

    // 2) 已有草稿可继续补传并公开（beta）
    const resumeDraft = mod.buildGithubReleasePlan({
      repo: 'LeslieH666/Triumvir',
      tag: 'v0.2.1-beta.202612061500',
      channel: 'beta',
      notesFileName: '.release-notes.md',
      targetCommit: sha,
      existingRelease: { exists: true, isDraft: true },
      assetFilenames: ['latest-mac.json'],
    });
    expect(resumeDraft.prepareArgs.slice(0, 3)).toEqual(['release', 'edit', 'v0.2.1-beta.202612061500']);
    expect(resumeDraft.prepareArgs).toContain('--draft');
    expect(resumeDraft.publishArgs).toContain('--draft=false');
    expect(resumeDraft.publishArgs).toContain('--prerelease');
    expect(resumeDraft.publishArgs).toContain('--latest=false');

    // 3) 已公开（非 draft）的同名 tag 一律拒绝
    expect(() =>
      mod.buildGithubReleasePlan({
        repo: 'LeslieH666/Triumvir',
        tag: 'v0.2.0',
        channel: 'stable',
        notesFileName: '.release-notes.md',
        targetCommit: sha,
        existingRelease: { exists: true, isDraft: false },
        assetFilenames: ['latest-mac.json'],
      }),
    ).toThrow('已公开发布，禁止覆盖');

    // 4) validateStagingAssets 仅允许 stagingDir 内不含 # / 空格的受控文件名
    const stageDir = makeTempDir();
    expect(
      mod.validateStagingAssets(stageDir, [join(stageDir, 'latest-mac.json'), join(stageDir, 'mac-pack-0.2.0-1.bin')]),
    ).toEqual(['latest-mac.json', 'mac-pack-0.2.0-1.bin']);
    expect(() => mod.validateStagingAssets(stageDir, [join(stageDir, 'bad#label.bin')])).toThrow('不允许的字符');
    expect(() => mod.validateStagingAssets(stageDir, [join(stageDir, 'has space.bin')])).toThrow('不允许的字符');
    expect(() => mod.validateStagingAssets(stageDir, ['/tmp/outside.bin'])).toThrow('暂存目录内');
  });

  it('mergeExistingBlobLocations 校验历史 offset+size 不超过 asset 大小，packMacBlobs 拒绝单文件超上限', async () => {
    const mod = await loadReleaseModule();
    const validAssets = new Map<string, Map<string, number>>([
      ['v0.1.0', new Map([['mac-pack-0.1.0-1.bin', 100]])],
    ]);
    const merged = mod.mergeExistingBlobLocations(
      [
        {
          tag: 'v0.1.0',
          manifest: {
            blobLocations: {
              sha_ok: { tag: 'v0.1.0', asset: 'mac-pack-0.1.0-1.bin', offset: 20, size: 80 }, // 20+80 === 100 OK
              sha_oob: { tag: 'v0.1.0', asset: 'mac-pack-0.1.0-1.bin', offset: 21, size: 80 }, // 21+80 > 100 越界拒绝
              sha_deleted: { tag: 'v0.0.9', asset: 'mac-pack-0.0.9-1.bin', offset: 0, size: 10 },
            },
          },
        },
      ],
      validAssets,
    );
    expect(merged).toEqual({
      sha_ok: { tag: 'v0.1.0', asset: 'mac-pack-0.1.0-1.bin', offset: 20, size: 80 },
    });

    // packMacBlobs 正常分 pack + 复用 + 拒绝单文件超上限
    const dir = makeTempDir();
    const srcDir = join(dir, 'src');
    const outDir = join(dir, 'out');
    mkdirSync(srcDir, { recursive: true });

    const dataReused = Buffer.from('reused-bytes');
    const data1 = Buffer.from('1111111111');
    const data2 = Buffer.from('2222222222');
    const data3 = Buffer.from('3333333333');
    const dataHuge = Buffer.alloc(25, 0x7f);
    const dataEmpty = Buffer.alloc(0);

    const shaReused = sha256Buffer(dataReused);
    const sha1 = sha256Buffer(data1);
    const sha2 = sha256Buffer(data2);
    const sha3 = sha256Buffer(data3);
    const shaHuge = sha256Buffer(dataHuge);
    const shaEmpty = sha256Buffer(dataEmpty);

    const p1 = join(srcDir, 'f1');
    const p2 = join(srcDir, 'f2');
    const p3 = join(srcDir, 'f3');
    const pHuge = join(srcDir, 'huge');
    const pe = join(srcDir, 'empty');
    writeFileSync(p1, data1);
    writeFileSync(p2, data2);
    writeFileSync(p3, data3);
    writeFileSync(pHuge, dataHuge);
    writeFileSync(pe, dataEmpty);

    expect(() =>
      mod.packMacBlobs({
        files: { 'huge.bin': { sha256: shaHuge, size: dataHuge.length, mode: 0o644 } },
        sourceFileBySha: new Map([[shaHuge, pHuge]]),
        version: '0.2.0',
        tag: 'v0.2.0',
        outDir,
        maxPackBytes: 20,
      }),
    ).toThrow('超过 pack 大小上限');

    const res = mod.packMacBlobs({
      files: {
        'a.bin': { sha256: shaReused, size: dataReused.length, mode: 0o644 },
        'b.bin': { sha256: sha1, size: data1.length, mode: 0o644 },
        'c.bin': { sha256: sha2, size: data2.length, mode: 0o644 },
        'd.bin': { sha256: sha3, size: data3.length, mode: 0o644 },
        'e.bin': { sha256: shaEmpty, size: 0, mode: 0o644 },
        link: { type: 'symlink', sha256: 'ignored', size: 0, mode: 0o777 },
      },
      sourceFileBySha: new Map([
        [sha1, p1],
        [sha2, p2],
        [sha3, p3],
        [shaEmpty, pe],
      ]),
      existingBlobLocations: {
        [shaReused]: { tag: 'v0.1.0', asset: 'mac-pack-0.1.0-1.bin', offset: 123, size: dataReused.length },
      },
      version: '0.2.0',
      tag: 'v0.2.0',
      outDir,
      maxPackBytes: 20,
    });

    expect(res.reusedBlobs).toBe(1);
    expect(res.newBlobs).toBe(4);
    expect(res.packFiles.length).toBe(2);
    expect(res.packFiles.map((p) => p.name)).toEqual(['mac-pack-0.2.0-1.bin', 'mac-pack-0.2.0-2.bin']);

    for (const [sha, expected] of [
      [sha1, data1],
      [sha2, data2],
      [sha3, data3],
    ] as const) {
      const loc = res.blobLocations[sha];
      const packContent = readFileSync(join(outDir, loc.asset));
      expect(packContent.subarray(loc.offset, loc.offset + loc.size).equals(expected)).toBe(true);
    }
  });
});
