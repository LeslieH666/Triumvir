import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsStore } from '../settings';
import { LanReleaseServer } from './lanServer';
import {
  acquireMacUpdateLock,
  applyMacDeltaUpdate,
  cleanupStaleMacStagingDirs,
  cloneMacAppToStaging,
  computeMacUpdatePlan,
  MAC_INVALID_MANIFEST_ERROR,
  MAC_SIGNATURE_ERROR,
  MAC_STAGED_UNAVAILABLE_ERROR,
  macUpdateLockPathForApp,
  parseCodesignSignatureInfo,
  parseCodesignTeamIdentifier,
  readBundleIdentifierFromInfoPlist,
  resolveBlobPathInsideDir,
  validateMacManifestStructure,
  validateSymlinkTargetInsideApp,
  writeMacSwapHelperScript,
  type MacAppSignatureInfo,
} from './macUpdater';
import {
  diffMacManifests,
  scanAppManifest,
  sha256Buffer,
  type MacLatestManifest,
  type MacManifestDiff,
} from './manifest';
import { UpdateService } from './service';
import { compareSemver, deriveReleaseVersion, isNewerVersion } from './semver';
import { UpdateSourceClient } from './source';
import type { WinUpdaterLike } from './winUpdater';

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

    // 1) 测试签名/校验失败时自动清理暂存并保留旧版完好无损（返回用户友好提示）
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
        getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
      }),
    ).rejects.toThrow(MAC_SIGNATURE_ERROR);

    expect(existsSync(join(installDir, '.Triumvir.app.new'))).toBe(false);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');
    expect(existsSync(join(currentApp, 'Contents', 'Resources', 'oldOnly', 'dead.txt'))).toBe(true);

    // 2) 正常暂存应用（verify 通过时不调用重签）
    let signCalls = 0;
    const stagedPath = await applyMacDeltaUpdate({
      currentAppPath: currentApp,
      blobsDir: clientBlobs,
      channel: 'beta',
      manifest,
      diff,
      source: client,
      signApp: async () => {
        signCalls += 1;
      },
      verifyApp: async () => undefined,
      getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
    });
    expect(signCalls).toBe(0);
    expect(existsSync(stagedPath)).toBe(true);
    // 此时正在运行的旧版仍保持 v1
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');

    // 3) 执行 helper 原子替换脚本（reopen: false, pid: 一个已退出的极短进程，使用 mock codesign 避免调用系统 codesign）
    const mockCodesign = join(root, 'mock-codesign.sh');
    writeFileSync(mockCodesign, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
    chmodSync(mockCodesign, 0o755);
    const scriptPath = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: stagedPath,
      helperDir: join(root, 'userData', 'updates'),
      taskId: 'e2e-task-1',
      codesignBin: mockCodesign,
      pid: 9999999,
      reopen: false,
    });
    expect(basename(scriptPath)).toBe('apply-mac-update-e2e-task-1.sh');
    const res = spawnSync('/bin/bash', [scriptPath], { encoding: 'utf8' });
    expect(res.status).toBe(0);

    // 验证替换后的新 .app 完全匹配目标清单
    expect(existsSync(stagedPath)).toBe(false);
    expect(existsSync(join(installDir, '.Triumvir.app.old-e2e-task-1'))).toBe(false);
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

    // stagedAppPath 为符号链接时 helper 也必须拒绝替换并保留旧版
    const outsideFakeApp = join(root, 'outside-fake.app');
    mkdirSync(join(outsideFakeApp, 'Contents'), { recursive: true });
    writeFileSync(join(outsideFakeApp, 'Contents', 'Info.plist'), 'fake-v2');
    const symlinkStaged = join(installDir, '.Triumvir.app.new-symlink');
    symlinkSync(outsideFakeApp, symlinkStaged);
    const symScript = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: symlinkStaged,
      helperDir: join(root, 'helper-sym'),
      pid: 9999999,
      reopen: false,
    });
    const symRes = spawnSync('/bin/bash', [symScript], { encoding: 'utf8' });
    expect(symRes.status).not.toBe(0);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('keep-v1');
  });

  it('parseCodesignSignatureInfo 正确区分 team / adhoc / unknown 三态', () => {
    expect(
      parseCodesignSignatureInfo(
        'Executable=/Applications/Triumvir.app/Contents/MacOS/Triumvir\nIdentifier=app.triumvir.desktop\nTeamIdentifier=BD89BV2WDJ\nSealed Resources version=2',
      ),
    ).toEqual({
      kind: 'team',
      teamId: 'BD89BV2WDJ',
      identifier: 'app.triumvir.desktop',
    });

    expect(
      parseCodesignSignatureInfo(
        'Identifier=app.triumvir.desktop\nSignature=adhoc\nTeamIdentifier=not set\n',
      ),
    ).toEqual({
      kind: 'adhoc',
      identifier: 'app.triumvir.desktop',
    });

    expect(parseCodesignSignatureInfo('Identifier=app.triumvir.desktop\nTeamIdentifier=not set\n')).toEqual({
      kind: 'adhoc',
      identifier: 'app.triumvir.desktop',
    });

    expect(parseCodesignSignatureInfo('Signature=adhoc\n')).toEqual({
      kind: 'adhoc',
      identifier: null,
    });

    expect(parseCodesignSignatureInfo('code object is not signed at all')).toEqual({ kind: 'unknown' });
    expect(parseCodesignSignatureInfo('')).toEqual({ kind: 'unknown' });

    expect(parseCodesignTeamIdentifier('TeamIdentifier=BD89BV2WDJ\n')).toBe('BD89BV2WDJ');
    expect(parseCodesignTeamIdentifier('Signature=adhoc\nTeamIdentifier=not set\n')).toBeNull();
  });

  it('签名保护策略：team→team 同 ID 通过、Team ID/identifier 不一致中止、unknown 中止、ad-hoc 走兜底', async () => {
    const setupFixture = async () => {
      const root = makeTempDir();
      const releaseDir = join(root, 'releases');
      const blobsPublishDir = join(releaseDir, 'beta', 'mac-blobs');
      mkdirSync(blobsPublishDir, { recursive: true });

      const installDir = join(root, 'apps');
      const currentApp = join(installDir, 'Triumvir.app');
      const targetBuildApp = join(root, 'target-v2', 'Triumvir.app');

      mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
      writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
      writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v1');
      chmodSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);

      mkdirSync(join(targetBuildApp, 'Contents', 'MacOS'), { recursive: true });
      writeFileSync(join(targetBuildApp, 'Contents', 'Info.plist'), 'v2');
      writeFileSync(join(targetBuildApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v2');
      chmodSync(join(targetBuildApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);

      const targetScan = await scanAppManifest(targetBuildApp);
      for (const [relPath, entry] of Object.entries(targetScan.files)) {
        if (entry.type !== 'symlink') {
          writeFileSync(join(blobsPublishDir, entry.sha256), readFileSync(join(targetBuildApp, relPath)));
        }
      }
      const manifest: MacLatestManifest = {
        version: '0.1.2-beta.202612061800',
        releasedAt: Date.now(),
        notes: '- v2',
        fullBytes: targetScan.fullBytes,
        files: targetScan.files,
      };
      const client = new UpdateSourceClient(releaseDir);
      const { diff } = await computeMacUpdatePlan(currentApp, manifest);
      const blobsDir = join(root, 'userData', 'updates', 'mac-blobs');
      return { installDir, currentApp, manifest, diff, client, blobsDir };
    };

    const teamSig: MacAppSignatureInfo = {
      kind: 'team',
      teamId: 'BD89BV2WDJ',
      identifier: 'app.triumvir.desktop',
    };

    // 1) 正常 team → team 同 Team ID 且同 identifier：verify 通过，不调用重签
    {
      const f = await setupFixture();
      let signCalled = 0;
      let verifyCalled = 0;
      const stagedPath = await applyMacDeltaUpdate({
        currentAppPath: f.currentApp,
        blobsDir: f.blobsDir,
        channel: 'beta',
        manifest: f.manifest,
        diff: f.diff,
        source: f.client,
        verifyApp: async () => {
          verifyCalled += 1;
        },
        signApp: async () => {
          signCalled += 1;
        },
        getAppSignatureInfo: async () => teamSig,
      });
      expect(verifyCalled).toBe(1);
      expect(signCalled).toBe(0);
      expect(existsSync(stagedPath)).toBe(true);
    }

    // 2) verify 通过但 Team ID 不同：中止、报错用友好文案、清理暂存并保留旧版
    {
      const f = await setupFixture();
      let signCalled = 0;
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: f.currentApp,
          blobsDir: f.blobsDir,
          channel: 'beta',
          manifest: f.manifest,
          diff: f.diff,
          source: f.client,
          verifyApp: async () => undefined,
          signApp: async () => {
            signCalled += 1;
          },
          getAppSignatureInfo: async (p) =>
            p === f.currentApp
              ? teamSig
              : { kind: 'team', teamId: 'OTHER99999', identifier: 'app.triumvir.desktop' },
        }),
      ).rejects.toThrow(MAC_SIGNATURE_ERROR);
      expect(signCalled).toBe(0);
      expect(existsSync(join(f.installDir, '.Triumvir.app.new'))).toBe(false);
      expect(readFileSync(join(f.currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');
    }

    // 3) verify 通过但 bundle identifier 不同：中止并保留旧版
    {
      const f = await setupFixture();
      let signCalled = 0;
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: f.currentApp,
          blobsDir: f.blobsDir,
          channel: 'beta',
          manifest: f.manifest,
          diff: f.diff,
          source: f.client,
          verifyApp: async () => undefined,
          signApp: async () => {
            signCalled += 1;
          },
          getAppSignatureInfo: async (p) =>
            p === f.currentApp
              ? teamSig
              : { kind: 'team', teamId: 'BD89BV2WDJ', identifier: 'com.other.bundle' },
        }),
      ).rejects.toThrow(MAC_SIGNATURE_ERROR);
      expect(signCalled).toBe(0);
      expect(existsSync(join(f.installDir, '.Triumvir.app.new'))).toBe(false);
      expect(readFileSync(join(f.currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');
    }

    // 4) 当前状态为 unknown：即使 verify 会通过也一律中止并保留旧版
    {
      const f = await setupFixture();
      let signCalled = 0;
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: f.currentApp,
          blobsDir: f.blobsDir,
          channel: 'beta',
          manifest: f.manifest,
          diff: f.diff,
          source: f.client,
          verifyApp: async () => undefined,
          signApp: async () => {
            signCalled += 1;
          },
          getAppSignatureInfo: async () => ({ kind: 'unknown' }),
        }),
      ).rejects.toThrow(MAC_SIGNATURE_ERROR);
      expect(signCalled).toBe(0);
      expect(existsSync(join(f.installDir, '.Triumvir.app.new'))).toBe(false);
      expect(readFileSync(join(f.currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');
    }

    // 5) team 构建 verify 失败：绝不重签、清理暂存并保留旧版
    {
      const f = await setupFixture();
      let signCalled = 0;
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: f.currentApp,
          blobsDir: f.blobsDir,
          channel: 'beta',
          manifest: f.manifest,
          diff: f.diff,
          source: f.client,
          verifyApp: async () => {
            throw new Error('a sealed resource is missing or invalid');
          },
          signApp: async () => {
            signCalled += 1;
          },
          getAppSignatureInfo: async () => teamSig,
        }),
      ).rejects.toThrow(MAC_SIGNATURE_ERROR);
      expect(signCalled).toBe(0);
      expect(existsSync(join(f.installDir, '.Triumvir.app.new'))).toBe(false);
      expect(readFileSync(join(f.currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('v1');
    }

    // 6) ad-hoc 构建首次 verify 失败（且暂存非 team）：允许 ad-hoc 重签兜底并再次 verify 通过
    {
      const f = await setupFixture();
      let signCalled = 0;
      let verifyCalled = 0;
      let signedTarget = '';
      const stagedPath = await applyMacDeltaUpdate({
        currentAppPath: f.currentApp,
        blobsDir: f.blobsDir,
        channel: 'beta',
        manifest: f.manifest,
        diff: f.diff,
        source: f.client,
        verifyApp: async () => {
          verifyCalled += 1;
          if (verifyCalled === 1) {
            throw new Error('ad-hoc signature invalidated after delta apply');
          }
        },
        signApp: async (p) => {
          signCalled += 1;
          signedTarget = p;
        },
        getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
      });
      expect(signCalled).toBe(1);
      expect(signedTarget).toBe(stagedPath);
      expect(verifyCalled).toBe(2);
      expect(existsSync(stagedPath)).toBe(true);
    }

    // 7) ad-hoc 当前应用升级到受损的 team 暂存包：拒绝降级覆盖为 ad-hoc
    {
      const f = await setupFixture();
      let signCalled = 0;
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: f.currentApp,
          blobsDir: f.blobsDir,
          channel: 'beta',
          manifest: f.manifest,
          diff: f.diff,
          source: f.client,
          verifyApp: async () => {
            throw new Error('invalid signature');
          },
          signApp: async () => {
            signCalled += 1;
          },
          getAppSignatureInfo: async (p) =>
            p === f.currentApp ? { kind: 'adhoc', identifier: 'app.triumvir.desktop' } : teamSig,
        }),
      ).rejects.toThrow(MAC_SIGNATURE_ERROR);
      expect(signCalled).toBe(0);
      expect(existsSync(join(f.installDir, '.Triumvir.app.new'))).toBe(false);
    }
  });

  it('scripts/mac-sign.mjs 身份检测（仅接受 Developer ID Application、security 失败抛错、adHocSignApp 保护）', async () => {
    const macSignPath = resolve(import.meta.dirname, '../../../scripts/mac-sign.mjs');
    const mod = (await import(pathToFileURL(macSignPath).href)) as {
      DEFAULT_SIGN_IDENTITY: string;
      parseCodesigningIdentities(output: string): Array<{ hash: string; name: string }>;
      toElectronBuilderIdentity(identity: string | null): string | null;
      matchSignIdentity(
        identities: Array<{ hash: string; name: string }>,
        requested: string,
      ): { name: string; hash: string; electronBuilderIdentity: string | null } | null;
      findMacSignIdentity(opts?: {
        identity?: string;
        platform?: string;
        execFn?: (cmd: string, args: string[], opts?: unknown) => string;
      }): { name: string; hash: string; electronBuilderIdentity: string | null } | null;
      adHocSignApp(
        appPath: string,
        opts?: { execFn?: (cmd: string, args: string[], opts?: unknown) => string | { stdout?: string; stderr?: string } },
      ): void;
      parseNotaryJson(raw: string): Record<string, unknown> | null;
    };

    const sample = [
      '  1) BA58B62D01ADD8E60725134EB0043E0090F801E4 "Apple Development: Dev Cert (Z7V3RJ492D)"',
      '  2) A630769B17496521B460C4368497A4475E1F4305 "Apple Development: Leslie Huang (TKMGR9PWY3)"',
      '  3) 0165318B95E9A0329BBB4830887864C2E7A4A191 "Developer ID Application: Leslie Huang (BD89BV2WDJ)"',
      '  4) 1111111111111111111111111111111111111111 "Developer ID Installer: Leslie Huang (BD89BV2WDJ)"',
      '     4 valid identities found',
    ].join('\n');

    const identities = mod.parseCodesigningIdentities(sample);
    expect(identities).toHaveLength(4);

    const matched = mod.matchSignIdentity(identities, mod.DEFAULT_SIGN_IDENTITY);
    expect(matched).toEqual({
      name: 'Developer ID Application: Leslie Huang (BD89BV2WDJ)',
      hash: '0165318B95E9A0329BBB4830887864C2E7A4A191',
      electronBuilderIdentity: 'Leslie Huang (BD89BV2WDJ)',
    });

    // 按 SHA-1 指定 Developer ID Application 允许；指定 Apple Development 或 Developer ID Installer 的 SHA-1 必须拒绝
    expect(mod.matchSignIdentity(identities, '0165318B95E9A0329BBB4830887864C2E7A4A191')?.hash).toBe(
      '0165318B95E9A0329BBB4830887864C2E7A4A191',
    );
    expect(mod.matchSignIdentity(identities, 'A630769B17496521B460C4368497A4475E1F4305')).toBeNull();
    expect(mod.matchSignIdentity(identities, '1111111111111111111111111111111111111111')).toBeNull();
    expect(mod.matchSignIdentity(identities, 'Apple Development: Leslie Huang (TKMGR9PWY3)')).toBeNull();

    // 无 Developer ID Application 证书时返回 null
    expect(mod.matchSignIdentity(identities.slice(0, 2), mod.DEFAULT_SIGN_IDENTITY)).toBeNull();
    expect(mod.matchSignIdentity(identities, 'null')).toBeNull();
    expect(mod.matchSignIdentity(identities, '-')).toBeNull();

    // findMacSignIdentity：security 查询失败必须抛错，绝不能悄悄退回 ad-hoc
    expect(() =>
      mod.findMacSignIdentity({
        platform: 'darwin',
        execFn: () => {
          const err = new Error('security failed') as Error & { stderr: string };
          err.stderr = 'security: SecKeychainSearchCopyNext: keychain is locked';
          throw err;
        },
      }),
    ).toThrow(/查询钥匙串签名证书失败/);

    // findMacSignIdentity：查询成功但无匹配证书时才返回 null
    expect(
      mod.findMacSignIdentity({
        platform: 'darwin',
        execFn: () => '     0 valid identities found\n',
      }),
    ).toBeNull();

    // adHocSignApp：检测到 TeamIdentifier 必须拒绝执行
    const adHocCalls: string[] = [];
    expect(() =>
      mod.adHocSignApp('/tmp/Fake.app', {
        execFn: (cmd, args) => {
          adHocCalls.push(`${cmd} ${args.join(' ')}`);
          if (cmd === 'codesign' && args[0] === '-dv') {
            return { stderr: 'TeamIdentifier=BD89BV2WDJ\n' };
          }
          return '';
        },
      }),
    ).toThrow(/TeamIdentifier=BD89BV2WDJ/);
    expect(adHocCalls).toHaveLength(1);

    expect(mod.toElectronBuilderIdentity('Developer ID Application: Leslie Huang (BD89BV2WDJ)')).toBe(
      'Leslie Huang (BD89BV2WDJ)',
    );
    expect(mod.parseNotaryJson('{"id":"abc-123","status":"Accepted"}')).toEqual({
      id: 'abc-123',
      status: 'Accepted',
    });
  });

  it('scripts/mac-sign.mjs Mach-O 魔数与最小头部长度校验（排除 Java class、截断头与非 Mach-O）', async () => {
    const macSignPath = resolve(import.meta.dirname, '../../../scripts/mac-sign.mjs');
    const mod = (await import(pathToFileURL(macSignPath).href)) as {
      isMachOBuffer(buf: Buffer, totalSize?: number): boolean;
      isMachOFile(filePath: string): boolean;
    };

    const makeThin = (magic: number, byteLen = 28) => {
      const b = Buffer.alloc(byteLen);
      b.writeUInt32BE(magic >>> 0, 0);
      return b;
    };
    const makeFatBe = (magic: number, nfatArch: number, byteLen: number) => {
      const b = Buffer.alloc(byteLen);
      b.writeUInt32BE(magic >>> 0, 0);
      if (byteLen >= 8) b.writeUInt32BE(nfatArch >>> 0, 4);
      return b;
    };

    // 4 种 thin Mach-O 魔数（>= 28 字节通过，< 28 字节拒绝）
    for (const magic of [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]) {
      expect(mod.isMachOBuffer(makeThin(magic, 28))).toBe(true);
      expect(mod.isMachOBuffer(makeThin(magic, 27))).toBe(false);
    }

    // Fat/Universal Mach-O：校验 8 + 20*n 字节表能装下
    expect(mod.isMachOBuffer(makeFatBe(0xcafebabe, 2, 8 + 20 * 2))).toBe(true);
    expect(mod.isMachOBuffer(makeFatBe(0xcafebabe, 2, 8 + 20 * 2 - 1))).toBe(false);
    const fatLeOk = Buffer.alloc(8 + 20 * 2);
    fatLeOk.writeUInt32BE(0xbebafeca, 0);
    fatLeOk.writeUInt32LE(2, 4);
    expect(mod.isMachOBuffer(fatLeOk)).toBe(true);
    expect(mod.isMachOBuffer(fatLeOk.subarray(0, 8 + 20 * 2 - 1))).toBe(false);

    // Java class 文件（0xcafebabe + major=52 => nfatArch=52 > 20）必须排除
    expect(mod.isMachOBuffer(makeFatBe(0xcafebabe, 52, 2000))).toBe(false);
    expect(mod.isMachOBuffer(makeFatBe(0xcafebabe, 0, 200))).toBe(false);
    expect(mod.isMachOBuffer(makeFatBe(0xcafebabe, 21, 2000))).toBe(false);
    expect(mod.isMachOBuffer(makeFatBe(0xcafebabe, 1, 4))).toBe(false);

    // 非 Mach-O（PNG / 文本 / 过短）
    expect(mod.isMachOBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(false);
    expect(mod.isMachOBuffer(Buffer.from('#!/bin/sh\necho hello world 1234567890\n'))).toBe(false);
    expect(mod.isMachOBuffer(Buffer.from([0xcf, 0xfa]))).toBe(false);

    // 文件级检测（含最小长度与符号链接跳过）
    const root = makeTempDir();
    const binFile = join(root, 'tool');
    const shortBinFile = join(root, 'short-tool');
    const truncatedFatFile = join(root, 'truncated-fat');
    const txtFile = join(root, 'readme.txt');
    const linkFile = join(root, 'tool-link');
    writeFileSync(binFile, makeThin(0xcffaedfe, 32));
    writeFileSync(shortBinFile, makeThin(0xcffaedfe, 16));
    writeFileSync(truncatedFatFile, makeFatBe(0xcafebabe, 2, 40)); // 需要至少 48 字节
    writeFileSync(txtFile, 'hello world 12345678901234567890');
    symlinkSync(binFile, linkFile);

    expect(mod.isMachOFile(binFile)).toBe(true);
    expect(mod.isMachOFile(shortBinFile)).toBe(false);
    expect(mod.isMachOFile(truncatedFatFile)).toBe(false);
    expect(mod.isMachOFile(txtFile)).toBe(false);
    expect(mod.isMachOFile(linkFile)).toBe(false);
  });

  it('scripts/mac-sign.mjs 目标遍历与深度排序（由深到浅、嵌套 bundle 晚于其内部二进制、跳过符号链接与清理 cstemp）', async () => {
    const macSignPath = resolve(import.meta.dirname, '../../../scripts/mac-sign.mjs');
    const mod = (await import(pathToFileURL(macSignPath).href)) as {
      sortSignTargets(paths: string[]): string[];
      collectSignTargets(appPath: string): {
        targets: string[];
        machoCount: number;
        nestedBundleCount: number;
      };
    };

    const root = makeTempDir();
    const appDir = join(root, 'Triumvir.app');
    const fwLib = join(appDir, 'Contents', 'Frameworks', 'Electron.framework', 'Versions', 'A', 'Libraries', 'libx.dylib');
    const fwBin = join(appDir, 'Contents', 'Frameworks', 'Electron.framework', 'Versions', 'A', 'Electron');
    const fwDir = join(appDir, 'Contents', 'Frameworks', 'Electron.framework');
    const helperDir = join(appDir, 'Contents', 'Frameworks', 'Triumvir Helper.app');
    const helperBin = join(helperDir, 'Contents', 'MacOS', 'Triumvir Helper');
    const mainBin = join(appDir, 'Contents', 'MacOS', 'Triumvir');
    const pngFile = join(appDir, 'Contents', 'Resources', 'icon.png');
    const javaClass = join(appDir, 'Contents', 'Resources', 'Fake.class');
    const staleCstemp = join(appDir, 'Contents', 'Resources', 'old.dylib.cstemp');

    for (const p of [fwLib, fwBin, helperBin, mainBin, pngFile, javaClass, staleCstemp]) {
      mkdirSync(join(p, '..'), { recursive: true });
    }
    const macho64 = Buffer.alloc(32);
    macho64.writeUInt32BE(0xcffaedfe, 0);
    writeFileSync(fwLib, macho64);
    writeFileSync(fwBin, macho64);
    writeFileSync(helperBin, macho64);
    writeFileSync(mainBin, macho64);
    writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const javaClassBuf = Buffer.alloc(64);
    javaClassBuf.writeUInt32BE(0xcafebabe, 0);
    javaClassBuf.writeUInt32BE(52, 4);
    writeFileSync(javaClass, javaClassBuf);
    writeFileSync(staleCstemp, macho64);
    // 符号链接目录（如 Frameworks/.../Versions/Current）与符号链接文件都必须跳过
    symlinkSync('A', join(fwDir, 'Versions', 'Current'));
    symlinkSync(mainBin, join(appDir, 'Contents', 'MacOS', 'TriumvirLink'));

    const res = mod.collectSignTargets(appDir);
    expect(res.machoCount).toBe(4);
    expect(res.nestedBundleCount).toBe(2);
    expect(existsSync(staleCstemp)).toBe(false);
    expect(res.targets).not.toContain(appDir);
    expect(res.targets).not.toContain(pngFile);
    expect(res.targets).not.toContain(javaClass);

    // 内部二进制必须在所属 .framework / .app 之前签名
    expect(res.targets.indexOf(fwLib)).toBeLessThan(res.targets.indexOf(fwBin));
    expect(res.targets.indexOf(fwBin)).toBeLessThan(res.targets.indexOf(fwDir));
    expect(res.targets.indexOf(helperBin)).toBeLessThan(res.targets.indexOf(helperDir));

    // 纯排序函数：同深度时非 bundle 优先于 bundle
    const sameDepth = mod.sortSignTargets(['/a/b/Foo.framework', '/a/b/libfoo.dylib', '/a/b/c/inner.dylib']);
    expect(sameDepth).toEqual(['/a/b/c/inner.dylib', '/a/b/libfoo.dylib', '/a/b/Foo.framework']);
  });

  it('scripts/mac-sign.mjs codesign 重试判定、指数退避与 notarizeFile 异常分支', async () => {
    const macSignPath = resolve(import.meta.dirname, '../../../scripts/mac-sign.mjs');
    const mod = (await import(pathToFileURL(macSignPath).href)) as {
      isRetryableCodesignError(text: string): boolean;
      codesignWithRetry(
        args: string[],
        targetPath: string,
        opts?: {
          maxRetries?: number;
          baseDelayMs?: number;
          execFn?: (cmd: string, args: string[]) => void;
          sleepFn?: (ms: number) => Promise<void>;
          onRetry?: (info: { attempt: number; delayMs: number }) => void;
        },
      ): Promise<{ attempts: number }>;
      notarizeFile(
        filePath: string,
        opts?: {
          profile?: string;
          execFn?: (cmd: string, args: string[], execOpts?: unknown) => string;
        },
      ): Record<string, unknown>;
    };

    // 重试判定（不再过宽匹配 generic "secure timestamp"）
    expect(mod.isRetryableCodesignError('libffi.8.dylib: The timestamp service is not available.')).toBe(true);
    expect(mod.isRetryableCodesignError('unable to obtain a secure timestamp')).toBe(true);
    expect(mod.isRetryableCodesignError('Connection reset by peer')).toBe(true);
    expect(mod.isRetryableCodesignError('Operation timed out')).toBe(true);
    expect(mod.isRetryableCodesignError('The Internet connection appears to be offline.')).toBe(true);

    expect(mod.isRetryableCodesignError('invalid secure timestamp policy')).toBe(false);
    expect(mod.isRetryableCodesignError('Developer ID: no identity found')).toBe(false);
    expect(mod.isRetryableCodesignError('errSecInternalComponent')).toBe(false);
    expect(mod.isRetryableCodesignError('a sealed resource is missing or invalid')).toBe(false);
    expect(mod.isRetryableCodesignError('')).toBe(false);

    // 时间戳错误重试并在第 4 次成功，退避为 2000 / 4000 / 8000
    const root = makeTempDir();
    const fakeBin = join(root, 'libfoo.dylib');
    writeFileSync(fakeBin, 'bin');
    const delays: number[] = [];
    let calls = 0;
    const okRes = await mod.codesignWithRetry(['--sign', 'id', fakeBin], fakeBin, {
      maxRetries: 6,
      baseDelayMs: 2000,
      execFn: () => {
        calls += 1;
        if (calls <= 3) {
          writeFileSync(`${fakeBin}.cstemp`, 'partial');
          const e = new Error('Command failed') as Error & { stderr: string };
          e.stderr = `${fakeBin}: The timestamp service is not available.`;
          throw e;
        }
      },
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      onRetry: () => undefined,
    });
    expect(okRes.attempts).toBe(4);
    expect(delays).toEqual([2000, 4000, 8000]);
    expect(existsSync(`${fakeBin}.cstemp`)).toBe(false);

    // 非网络类错误必须立即失败，不重试
    let nonRetryCalls = 0;
    const nonRetryDelays: number[] = [];
    await expect(
      mod.codesignWithRetry(['--sign', 'id', fakeBin], fakeBin, {
        maxRetries: 6,
        baseDelayMs: 2000,
        execFn: () => {
          nonRetryCalls += 1;
          const e = new Error('Command failed') as Error & { stderr: string };
          e.stderr = 'Developer ID: no identity found';
          throw e;
        },
        sleepFn: async (ms) => {
          nonRetryDelays.push(ms);
        },
        onRetry: () => undefined,
      }),
    ).rejects.toThrow(/no identity found/);
    expect(nonRetryCalls).toBe(1);
    expect(nonRetryDelays).toEqual([]);

    // 超过最大重试次数后失败（1 次初始 + 6 次重试 = 7 次）
    let exhaustCalls = 0;
    const exhaustDelays: number[] = [];
    await expect(
      mod.codesignWithRetry(['--sign', 'id', fakeBin], fakeBin, {
        maxRetries: 6,
        baseDelayMs: 2000,
        execFn: () => {
          exhaustCalls += 1;
          const e = new Error('Command failed') as Error & { stderr: string };
          e.stderr = 'The timestamp service is not available.';
          throw e;
        },
        sleepFn: async (ms) => {
          exhaustDelays.push(ms);
        },
        onRetry: () => undefined,
      }),
    ).rejects.toThrow(/已尝试 7 次/);
    expect(exhaustCalls).toBe(7);
    expect(exhaustDelays).toEqual([2000, 4000, 8000, 16000, 32000, 64000]);

    // notarizeFile：Accepted 正常返回
    expect(
      mod.notarizeFile(join(root, 'Triumvir.zip'), {
        profile: 'triumvir-notary',
        execFn: () => '{"id":"sub-ok","status":"Accepted"}',
      }),
    ).toEqual({ id: 'sub-ok', status: 'Accepted' });

    // notarizeFile：状态为 Invalid 时自动拉取 notarytool log 并抛错
    const notaryCalls: string[][] = [];
    expect(() =>
      mod.notarizeFile(join(root, 'Triumvir.zip'), {
        profile: 'triumvir-notary',
        execFn: (_cmd, args) => {
          notaryCalls.push(args);
          if (args[1] === 'submit') return '{"id":"sub-bad","status":"Invalid"}';
          if (args[1] === 'log') return '{"issues":[{"message":"binary not signed"}]}';
          return '';
        },
      }),
    ).toThrow(/状态为 Invalid[\s\S]*binary not signed/);
    expect(notaryCalls.map((a) => a[1])).toEqual(['submit', 'log']);

    // notarizeFile：返回非合法 JSON 时抛错
    expect(() =>
      mod.notarizeFile(join(root, 'Triumvir.zip'), {
        profile: 'triumvir-notary',
        execFn: () => 'not-json-at-all',
      }),
    ).toThrow(/不是合法 JSON/);

    // notarizeFile：notarytool 命令直接失败时抛错
    expect(() =>
      mod.notarizeFile(join(root, 'Triumvir.zip'), {
        profile: 'triumvir-notary',
        execFn: () => {
          const e = new Error('xcrun failed') as Error & { stderr: string };
          e.stderr = 'Error: No Keychain password item found for profile: triumvir-notary';
          throw e;
        },
      }),
    ).toThrow(/No Keychain password item found/);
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

  it('两次并发下载时各自使用独立暂存目录，旧任务完成不会覆盖或删除新任务暂存，状态与 install 均以最新任务为准', async () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
    writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v1');
    chmodSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);

    const publishLocalRelease = async (
      releaseDir: string,
      channel: 'beta' | 'stable',
      version: string,
      plistBody: string,
      exeBody: string,
    ) => {
      const targetApp = join(root, `build-${version}`, 'Triumvir.app');
      mkdirSync(join(targetApp, 'Contents', 'MacOS'), { recursive: true });
      writeFileSync(join(targetApp, 'Contents', 'Info.plist'), plistBody);
      writeFileSync(join(targetApp, 'Contents', 'MacOS', 'Triumvir'), exeBody);
      chmodSync(join(targetApp, 'Contents', 'MacOS', 'Triumvir'), 0o755);

      const scan = await scanAppManifest(targetApp);
      const blobsDir = join(releaseDir, channel, 'mac-blobs');
      mkdirSync(blobsDir, { recursive: true });
      for (const [relPath, entry] of Object.entries(scan.files)) {
        if (entry.type !== 'symlink') {
          writeFileSync(join(blobsDir, entry.sha256), readFileSync(join(targetApp, ...relPath.split('/'))));
        }
      }
      const manifest: MacLatestManifest = {
        version,
        releasedAt: Date.now(),
        notes: `- ${version}`,
        fullBytes: scan.fullBytes,
        files: scan.files,
      };
      writeFileSync(join(releaseDir, channel, 'latest-mac.json'), JSON.stringify(manifest));
    };

    const releaseOld = join(root, 'release-old');
    const releaseNew = join(root, 'release-new');
    await publishLocalRelease(releaseOld, 'beta', '0.2.0-beta.1', 'v2-old-source', 'exe-v2-old');
    await publishLocalRelease(releaseNew, 'stable', '0.3.0', 'v3-new-source', 'exe-v3-new');

    const settings = new SettingsStore(join(root, 'settings.json'));
    settings.setUpdate({
      channel: 'beta',
      source: releaseOld,
      checkIntervalHours: 0,
      autoDownload: false,
      serveOnLan: false,
    });

    let cloneCount = 0;
    let firstStagedPath = '';
    let firstCloneEntered!: () => void;
    const firstCloneReady = new Promise<void>((r) => {
      firstCloneEntered = r;
    });
    let releaseFirstDownload!: () => void;
    const firstDownloadGate = new Promise<void>((r) => {
      releaseFirstDownload = r;
    });
    const swapCalls: Array<{ currentAppPath: string; stagedAppPath: string }> = [];

    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.0',
      platform: 'darwin',
      userDataDir: join(root, 'userData'),
      settings,
      macAppPath: currentApp,
      lanPort: 0,
      macUpdateHooks: {
        cloneApp: async (src, dst) => {
          cloneCount += 1;
          await cloneMacAppToStaging(src, dst);
          if (cloneCount === 1) {
            firstStagedPath = dst;
            firstCloneEntered();
            await firstDownloadGate;
          }
        },
        signApp: async () => undefined,
        verifyApp: async () => undefined,
        getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
      },
      spawnMacSwapHelper: (opts) => {
        swapCalls.push({ currentAppPath: opts.currentAppPath, stagedAppPath: opts.stagedAppPath });
        return join(opts.helperDir, 'apply-mac-update.sh');
      },
      quitApp: () => undefined,
    });

    try {
      // 1) 启动旧任务下载，并在其克隆出独立暂存目录后挂起
      const check1 = await svc.check();
      expect(check1.phase).toBe('available');
      expect(check1.version).toBe('0.2.0-beta.1');
      const dl1Promise = svc.download();
      await firstCloneReady;
      expect(firstStagedPath).toContain('.Triumvir.app.new-');
      expect(existsSync(firstStagedPath)).toBe(true);

      // 2) 旧任务仍在运行时切换来源与通道并启动新任务下载直至 ready
      await svc.setSettings({
        channel: 'stable',
        source: releaseNew,
        checkIntervalHours: 0,
        autoDownload: false,
        serveOnLan: false,
      });
      const check2 = await svc.check();
      expect(check2.phase).toBe('available');
      expect(check2.version).toBe('0.3.0');
      const dl2Status = await svc.download();
      expect(dl2Status.phase).toBe('ready');
      expect(dl2Status.version).toBe('0.3.0');

      const secondStagedPath = svc.getStagedMacAppPath();
      expect(secondStagedPath).toBeTruthy();
      expect(secondStagedPath).not.toBe(firstStagedPath);
      expect(basename(secondStagedPath!)).toMatch(/^\.Triumvir\.app\.new-/);
      expect(existsSync(secondStagedPath!)).toBe(true);
      expect(readFileSync(join(secondStagedPath!, 'Contents', 'Info.plist'), 'utf8')).toBe('v3-new-source');

      // 3) 放行旧任务收尾：旧任务不得覆盖状态或删掉新暂存，且应清理自身暂存目录
      releaseFirstDownload();
      await dl1Promise;

      expect(existsSync(firstStagedPath)).toBe(false);
      expect(existsSync(secondStagedPath!)).toBe(true);
      expect(readFileSync(join(secondStagedPath!, 'Contents', 'Info.plist'), 'utf8')).toBe('v3-new-source');
      expect(svc.getStatus()).toMatchObject({
        phase: 'ready',
        version: '0.3.0',
        channel: 'stable',
      });
      expect(svc.getStagedMacAppPath()).toBe(secondStagedPath);

      // 4) 安装时 helper 必须使用当前 ready 记录的已校验暂存路径，而非固定名称
      await svc.install();
      expect(swapCalls).toEqual([{ currentAppPath: currentApp, stagedAppPath: secondStagedPath! }]);
    } finally {
      await svc.stop();
    }
  });

  it('启动与下载前清理残留的 .Triumvir.app.new* 目录，同时保留当前 ready 的暂存与无关文件', async () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
    writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v1');

    // 构造上次遗留的旧版固定名与带任务后缀的暂存目录、以及无关文件
    const legacyStale = join(installDir, '.Triumvir.app.new');
    const taskStale1 = join(installDir, '.Triumvir.app.new-old-1');
    const taskStale2 = join(installDir, '.Triumvir.app.new-old-2');
    const unrelatedFile = join(installDir, 'keep-me.txt');
    mkdirSync(join(legacyStale, 'Contents'), { recursive: true });
    mkdirSync(join(taskStale1, 'Contents'), { recursive: true });
    mkdirSync(join(taskStale2, 'Contents'), { recursive: true });
    writeFileSync(unrelatedFile, 'do-not-delete');

    // 1) start() 时清理所有残留暂存目录
    const settings = new SettingsStore(join(root, 'settings.json'));
    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.0',
      platform: 'darwin',
      userDataDir: join(root, 'userData'),
      settings,
      macAppPath: currentApp,
      lanPort: 0,
    });
    await svc.start();
    try {
      expect(existsSync(legacyStale)).toBe(false);
      expect(existsSync(taskStale1)).toBe(false);
      expect(existsSync(taskStale2)).toBe(false);
      expect(existsSync(currentApp)).toBe(true);
      expect(readFileSync(unrelatedFile, 'utf8')).toBe('do-not-delete');
    } finally {
      await svc.stop();
    }

    // 2) cleanupStaleMacStagingDirs 跳过当前 ready 的暂存路径，并清理其余残留
    const readyStaged = join(installDir, '.Triumvir.app.new-ready-good');
    const extraStale = join(installDir, '.Triumvir.app.new-stale-drop');
    const outsideTarget = join(root, 'outside-do-not-touch.txt');
    writeFileSync(outsideTarget, 'intact');
    const staleSymlink = join(installDir, '.Triumvir.app.new-stale-link');
    mkdirSync(join(readyStaged, 'Contents'), { recursive: true });
    mkdirSync(join(extraStale, 'Contents'), { recursive: true });
    symlinkSync(outsideTarget, staleSymlink);

    const removed = cleanupStaleMacStagingDirs(currentApp, [readyStaged]);
    expect(removed.map((p) => basename(p)).sort()).toEqual(['.Triumvir.app.new-stale-drop', '.Triumvir.app.new-stale-link']);
    expect(existsSync(readyStaged)).toBe(true);
    expect(existsSync(extraStale)).toBe(false);
    expect(existsSync(staleSymlink)).toBe(false);
    // 清理符号链接形态的残留目录时只 unlink 链接本身，不碰链接目标
    expect(readFileSync(outsideTarget, 'utf8')).toBe('intact');
  });
});

describe('macOS 增量更新符号链接越界与清单结构防护', () => {
  it('祖先目录是指向包外的符号链接时中止（写入/删除/chmod），且包外文件未被改动', async () => {
    const root = makeTempDir();
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideSecret = join(outsideDir, 'secret.txt');
    writeFileSync(outsideSecret, 'original-outside-data');
    chmodSync(outsideSecret, 0o644);

    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
    writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v1');
    symlinkSync(outsideDir, join(currentApp, 'Contents', 'EscapeDir'));
    symlinkSync(outsideSecret, join(currentApp, 'Contents', 'EscapeFile'));

    const releaseDir = join(root, 'releases');
    const payload = Buffer.from('malicious-payload');
    const payloadSha = sha256Buffer(payload);
    mkdirSync(join(releaseDir, 'beta', 'mac-blobs'), { recursive: true });
    writeFileSync(join(releaseDir, 'beta', 'mac-blobs', payloadSha), payload);

    const client = new UpdateSourceClient(releaseDir);
    const blobsDir = join(root, 'userData', 'blobs');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      // 1) 经由符号链接祖先写入文件 -> 中止、清理暂存、包外未创建文件
      const writeDiff: MacManifestDiff = {
        added: [{ path: 'Contents/EscapeDir/injected.txt', entry: { sha256: payloadSha, size: payload.length, mode: 0o644 } }],
        modified: [],
        chmodOnly: [],
        removed: [],
        blobsToDownload: [{ sha256: payloadSha, size: payload.length, samplePath: 'Contents/EscapeDir/injected.txt' }],
        downloadBytes: payload.length,
      };
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: currentApp,
          blobsDir,
          channel: 'beta',
          manifest: {
            version: '0.2.0',
            releasedAt: Date.now(),
            notes: '',
            fullBytes: payload.length,
            files: {
              'Contents/EscapeDir/injected.txt': { sha256: payloadSha, size: payload.length, mode: 0o644 },
            },
          },
          diff: writeDiff,
          source: client,
          signApp: async () => undefined,
          verifyApp: async () => undefined,
          getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
        }),
      ).rejects.toThrow(MAC_INVALID_MANIFEST_ERROR);
      expect(existsSync(join(outsideDir, 'injected.txt'))).toBe(false);
      expect(readFileSync(outsideSecret, 'utf8')).toBe('original-outside-data');
      expect(readdirSync(installDir).filter((n) => n.startsWith('.Triumvir.app.new'))).toEqual([]);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes('符号链接祖先目录'))).toBe(true);

      // 2) 经由符号链接祖先删除包外文件 -> 中止且包外文件完好无损
      const removeDiff: MacManifestDiff = {
        added: [],
        modified: [],
        chmodOnly: [],
        removed: ['Contents/EscapeDir/secret.txt'],
        blobsToDownload: [],
        downloadBytes: 0,
      };
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: currentApp,
          blobsDir,
          channel: 'beta',
          manifest: {
            version: '0.2.0',
            releasedAt: Date.now(),
            notes: '',
            fullBytes: 0,
            files: {},
          },
          diff: removeDiff,
          source: client,
          signApp: async () => undefined,
          verifyApp: async () => undefined,
          getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
        }),
      ).rejects.toThrow(MAC_INVALID_MANIFEST_ERROR);
      expect(readFileSync(outsideSecret, 'utf8')).toBe('original-outside-data');
      expect(readdirSync(installDir).filter((n) => n.startsWith('.Triumvir.app.new'))).toEqual([]);

      // 3) 经由符号链接祖先或直接对符号链接执行 chmod -> 中止且包外文件权限未改动
      for (const chmodTarget of ['Contents/EscapeDir/secret.txt', 'Contents/EscapeFile']) {
        const chmodDiff: MacManifestDiff = {
          added: [],
          modified: [],
          chmodOnly: [{ path: chmodTarget, mode: 0o777 }],
          removed: [],
          blobsToDownload: [],
          downloadBytes: 0,
        };
        await expect(
          applyMacDeltaUpdate({
            currentAppPath: currentApp,
            blobsDir,
            channel: 'beta',
            manifest: {
              version: '0.2.0',
              releasedAt: Date.now(),
              notes: '',
              fullBytes: 0,
              files: {},
            },
            diff: chmodDiff,
            source: client,
            signApp: async () => undefined,
            verifyApp: async () => undefined,
            getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
          }),
        ).rejects.toThrow(MAC_INVALID_MANIFEST_ERROR);
        expect(statSync(outsideSecret).mode & 0o777).toBe(0o644);
        expect(readdirSync(installDir).filter((n) => n.startsWith('.Triumvir.app.new'))).toEqual([]);
      }

      // 4) 目标本身是符号链接被替换为普通文件时，只 unlink 链接本身，绝不改写链接目标文件
      const replaceSymDiff: MacManifestDiff = {
        added: [],
        modified: [{ path: 'Contents/EscapeFile', entry: { sha256: payloadSha, size: payload.length, mode: 0o644 } }],
        chmodOnly: [],
        removed: ['Contents/EscapeDir'],
        blobsToDownload: [{ sha256: payloadSha, size: payload.length, samplePath: 'Contents/EscapeFile' }],
        downloadBytes: payload.length,
      };
      const stagedPath = await applyMacDeltaUpdate({
        currentAppPath: currentApp,
        blobsDir,
        channel: 'beta',
        manifest: {
          version: '0.2.0',
          releasedAt: Date.now(),
          notes: '',
          fullBytes: payload.length,
          files: {
            'Contents/EscapeFile': { sha256: payloadSha, size: payload.length, mode: 0o644 },
          },
        },
        diff: replaceSymDiff,
        source: client,
        signApp: async () => undefined,
        verifyApp: async () => undefined,
        getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
      });
      expect(lstatSync(join(stagedPath, 'Contents', 'EscapeFile')).isFile()).toBe(true);
      expect(readFileSync(join(stagedPath, 'Contents', 'EscapeFile'), 'utf8')).toBe('malicious-payload');
      expect(existsSync(join(stagedPath, 'Contents', 'EscapeDir'))).toBe(false);
      // 包外文件完全未被修改或删除
      expect(readFileSync(outsideSecret, 'utf8')).toBe('original-outside-data');
      expect(statSync(outsideSecret).mode & 0o777).toBe(0o644);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('拒绝清单中的绝对路径符号链接、../ 越界符号链接、链式越界以及结构冲突，并保留旧版', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const shaA = sha256Buffer('a');
    const shaB = sha256Buffer('b');
    try {
      // 绝对路径符号链接
      expect(() => validateSymlinkTargetInsideApp('Contents/BadAbs', '/etc/passwd')).toThrow(MAC_INVALID_MANIFEST_ERROR);
      // ../ 越出包外
      expect(() => validateSymlinkTargetInsideApp('Contents/MacOS/BadRel', '../../../outside.txt')).toThrow(
        MAC_INVALID_MANIFEST_ERROR,
      );
      expect(() => validateSymlinkTargetInsideApp('TopLink', '../outside')).toThrow(MAC_INVALID_MANIFEST_ERROR);
      // 指向包根目录本身
      expect(() => validateSymlinkTargetInsideApp('Contents/ToRoot', '..')).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 链式符号链接越界
      expect(() =>
        validateMacManifestStructure({
          'Contents/Sub/LinkA': { type: 'symlink', target: '..', sha256: shaA, size: 0, mode: 0o755 },
          'Contents/Sub/LinkB': { type: 'symlink', target: 'LinkA/../..', sha256: shaB, size: 0, mode: 0o755 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 符号链接循环
      expect(() =>
        validateMacManifestStructure({
          'Contents/LoopA': { type: 'symlink', target: 'LoopB', sha256: shaA, size: 0, mode: 0o755 },
          'Contents/LoopB': { type: 'symlink', target: 'LoopA', sha256: shaB, size: 0, mode: 0o755 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 同一路径既是文件又是其他条目的父目录
      expect(() =>
        validateMacManifestStructure({
          'Contents/Resources/item': { sha256: shaA, size: 1, mode: 0o644 },
          'Contents/Resources/item/child.txt': { sha256: shaB, size: 1, mode: 0o644 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 条目的父路径是清单中的符号链接条目
      expect(() =>
        validateMacManifestStructure({
          'Contents/LinkDir': { type: 'symlink', target: 'Resources', sha256: shaA, size: 0, mode: 0o755 },
          'Contents/LinkDir/child.txt': { sha256: shaB, size: 1, mode: 0o644 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 在 applyMacDeltaUpdate 中校验失败会直接中止且不产生暂存、保留旧版，返回友好文案并写日志
      const root = makeTempDir();
      const installDir = join(root, 'apps');
      const currentApp = join(installDir, 'Triumvir.app');
      mkdirSync(join(currentApp, 'Contents'), { recursive: true });
      writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'keep-v1');

      const badManifest: MacLatestManifest = {
        version: '0.2.0',
        releasedAt: Date.now(),
        notes: '',
        fullBytes: 0,
        files: {
          'Contents/Evil': { type: 'symlink', target: '../../outside', sha256: shaA, size: 0, mode: 0o755 },
        },
      };
      const { diff } = await computeMacUpdatePlan(currentApp, badManifest);
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: currentApp,
          blobsDir: join(root, 'blobs'),
          channel: 'beta',
          manifest: badManifest,
          diff,
          source: new UpdateSourceClient(root),
          signApp: async () => undefined,
          verifyApp: async () => undefined,
          getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
        }),
      ).rejects.toThrow(MAC_INVALID_MANIFEST_ERROR);

      expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('keep-v1');
      expect(readdirSync(installDir).filter((n) => n.startsWith('.Triumvir.app.new'))).toEqual([]);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes('越出应用包'))).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('Electron Framework 式的包内相对符号链接（Versions/Current -> A 等）正常通过校验并保留', async () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    const targetApp = join(root, 'target-v2', 'Triumvir.app');
    const releaseDir = join(root, 'releases');
    const blobsPublishDir = join(releaseDir, 'beta', 'mac-blobs');
    mkdirSync(blobsPublishDir, { recursive: true });

    const buildFrameworkApp = (appDir: string, fwPayload: string, resPayload: string) => {
      const fwRoot = join(appDir, 'Contents', 'Frameworks', 'Electron Framework.framework');
      mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true });
      mkdirSync(join(fwRoot, 'Versions', 'A', 'Resources'), { recursive: true });
      mkdirSync(join(fwRoot, 'Versions', 'A', 'Helpers'), { recursive: true });
      writeFileSync(join(appDir, 'Contents', 'Info.plist'), fwPayload);
      writeFileSync(join(appDir, 'Contents', 'MacOS', 'Triumvir'), `main-${fwPayload}`);
      chmodSync(join(appDir, 'Contents', 'MacOS', 'Triumvir'), 0o755);
      writeFileSync(join(fwRoot, 'Versions', 'A', 'Electron Framework'), fwPayload);
      chmodSync(join(fwRoot, 'Versions', 'A', 'Electron Framework'), 0o755);
      writeFileSync(join(fwRoot, 'Versions', 'A', 'Resources', 'info.txt'), resPayload);
      // 典型 Electron Framework 相对符号链接
      symlinkSync('A', join(fwRoot, 'Versions', 'Current'));
      symlinkSync('Versions/Current/Electron Framework', join(fwRoot, 'Electron Framework'));
      symlinkSync('Versions/Current/Resources', join(fwRoot, 'Resources'));
      // 包内带 ../ 但不越界的相对链接
      symlinkSync('../Electron Framework', join(fwRoot, 'Versions', 'A', 'Helpers', 'framework-link'));
    };

    buildFrameworkApp(currentApp, 'fw-v1', 'res-v1');
    buildFrameworkApp(targetApp, 'fw-v2', 'res-v2');

    const targetScan = await scanAppManifest(targetApp);
    for (const [relPath, entry] of Object.entries(targetScan.files)) {
      if (entry.type !== 'symlink') {
        writeFileSync(join(blobsPublishDir, entry.sha256), readFileSync(join(targetApp, ...relPath.split('/'))));
      }
    }
    const manifest: MacLatestManifest = {
      version: '0.2.0-beta.1',
      releasedAt: Date.now(),
      notes: '- electron framework symlinks',
      fullBytes: targetScan.fullBytes,
      files: targetScan.files,
    };

    const { diff } = await computeMacUpdatePlan(currentApp, manifest);
    const stagedPath = await applyMacDeltaUpdate({
      currentAppPath: currentApp,
      blobsDir: join(root, 'userData', 'blobs'),
      channel: 'beta',
      manifest,
      diff,
      source: new UpdateSourceClient(releaseDir),
      signApp: async () => undefined,
      verifyApp: async () => undefined,
      getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
    });

    const stagedFw = join(stagedPath, 'Contents', 'Frameworks', 'Electron Framework.framework');
    expect(lstatSync(join(stagedFw, 'Versions', 'Current')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(stagedFw, 'Versions', 'Current'))).toBe('A');
    expect(lstatSync(join(stagedFw, 'Electron Framework')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(stagedFw, 'Electron Framework'))).toBe('Versions/Current/Electron Framework');
    expect(lstatSync(join(stagedFw, 'Resources')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(stagedFw, 'Resources'))).toBe('Versions/Current/Resources');
    expect(readlinkSync(join(stagedFw, 'Versions', 'A', 'Helpers', 'framework-link'))).toBe('../Electron Framework');
    expect(readFileSync(join(stagedFw, 'Versions', 'A', 'Electron Framework'), 'utf8')).toBe('fw-v2');
    expect(readFileSync(join(stagedFw, 'Versions', 'A', 'Resources', 'info.txt'), 'utf8')).toBe('res-v2');
  });

  it('SHA-256 格式校验：拒绝 ../x 与非 64 位小写 hex 摘要，且缓存目录外的文件不受影响', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const root = makeTempDir();
    const blobsDir = join(root, 'cache', 'mac-blobs');
    mkdirSync(blobsDir, { recursive: true });
    // 在缓存目录外放置同名目标文件，验证绝不会被删或改写
    const outsideVictim = join(root, 'cache', 'x');
    writeFileSync(outsideVictim, 'outside-must-stay');

    try {
      for (const badSha of ['../x', 'not-hex', 'A'.repeat(64), '0'.repeat(63), 'g'.repeat(64)]) {
        expect(() => resolveBlobPathInsideDir(blobsDir, badSha)).toThrow(MAC_INVALID_MANIFEST_ERROR);
        expect(() =>
          diffMacManifests({}, { 'Contents/Info.plist': { sha256: badSha, size: 1, mode: 0o644 } }),
        ).toThrow(MAC_INVALID_MANIFEST_ERROR);
        expect(() =>
          validateMacManifestStructure({
            'Contents/Info.plist': { sha256: badSha, size: 1, mode: 0o644 },
          }),
        ).toThrow(MAC_INVALID_MANIFEST_ERROR);
      }

      // blobLocations 含非法键同样拒绝
      const validSha = sha256Buffer('ok');
      expect(() =>
        validateMacManifestStructure(
          { 'Contents/Info.plist': { sha256: validSha, size: 2, mode: 0o644 } },
          undefined,
          { '../x': { tag: 'v0.2.0', asset: 'pack.bin', offset: 0, size: 2 } },
        ),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 端到端通过 applyMacDeltaUpdate 传入恶意 sha256="../x"：直接中止且缓存目录外文件完好无损
      const currentApp = join(root, 'apps', 'Triumvir.app');
      mkdirSync(join(currentApp, 'Contents'), { recursive: true });
      writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: currentApp,
          blobsDir,
          channel: 'beta',
          manifest: {
            version: '0.2.0',
            releasedAt: Date.now(),
            notes: '',
            fullBytes: 1,
            files: { 'Contents/Info.plist': { sha256: '../x', size: 1, mode: 0o644 } },
          },
          diff: {
            added: [],
            modified: [{ path: 'Contents/Info.plist', entry: { sha256: '../x', size: 1, mode: 0o644 } }],
            chmodOnly: [],
            removed: [],
            blobsToDownload: [{ sha256: '../x', size: 1, samplePath: 'Contents/Info.plist' }],
            downloadBytes: 1,
          },
          source: new UpdateSourceClient(root),
          signApp: async () => undefined,
          verifyApp: async () => undefined,
          getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
        }),
      ).rejects.toThrow(MAC_INVALID_MANIFEST_ERROR);
      expect(readFileSync(outsideVictim, 'utf8')).toBe('outside-must-stay');

      // 缓存目录下若存在与摘要同名的符号链接（非普通文件），拒绝删除或跟随
      const symBlobPath = join(blobsDir, validSha);
      symlinkSync(outsideVictim, symBlobPath);
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: currentApp,
          blobsDir,
          channel: 'beta',
          manifest: {
            version: '0.2.0',
            releasedAt: Date.now(),
            notes: '',
            fullBytes: 2,
            files: { 'Contents/Info.plist': { sha256: validSha, size: 2, mode: 0o644 } },
          },
          diff: {
            added: [],
            modified: [{ path: 'Contents/Info.plist', entry: { sha256: validSha, size: 2, mode: 0o644 } }],
            chmodOnly: [],
            removed: [],
            blobsToDownload: [{ sha256: validSha, size: 2, samplePath: 'Contents/Info.plist' }],
            downloadBytes: 2,
          },
          source: new UpdateSourceClient(root),
          signApp: async () => undefined,
          verifyApp: async () => undefined,
          getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
        }),
      ).rejects.toThrow(MAC_INVALID_MANIFEST_ERROR);
      expect(readFileSync(outsideVictim, 'utf8')).toBe('outside-must-stay');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('大小写与 Unicode NFC/NFD 别名冲突检测与链接链展开防护', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const shaA = sha256Buffer('a');
    const shaB = sha256Buffer('b');
    try {
      // 大小写冲突路径直接拒绝
      expect(() =>
        validateMacManifestStructure({
          'Contents/Resources/Foo.txt': { sha256: shaA, size: 1, mode: 0o644 },
          'Contents/Resources/foo.txt': { sha256: shaB, size: 1, mode: 0o644 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // Unicode NFC vs NFD 冲突路径直接拒绝
      expect(() =>
        validateMacManifestStructure({
          'Contents/Resources/caf\u00e9.txt': { sha256: shaA, size: 1, mode: 0o644 },
          'Contents/Resources/cafe\u0301.txt': { sha256: shaB, size: 1, mode: 0o644 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 大小写别名绕过符号链接祖先检查：Contents/LinkDir 与 contents/linkdir/evil.txt
      expect(() =>
        validateMacManifestStructure({
          'Contents/LinkDir': { type: 'symlink', target: 'Resources', sha256: shaA, size: 0, mode: 0o755 },
          'contents/linkdir/evil.txt': { sha256: shaB, size: 1, mode: 0o644 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);

      // 大小写别名链式符号链接越界：LinkA -> .. 与 LinkB -> linka/../..
      expect(() =>
        validateMacManifestStructure({
          'Contents/Sub/LinkA': { type: 'symlink', target: '..', sha256: shaA, size: 0, mode: 0o755 },
          'Contents/Sub/LinkB': { type: 'symlink', target: 'linka/../..', sha256: shaB, size: 0, mode: 0o755 },
        }),
      ).toThrow(MAC_INVALID_MANIFEST_ERROR);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('helper 切换前再次 strict verify 并校验 TeamIdentifier，同时拒绝符号链接 $NEW/Contents', () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    const stagedApp = join(installDir, '.Triumvir.app.new-task42');
    mkdirSync(join(currentApp, 'Contents'), { recursive: true });
    mkdirSync(join(stagedApp, 'Contents'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'old-v1');
    writeFileSync(join(stagedApp, 'Contents', 'Info.plist'), 'new-v2');

    const callLog = join(root, 'codesign-calls.log');
    const makeMockCodesign = (name: string, body: string): string => {
      const p = join(root, name);
      writeFileSync(p, `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(callLog)}\n${body}\n`, 'utf8');
      chmodSync(p, 0o755);
      return p;
    };

    // 1) codesign --verify --deep --strict 失败 -> 放弃切换并保留旧版
    const failVerifyBin = makeMockCodesign('cs-fail.sh', 'exit 1');
    const helperDir = join(root, 'helper');
    const failScript = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: stagedApp,
      helperDir,
      taskId: 'task42',
      expectedTeamId: 'BD89BV2WDJ',
      codesignBin: failVerifyBin,
      pid: 9999999,
      reopen: false,
    });
    expect(basename(failScript)).toBe('apply-mac-update-task42.sh');
    expect(readFileSync(failScript, 'utf8')).toContain('.Triumvir.app.old-task42');
    const r1 = spawnSync('/bin/bash', [failScript], { encoding: 'utf8' });
    expect(r1.status).not.toBe(0);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('old-v1');
    expect(readFileSync(join(helperDir, 'apply-mac-update.log'), 'utf8')).toContain('codesign strict verify failed');

    // 2) verify 通过但 TeamIdentifier 不一致 -> 放弃切换、写日志并保留旧版
    const wrongTeamBin = makeMockCodesign(
      'cs-wrong-team.sh',
      'if [ "$1" = "-dv" ]; then echo "TeamIdentifier=OTHER99999" >&2; fi\nexit 0',
    );
    const wrongTeamScript = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: stagedApp,
      helperDir,
      taskId: 'task43',
      expectedTeamId: 'BD89BV2WDJ',
      codesignBin: wrongTeamBin,
      pid: 9999999,
      reopen: false,
    });
    const r2 = spawnSync('/bin/bash', [wrongTeamScript], { encoding: 'utf8' });
    expect(r2.status).not.toBe(0);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('old-v1');
    expect(readFileSync(join(helperDir, 'apply-mac-update.log'), 'utf8')).toContain('TeamIdentifier mismatch');

    // 3) $NEW/Contents 是符号链接 -> 直接拒绝切换，不移动旧版
    const symContentsStaged = join(installDir, '.Triumvir.app.new-symcontents');
    const outsideContents = join(root, 'outside-contents');
    mkdirSync(outsideContents, { recursive: true });
    mkdirSync(symContentsStaged, { recursive: true });
    symlinkSync(outsideContents, join(symContentsStaged, 'Contents'));
    const okTeamBin = makeMockCodesign(
      'cs-ok-team.sh',
      'if [ "$1" = "-dv" ]; then echo "TeamIdentifier=BD89BV2WDJ" >&2; fi\nexit 0',
    );
    const symContentsScript = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: symContentsStaged,
      helperDir,
      taskId: 'task44',
      expectedTeamId: 'BD89BV2WDJ',
      codesignBin: okTeamBin,
      pid: 9999999,
      reopen: false,
    });
    const r3 = spawnSync('/bin/bash', [symContentsScript], { encoding: 'utf8' });
    expect(r3.status).not.toBe(0);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('old-v1');

    // 4) verify 与 TeamIdentifier 均通过 -> 成功切换
    const okScript = writeMacSwapHelperScript({
      currentAppPath: currentApp,
      stagedAppPath: stagedApp,
      helperDir,
      taskId: 'task45',
      expectedTeamId: 'BD89BV2WDJ',
      codesignBin: okTeamBin,
      pid: 9999999,
      reopen: false,
    });
    const r4 = spawnSync('/bin/bash', [okScript], { encoding: 'utf8' });
    expect(r4.status).toBe(0);
    expect(readFileSync(join(currentApp, 'Contents', 'Info.plist'), 'utf8')).toBe('new-v2');
    expect(readFileSync(callLog, 'utf8')).toContain('--verify --deep --strict');
  });

  it('bundle id 比较以 Contents/Info.plist 的 CFBundleIdentifier 为准，拒绝符号链接 plist 与不一致 bundle id', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const root = makeTempDir();
    const releaseDir = join(root, 'releases');
    const blobsPublishDir = join(releaseDir, 'beta', 'mac-blobs');
    mkdirSync(blobsPublishDir, { recursive: true });

    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    const targetApp = join(root, 'target', 'Triumvir.app');
    const xmlPlist = (id: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`;

    mkdirSync(join(currentApp, 'Contents'), { recursive: true });
    mkdirSync(join(targetApp, 'Contents'), { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), xmlPlist('app.triumvir.desktop'));
    writeFileSync(join(targetApp, 'Contents', 'Info.plist'), xmlPlist('com.spoofed.bundle'));

    expect(readBundleIdentifierFromInfoPlist(currentApp)).toBe('app.triumvir.desktop');

    // 符号链接 Info.plist 必须返回 null
    const symApp = join(root, 'sym.app');
    mkdirSync(join(symApp, 'Contents'), { recursive: true });
    symlinkSync(join(currentApp, 'Contents', 'Info.plist'), join(symApp, 'Contents', 'Info.plist'));
    expect(readBundleIdentifierFromInfoPlist(symApp)).toBeNull();

    const scan = await scanAppManifest(targetApp);
    for (const [relPath, entry] of Object.entries(scan.files)) {
      if (entry.type !== 'symlink') {
        writeFileSync(join(blobsPublishDir, entry.sha256), readFileSync(join(targetApp, ...relPath.split('/'))));
      }
    }
    const manifest: MacLatestManifest = {
      version: '0.2.0',
      releasedAt: Date.now(),
      notes: '',
      fullBytes: scan.fullBytes,
      files: scan.files,
    };
    const { diff } = await computeMacUpdatePlan(currentApp, manifest);
    const teamSig: MacAppSignatureInfo = { kind: 'team', teamId: 'BD89BV2WDJ', identifier: 'app.triumvir.desktop' };

    try {
      // 即使 codesign 侧返回相同 identifier，只要 Info.plist 的 CFBundleIdentifier 不同也必须中止
      await expect(
        applyMacDeltaUpdate({
          currentAppPath: currentApp,
          blobsDir: join(root, 'blobs'),
          channel: 'beta',
          manifest,
          diff,
          source: new UpdateSourceClient(releaseDir),
          verifyApp: async () => undefined,
          signApp: async () => undefined,
          getAppSignatureInfo: async () => teamSig,
        }),
      ).rejects.toThrow(MAC_SIGNATURE_ERROR);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes('Info.plist CFBundleIdentifier'))).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('跨进程锁（O_EXCL + PID 存活检测）：存活进程持锁时跳过清理，失效 PID 锁可回收', () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    const staleDir = join(installDir, '.Triumvir.app.new-other-proc');
    mkdirSync(join(currentApp, 'Contents'), { recursive: true });
    mkdirSync(join(staleDir, 'Contents'), { recursive: true });

    const lockPath = macUpdateLockPathForApp(currentApp);
    // 1) 写入另一个存活进程 PID（process.ppid）模拟多实例并发：应跳过清理且无法获锁
    const otherLivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    writeFileSync(lockPath, `${otherLivePid}\n`, 'utf8');
    expect(acquireMacUpdateLock(currentApp)).toBeNull();
    expect(cleanupStaleMacStagingDirs(currentApp)).toEqual([]);
    expect(existsSync(staleDir)).toBe(true);

    // 2) 改为已不存在的 PID（失效锁）：应自动回收锁并完成残留清理，释放后锁文件删除
    writeFileSync(lockPath, '9999999\n', 'utf8');
    const removed = cleanupStaleMacStagingDirs(currentApp);
    expect(removed.map((p) => basename(p))).toEqual(['.Triumvir.app.new-other-proc']);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe('Windows 切换源/通道实例隔离与定时检查/安装弹窗保护', () => {
  it('Windows 切换来源或通道时销毁旧 NsisUpdater 并新建实例，旧检查晚到与旧 update-downloaded 不会让新代进入 ready', async () => {
    const root = makeTempDir();
    const relOld = join(root, 'win-old');
    const relNew = join(root, 'win-new');
    mkdirSync(join(relOld, 'beta'), { recursive: true });
    mkdirSync(join(relNew, 'stable'), { recursive: true });

    class MockWinUpdater extends EventEmitter implements WinUpdaterLike {
      autoDownload = false;
      autoInstallOnAppQuit = false;
      disableWebInstaller = true;
      disableDifferentialDownload = false;
      allowDowngrade = false;
      verifyUpdateCodeSignature = async () => null;
      logger: unknown = null;
      updateConfigPath: string | null = null;
      channel: string | null = null;
      feedUrl = '';
      removedListenersCount = 0;
      checkGate?: Promise<void>;
      downloadGate?: Promise<void>;
      versionToReturn: string;

      constructor(versionToReturn: string) {
        super();
        this.versionToReturn = versionToReturn;
      }

      override removeAllListeners(event?: string): this {
        this.removedListenersCount += 1;
        return super.removeAllListeners(event);
      }

      setFeedURL(options: { url?: string }): void {
        this.feedUrl = options?.url ?? '';
      }

      async checkForUpdates() {
        if (this.checkGate) await this.checkGate;
        return {
          isUpdateAvailable: true,
          updateInfo: {
            version: this.versionToReturn,
            files: [{ size: 1024 }],
          },
        };
      }

      async downloadUpdate() {
        if (this.downloadGate) await this.downloadGate;
        this.emit('update-downloaded', { version: this.versionToReturn });
        return [join(root, `installer-${this.versionToReturn}.exe`)];
      }

      quitAndInstall(): void {
        // noop
      }
    }

    let releaseOldCheck!: () => void;
    const oldCheckGate = new Promise<void>((r) => {
      releaseOldCheck = r;
    });
    let releaseNewDownload!: () => void;
    const newDownloadGate = new Promise<void>((r) => {
      releaseNewDownload = r;
    });

    const created: MockWinUpdater[] = [];
    const settings = new SettingsStore(join(root, 'settings.json'));
    settings.setUpdate({
      channel: 'beta',
      source: relOld,
      checkIntervalHours: 0,
      autoDownload: false,
      serveOnLan: false,
    });

    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.0',
      platform: 'win32',
      userDataDir: join(root, 'userData'),
      settings,
      lanPort: 0,
      winDriverHooks: {
        createUpdater: () => {
          const idx = created.length;
          const u = new MockWinUpdater(idx === 0 ? '0.2.0-beta.1' : '0.3.0');
          if (idx === 0) u.checkGate = oldCheckGate;
          if (idx === 1) u.downloadGate = newDownloadGate;
          created.push(u);
          return u;
        },
        createCancellationToken: () => {
          const tok = { cancelled: false, cancel() { tok.cancelled = true; } };
          return tok as unknown as import('electron-updater').CancellationToken;
        },
      },
    });

    try {
      // 1) 启动旧代检查（挂起在 checkForUpdates）
      const oldCheckPromise = svc.check();
      await new Promise((r) => setTimeout(r, 20));
      expect(created.length).toBe(1);
      const oldUpdater = created[0];

      // 2) 切换来源与通道 -> 销毁旧 NsisUpdater 实例
      await svc.setSettings({
        channel: 'stable',
        source: relNew,
        checkIntervalHours: 0,
        autoDownload: false,
        serveOnLan: false,
      });
      expect(oldUpdater.removedListenersCount).toBeGreaterThan(0);

      // 3) 放行旧检查并模拟旧实例晚到的 update-downloaded 事件：新代绝不能被置为 ready
      releaseOldCheck();
      await oldCheckPromise;
      oldUpdater.emit('update-downloaded', { version: '0.2.0-beta.1' });
      expect(svc.getStatus().phase).toBe('idle');
      expect(svc.getStatus().version).toBeUndefined();

      // 4) 新代检查创建全新实例并开始下载
      const newCheck = await svc.check();
      expect(created.length).toBe(2);
      expect(newCheck.phase).toBe('available');
      expect(newCheck.version).toBe('0.3.0');

      const newUpdater = created[1];
      const newDownloadPromise = svc.download();
      await new Promise((r) => setTimeout(r, 20));
      expect(svc.getStatus().phase).toBe('downloading');

      // 即使在下载 Promise 结束前旧实例或当前实例提前触发 update-downloaded，也不会绕过服务校验进入 ready
      oldUpdater.emit('update-downloaded', { version: '0.2.0-beta.1' });
      newUpdater.emit('update-downloaded', { version: '0.3.0' });
      expect(svc.getStatus().phase).toBe('downloading');

      // 只有当前代 download Promise 成功完成后才置为 ready 且版本正确
      releaseNewDownload();
      const done = await newDownloadPromise;
      expect(done.phase).toBe('ready');
      expect(done.version).toBe('0.3.0');
    } finally {
      await svc.stop();
    }
  });

  it('后台检查在 ready/downloading 阶段自动跳过；安装确认弹窗后状态变化则中止安装；暂存缺失写入友好错误且不重复抛出', async () => {
    const root = makeTempDir();
    const installDir = join(root, 'apps');
    const currentApp = join(installDir, 'Triumvir.app');
    const targetApp = join(root, 'target-v2', 'Triumvir.app');
    const releaseDir = join(root, 'releases');
    const blobsPublishDir = join(releaseDir, 'beta', 'mac-blobs');
    mkdirSync(join(currentApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(targetApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(blobsPublishDir, { recursive: true });
    writeFileSync(join(currentApp, 'Contents', 'Info.plist'), 'v1');
    writeFileSync(join(currentApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v1');
    writeFileSync(join(targetApp, 'Contents', 'Info.plist'), 'v2');
    writeFileSync(join(targetApp, 'Contents', 'MacOS', 'Triumvir'), 'exe-v2');

    const scan = await scanAppManifest(targetApp);
    for (const [relPath, entry] of Object.entries(scan.files)) {
      if (entry.type !== 'symlink') {
        writeFileSync(join(blobsPublishDir, entry.sha256), readFileSync(join(targetApp, ...relPath.split('/'))));
      }
    }
    writeFileSync(
      join(releaseDir, 'beta', 'latest-mac.json'),
      JSON.stringify({
        version: '0.2.0-beta.1',
        releasedAt: Date.now(),
        notes: '- v2',
        fullBytes: scan.fullBytes,
        files: scan.files,
      }),
    );

    const settings = new SettingsStore(join(root, 'settings.json'));
    settings.setUpdate({
      channel: 'beta',
      source: releaseDir,
      checkIntervalHours: 0,
      autoDownload: false,
      serveOnLan: false,
    });

    let confirmHook: () => Promise<boolean> = async () => true;
    const swapCalls: string[] = [];
    let quitCalls = 0;

    const svc = new UpdateService({
      isPackaged: true,
      currentVersion: '0.1.0',
      platform: 'darwin',
      userDataDir: join(root, 'userData'),
      settings,
      macAppPath: currentApp,
      lanPort: 0,
      confirmInstall: () => confirmHook(),
      quitApp: () => {
        quitCalls += 1;
      },
      spawnMacSwapHelper: (opts) => {
        swapCalls.push(opts.stagedAppPath);
        return join(opts.helperDir, 'apply-mac-update-test.sh');
      },
      macUpdateHooks: {
        signApp: async () => undefined,
        verifyApp: async () => undefined,
        getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
      },
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await svc.check();
      const ready = await svc.download();
      expect(ready.phase).toBe('ready');
      const readyPath = svc.getStagedMacAppPath()!;
      expect(existsSync(readyPath)).toBe(true);

      // 1) ready 阶段后台定时检查必须跳过，不覆盖 ready 状态
      const bg = await svc.runBackgroundCheck();
      expect(bg.phase).toBe('ready');
      expect(bg.version).toBe('0.2.0-beta.1');
      expect(svc.getStagedMacAppPath()).toBe(readyPath);

      // 2) 安装确认弹窗等待期间切换通道 -> 弹窗返回 true 后核对不一致，不安装也不退出
      confirmHook = async () => {
        await svc.setSettings({
          channel: 'stable',
          source: releaseDir,
          checkIntervalHours: 0,
          autoDownload: false,
          serveOnLan: false,
        });
        return true;
      };
      await svc.install();
      expect(swapCalls).toEqual([]);
      expect(quitCalls).toBe(0);

      // 3) 重新下载至 ready，但暂存目录被外部删掉：install() 写入友好错误文案且不重复抛出 IPC 异常
      await svc.setSettings({
        channel: 'beta',
        source: releaseDir,
        checkIntervalHours: 0,
        autoDownload: false,
        serveOnLan: false,
      });
      await svc.check();
      await svc.download();
      const readyPath2 = svc.getStagedMacAppPath()!;
      rmSync(readyPath2, { recursive: true, force: true });
      confirmHook = async () => true;
      await expect(svc.install()).resolves.toBeUndefined();
      expect(svc.getStatus()).toMatchObject({
        phase: 'error',
        error: MAC_STAGED_UNAVAILABLE_ERROR,
      });
      expect(swapCalls).toEqual([]);
      expect(quitCalls).toBe(0);
    } finally {
      errSpy.mockRestore();
      await svc.stop();
    }
  });
});
