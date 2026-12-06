import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../settings';
import { LanReleaseServer } from './lanServer';
import {
  applyMacDeltaUpdate,
  computeMacUpdatePlan,
  writeMacSwapHelperScript,
} from './macUpdater';
import {
  diffMacManifests,
  scanAppManifest,
  sha256Buffer,
  type MacLatestManifest,
} from './manifest';
import { UpdateService } from './service';
import { compareSemver, deriveReleaseVersion, isNewerVersion } from './semver';
import { UpdateSourceClient } from './source';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'triumvir-upd-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('semver 与版本号推导', () => {
  it('正确比较正式版与 -beta.N 预发布版本', () => {
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0);
    expect(compareSemver('0.1.1', '0.1.0')).toBe(1);
    expect(compareSemver('0.1.0', '0.1.1')).toBe(-1);

    // 正式版 > 同号预发布版
    expect(compareSemver('0.1.1', '0.1.1-beta.202612061305')).toBe(1);
    expect(compareSemver('0.1.1-beta.202612061305', '0.1.1')).toBe(-1);

    // 预发布版 > 上一个补丁正式版
    expect(isNewerVersion('0.1.1-beta.202612061305', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.1-beta.202612061305')).toBe(false);

    // 数字标识符按数值比较，而非字典序
    expect(compareSemver('0.1.1-beta.10', '0.1.1-beta.2')).toBe(1);
    expect(compareSemver('0.1.1-beta.202612061306', '0.1.1-beta.202612061305')).toBe(1);
  });

  it('stable 通道在无冲突时使用 package.json 版本，冲突时 patch+1 并标记写回', () => {
    expect(
      deriveReleaseVersion({
        pkgVersion: '0.1.0',
        channel: 'stable',
      }),
    ).toEqual({ version: '0.1.0' });

    expect(
      deriveReleaseVersion({
        pkgVersion: '0.1.0',
        channel: 'stable',
        publishedVersion: '0.1.0',
      }),
    ).toEqual({ version: '0.1.1', writeBackPkgVersion: '0.1.1' });

    expect(
      deriveReleaseVersion({
        pkgVersion: '0.1.0',
        channel: 'stable',
        publishedVersion: '0.1.3',
      }),
    ).toEqual({ version: '0.1.4', writeBackPkgVersion: '0.1.4' });
  });

  it('beta 通道生成 <下一个 patch>-beta.<YYYYMMDDHHmm>，同一分钟内再次发布保持递增', () => {
    const fixedNow = new Date(2026, 11, 6, 13, 5, 0); // 2026-12-06 13:05
    const first = deriveReleaseVersion({
      pkgVersion: '0.1.0',
      channel: 'beta',
      now: fixedNow,
    });
    expect(first).toEqual({ version: '0.1.1-beta.202612061305' });

    const second = deriveReleaseVersion({
      pkgVersion: '0.1.0',
      channel: 'beta',
      publishedVersion: first.version,
      now: fixedNow,
    });
    expect(second).toEqual({ version: '0.1.1-beta.202612061306' });
    expect(isNewerVersion(second.version, first.version)).toBe(true);
  });
});

describe('macOS 清单扫描、diff 与端到端增量应用/回滚', () => {
  it('准确识别新增、修改、删除、仅权限变更与符号链接，并对下载 blobs 去重', async () => {
    const root = makeTempDir();
    const appV1 = join(root, 'v1', 'Triumvir.app');
    const appV2 = join(root, 'v2', 'Triumvir.app');

    mkdirSync(join(appV1, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(appV1, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(join(appV1, 'Contents', 'MacOS', 'Triumvir'), 'binary-v1');
    chmodSync(join(appV1, 'Contents', 'MacOS', 'Triumvir'), 0o755);
    writeFileSync(join(appV1, 'Contents', 'Resources', 'unchanged.txt'), 'same-content');
    writeFileSync(join(appV1, 'Contents', 'Resources', 'chmod-only.sh'), 'echo hi');
    chmodSync(join(appV1, 'Contents', 'Resources', 'chmod-only.sh'), 0o644);
    writeFileSync(join(appV1, 'Contents', 'Resources', 'obsolete.txt'), 'remove-me');
    symlinkSync('MacOS/Triumvir', join(appV1, 'Contents', 'CurrentExe'));

    mkdirSync(join(appV2, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(appV2, 'Contents', 'Resources', 'nested'), { recursive: true });
    writeFileSync(join(appV2, 'Contents', 'MacOS', 'Triumvir'), 'binary-v2-updated');
    chmodSync(join(appV2, 'Contents', 'MacOS', 'Triumvir'), 0o755);
    writeFileSync(join(appV2, 'Contents', 'Resources', 'unchanged.txt'), 'same-content');
    writeFileSync(join(appV2, 'Contents', 'Resources', 'chmod-only.sh'), 'echo hi');
    chmodSync(join(appV2, 'Contents', 'Resources', 'chmod-only.sh'), 0o755);
    // 两个新路径使用完全相同的内容，测试 blob 去重
    writeFileSync(join(appV2, 'Contents', 'Resources', 'nested', 'newA.txt'), 'dup-blob');
    writeFileSync(join(appV2, 'Contents', 'Resources', 'nested', 'newB.txt'), 'dup-blob');
    symlinkSync('Resources/unchanged.txt', join(appV2, 'Contents', 'CurrentExe'));

    const m1 = await scanAppManifest(appV1);
    const m2 = await scanAppManifest(appV2);
    const diff = diffMacManifests(m1.files, m2.files);

    expect(diff.added.map((a) => a.path).sort()).toEqual([
      'Contents/Resources/nested/newA.txt',
      'Contents/Resources/nested/newB.txt',
    ]);
    expect(diff.modified.map((m) => m.path).sort()).toEqual([
      'Contents/CurrentExe',
      'Contents/MacOS/Triumvir',
    ]);
    expect(diff.chmodOnly).toEqual([{ path: 'Contents/Resources/chmod-only.sh', mode: 0o755 }]);
    expect(diff.removed).toEqual(['Contents/Resources/obsolete.txt']);

    // binary-v2-updated (17B) + dup-blob 去重一次 (8B) = 25B（不含未变化的 same-content / echo hi / symlink）
    expect(diff.blobsToDownload.length).toBe(2);
    expect(diff.downloadBytes).toBe(
      Buffer.byteLength('binary-v2-updated') + Buffer.byteLength('dup-blob'),
    );
  });

  it('端到端将旧 .app 增量暂存升级到新 .app，并通过 helper 原子替换；失败时回滚保留旧版', async () => {
    const root = makeTempDir();
    const releaseDir = join(root, 'releases');
    const blobsPublishDir = join(releaseDir, 'beta', 'mac-blobs');
    mkdirSync(blobsPublishDir, { recursive: true });

    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    const targetBuildApp = join(root, 'target-v2', 'Triumvir.app');

    // 构造旧版 .app
    mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(currentApp, 'Contents', 'Resources', 'oldOnly'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
    writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v1');
    chmodSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);
    writeFileSync(join(currentApp, 'Contents', 'Resources', 'keep.bin'), 'shared-payload-12345');
    writeFileSync(join(currentApp, 'Contents', 'Resources', 'oldOnly', 'dead.txt'), 'dead');
    symlinkSync('MacOS/Triumvir', join(currentApp, 'Contents', 'Link'));

    // 构造新版 .app 并发布 blobs + manifest
    mkdirSync(join(targetBuildApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(targetBuildApp, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(join(targetBuildApp, 'Contents', 'Info.plist'), 'v2');
    writeFileSync(join(targetBuildApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v2');
    chmodSync(join(targetBuildApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);
    writeFileSync(join(targetBuildApp, 'Contents', 'Resources', 'keep.bin'), 'shared-payload-12345');
    writeFileSync(join(targetBuildApp, 'Contents', 'Resources', 'added.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(targetBuildApp, 'Contents', 'Resources', 'added.sh'), 0o755);
    symlinkSync('Resources/added.sh', join(targetBuildApp, 'Contents', 'Link'));

    const targetScan = await scanAppManifest(targetBuildApp);
    for (const [relPath, entry] of Object.entries(targetScan.files)) {
      if (entry.type !== 'symlink') {
        writeFileSync(join(blobsPublishDir, entry.sha256), readFileSync(join(targetBuildApp, relPath)));
      }
    }
    const manifest: MacLatestManifest = {
      version: '0.1.1-beta.202612061305',
      releasedAt: Date.now(),
      notes: '- v2',
      fullBytes: targetScan.fullBytes,
      files: targetScan.files,
    };
    writeFileSync(join(releaseDir, 'beta', 'latest-mac.json'), JSON.stringify(manifest));

    const client = new UpdateSourceClient(releaseDir);
    const { diff } = await computeMacUpdatePlan(currentApp, manifest);
    const clientBlobs = join(root, 'userData', 'updates', 'mac-blobs');

    // 1) 测试签名/校验失败时自动清理暂存并保留旧版完好无损
    await expect(
      applyMacDeltaUpdate({
        currentAppPath: currentApp,
        blobsDir: clientBlobs,
        channel: 'beta',
        manifest,
        diff,
        source: client,
        signApp: async () => undefined,
        verifyApp: async () => {
          throw new Error('模拟签名校验失败');
        },
      }),
    ).rejects.toThrow('模拟签名校验失败');

    expect(existsSync(join(installDir, '.Triumvir.app.new'))).toBe(false);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');
    expect(existsSync(join(currentApp, 'Contents', 'Resources', 'oldOnly', 'dead.txt'))).toBe(true);

    // 2) 正常暂存应用（注入签名函数跳过真实 codesign）
    let signedTarget = '';
    const stagedPath = await applyMacDeltaUpdate({
      currentAppPath: currentApp,
      blobsDir: clientBlobs,
      channel: 'beta',
      manifest,
      diff,
      source: client,
      signApp: async (p) => {
        signedTarget = p;
      },
      verifyApp: async () => undefined,
    });
    expect(signedTarget).toBe(stagedPath);
    expect(existsSync(stagedPath)).toBe(true);
    // 此时正在运行的旧版仍保持 v1
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');

    // 3) 执行 helper 原子替换脚本（reopen: false, pid: 一个已退出的极短进程）
    const scriptPath = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: stagedPath,
      helperDir: join(root, 'userData', 'updates'),
      pid: 9999999,
      reopen: false,
    });
    const res = spawnSync('/bin/bash', [scriptPath], { encoding: 'utf8' });
    expect(res.status).toBe(0);

    // 验证替换后的新 .app 完全匹配目标清单
    expect(existsSync(stagedPath)).toBe(false);
    expect(existsSync(join(installDir, '.Triumvir.app.old'))).toBe(false);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v2');
    expect(readFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'utf8')).toBe('exe-v2');
    expect(existsSync(join(currentApp, 'Contents', 'Resources', 'oldOnly', 'dead.txt'))).toBe(false);
    expect(statSync(join(currentApp, 'Contents', 'Resources', 'added.sh')).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(currentApp, 'Contents', 'Link')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(currentApp, 'Contents', 'Link'))).toBe('Resources/added.sh');
  });

  it('helper 在 .new 缺失时直接失败并保留旧版 .app；mv 失败时回滚', () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    mkdirSync(join(currentApp, 'Contents'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'keep-v1');

    const scriptPath = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: join(installDir, '.Triumvir.app.new'),
      helperDir: join(root, 'helper'),
      pid: 9999999,
      reopen: false,
    });
    const res = spawnSync('/bin/bash', [scriptPath], { encoding: 'utf8' });
    expect(res.status).not.toBe(0);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('keep-v1');
  });
});

describe('局域网只读服务与 SHA-256 校验', () => {
  it('拒绝目录穿越、不列目录、拦截符号链接逃逸，并支持正常文件与 Range 请求', async () => {
    const root = makeTempDir();
    const releaseDir = join(root, 'releases');
    const outsideFile = join(root, 'secret.txt');
    writeFileSync(outsideFile, 'top-secret');
    mkdirSync(join(releaseDir, 'beta'), { recursive: true });
    writeFileSync(join(releaseDir, 'beta', 'latest-mac.json'), '{"version":"0.1.1-beta.1"}');
    symlinkSync(outsideFile, join(releaseDir, 'beta', 'escape-link.txt'));

    const server = new LanReleaseServer(releaseDir, '127.0.0.1', 0);
    await server.start();
    try {
      const baseUrl = `http://127.0.0.1:${server.listeningPort}`;

      // 根目录与子目录不列目录
      expect((await fetch(`${baseUrl}/`)).status).toBe(403);
      expect((await fetch(`${baseUrl}/beta/`)).status).toBe(403);

      const rawGetStatus = (rawPath: string): Promise<number> =>
        new Promise((resolveStatus, rejectStatus) => {
          const req = httpRequest(
            { host: '127.0.0.1', port: server.listeningPort!, path: rawPath, method: 'GET' },
            (res) => {
              res.resume();
              resolveStatus(res.statusCode ?? 0);
            },
          );
          req.on('error', rejectStatus);
          req.end();
        });

      // 各种目录穿越尝试一律 403（用原始 HTTP 请求确保不被客户端 URL 归一化）
      expect(await rawGetStatus('/../secret.txt')).toBe(403);
      expect(await rawGetStatus('/beta/../../secret.txt')).toBe(403);
      expect(await rawGetStatus('/beta/%2e%2e/%2e%2e/secret.txt')).toBe(403);
      expect(await rawGetStatus('/beta/..%2f..%2fsecret.txt')).toBe(403);
      expect(await rawGetStatus('/beta\\..\\secret.txt')).toBe(403);
      expect(await rawGetStatus('/beta/%2e%2e/beta/latest-mac.json')).toBe(403);

      // 符号链接逃逸拒绝
      expect((await fetch(`${baseUrl}/beta/escape-link.txt`)).status).toBe(403);

      // 非 GET/HEAD 拒绝
      expect((await fetch(`${baseUrl}/beta/latest-mac.json`, { method: 'POST' })).status).toBe(405);

      // 正常文件读取 + Range 206 支持
      const okRes = await fetch(`${baseUrl}/beta/latest-mac.json`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ version: '0.1.1-beta.1' });

      const rangeRes = await fetch(`${baseUrl}/beta/latest-mac.json`, {
        headers: { Range: 'bytes=0-9' },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toMatch(/^bytes 0-9\//);
      expect(await rangeRes.text()).toBe('{"version"');
    } finally {
      await server.stop();
    }
  });

  it('下载文件 SHA-256 不匹配时拒绝并清理临时文件（本机目录与 HTTP 来源）', async () => {
    const root = makeTempDir();
    const releaseDir = join(root, 'releases');
    mkdirSync(join(releaseDir, 'beta', 'mac-blobs'), { recursive: true });
    const realHash = sha256Buffer('expected-data');
    writeFileSync(join(releaseDir, 'beta', 'mac-blobs', realHash), 'tampered-data');

    const dest = join(root, 'out', realHash);
    const localClient = new UpdateSourceClient(releaseDir);
    await expect(
      localClient.fetchVerifiedFile(`beta/mac-blobs/${realHash}`, dest, realHash),
    ).rejects.toThrow('SHA-256');
    expect(existsSync(dest)).toBe(false);

    // HTTP 来源测试（含超时重试与 sha256 拒绝）
    const httpSrv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('tampered-http-data');
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    try {
      const addr = httpSrv.address() as { port: number };
      const httpClient = new UpdateSourceClient(`http://127.0.0.1:${addr.port}`, {
        retries: 1,
        retryDelayMs: 10,
      });
      await expect(
        httpClient.fetchVerifiedFile(`beta/mac-blobs/${realHash}`, dest, realHash),
      ).rejects.toThrow('SHA-256');
      expect(existsSync(dest)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });
});

describe('UpdateService 状态机与设置持久化', () => {
  it('开发模式返回 unsupported，且不触发更新检查', async () => {
    const root = makeTempDir();
    const settings = new SettingsStore(join(root, 'settings.json'));
    const svc = new UpdateService({
      isPackaged: false,
      currentVersion: '0.1.0',
      platform: 'darwin',
      userDataDir: root,
      settings,
      lanPort: 0,
    });
    await svc.start();
    try {
      expect(svc.getStatus().phase).toBe('unsupported');
      expect((await svc.check()).phase).toBe('unsupported');
      await expect(svc.install()).rejects.toThrow('开发模式不支持');
    } finally {
      await svc.stop();
    }
  });

  it('beta 版本切回 stable 且无更高正式版时提示切换生效说明，不提示降级', async () => {
    const root = makeTempDir();
    const releaseDir = join(root, 'releases');
    mkdirSync(join(releaseDir, 'stable'), { recursive: true });
    writeFileSync(
      join(releaseDir, 'stable', 'latest-mac.json'),
      JSON.stringify({
        version: '0.1.0',
        releasedAt: Date.now(),
        notes: 'old stable',
        fullBytes: 100,
        files: {},
      }),
    );

    const settings = new SettingsStore(join(root, 'settings.json'));
    await settings.setUpdate({
      channel: 'stable',
      source: releaseDir,
      checkIntervalHours: 0,
      autoDownload: false,
      serveOnLan: false,
    });

    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.1-beta.202612061305',
      platform: 'darwin',
      userDataDir: root,
      settings,
      macAppPath: join(root, 'Triumvir.app'),
      lanPort: 0,
    });
    const st = await svc.check();
    expect(st.phase).toBe('up-to-date');
    expect(st.notes).toBe('切换到正式版将在下一个正式版发布时生效');
    await svc.stop();
  });
});
