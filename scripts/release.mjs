#!/usr/bin/env node
/**
 * Triumvir 发布脚本（npm run release）
 *
 * 用法：
 *   npm run release -- [--channel stable|beta] [--platform mac|win|all] [--notes "..."]
 *
 * 环境变量：
 *   TRIUMVIR_RELEASE_DIR  覆盖发布目录（默认 ~/TriumvirReleases）
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_RE = /^(0|[1-9]\d*)$/;

function parseSemver(version) {
  const m = SEMVER_RE.exec(String(version).trim());
  if (!m) return null;
  const [, maj, min, pat, pre] = m;
  return {
    major: Number(maj),
    minor: Number(min),
    patch: Number(pat),
    prerelease: pre ? pre.split('.').map((p) => (NUMERIC_RE.test(p) ? Number(p) : p)) : [],
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a === b ? 0 : a < b ? -1 : 1;
  for (const [x, y] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ]) {
    if (x !== y) return x < y ? -1 : 1;
  }
  const ap = pa.prerelease;
  const bp = pb.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const ai = ap[i];
    const bi = bp[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai < bi ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return String(ai) < String(bi) ? -1 : 1;
  }
  return 0;
}

function formatBetaTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
  ].join('');
}

function deriveReleaseVersion({ pkgVersion, channel, publishedVersion }) {
  const parsed = parseSemver(pkgVersion);
  if (!parsed) throw new Error(`package.json version 不是合法 semver: ${pkgVersion}`);
  const baseVersion = `${parsed.major}.${parsed.minor}.${parsed.patch}`;

  if (channel === 'stable') {
    if (publishedVersion && compareSemver(baseVersion, publishedVersion) <= 0) {
      const pub = parseSemver(publishedVersion);
      const nextPatch =
        pub && pub.major === parsed.major && pub.minor === parsed.minor
          ? Math.max(parsed.patch, pub.patch) + 1
          : parsed.patch + 1;
      const bumped = `${parsed.major}.${parsed.minor}.${nextPatch}`;
      return { version: bumped, writeBackPkgVersion: bumped };
    }
    return { version: baseVersion, writeBackPkgVersion: null };
  }

  const targetPatch = parsed.prerelease.length > 0 ? parsed.patch : parsed.patch + 1;
  const nextBase = `${parsed.major}.${parsed.minor}.${targetPatch}`;
  let stamp = Number(formatBetaTimestamp(new Date()));
  if (publishedVersion) {
    const pub = parseSemver(publishedVersion);
    if (
      pub &&
      pub.major === parsed.major &&
      pub.minor === parsed.minor &&
      pub.patch === targetPatch &&
      pub.prerelease[0] === 'beta' &&
      typeof pub.prerelease[1] === 'number' &&
      pub.prerelease[1] >= stamp
    ) {
      stamp = pub.prerelease[1] + 1;
    }
  }
  return { version: `${nextBase}-beta.${stamp}`, writeBackPkgVersion: null };
}

function parseArgs(argv) {
  let channel = 'stable';
  let platform = process.platform === 'darwin' ? 'mac' : 'win';
  let notes;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--channel' || arg === '-c') {
      channel = argv[++i];
    } else if (arg.startsWith('--channel=')) {
      channel = arg.slice('--channel='.length);
    } else if (arg === '--platform' || arg === '-p') {
      platform = argv[++i];
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg === '--notes' || arg === '-n') {
      notes = argv[++i];
    } else if (arg.startsWith('--notes=')) {
      notes = arg.slice('--notes='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法: npm run release -- [--channel stable|beta] [--platform mac|win|all] [--notes "..."]');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (channel !== 'stable' && channel !== 'beta') {
    throw new Error(`无效 --channel: ${channel}（应为 stable 或 beta）`);
  }
  if (platform !== 'mac' && platform !== 'win' && platform !== 'all') {
    throw new Error(`无效 --platform: ${platform}（应为 mac、win 或 all）`);
  }
  return { channel, platform, notes };
}

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
}

function capture(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function readJsonIfExists(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

async function sha256File(file) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (c) => hash.update(c));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function collectNotes(explicitNotes, prevManifests) {
  if (explicitNotes && explicitNotes.trim()) return explicitNotes.trim();
  const prevCommits = prevManifests
    .map((m) => m?.commit)
    .filter((c) => typeof c === 'string' && c.length > 0);
  const sinceCommit = prevCommits[0];
  try {
    if (sinceCommit) {
      execFileSync('git', ['rev-parse', '--verify', `${sinceCommit}^{commit}`], { cwd: ROOT, stdio: 'ignore' });
      const log = capture('git', ['log', `${sinceCommit}..HEAD`, '--pretty=format:- %s']);
      if (log) return log;
    }
    const recent = capture('git', ['log', '-n', '8', '--pretty=format:- %s']);
    return recent || '- 日常构建更新';
  } catch {
    return '- 日常构建更新';
  }
}

async function scanAndStoreMacBlobs(appDir, blobsDir) {
  mkdirSync(blobsDir, { recursive: true });
  const entries = [];
  let fullBytes = 0;
  let newBlobs = 0;
  let reusedBlobs = 0;

  async function walk(dir, relPrefix) {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const fullPath = join(dir, d.name);
      const relPath = relPrefix ? posix.join(relPrefix, d.name) : d.name;
      const st = lstatSync(fullPath);
      const mode = st.mode & 0o777;
      if (st.isSymbolicLink()) {
        const target = readlinkSync(fullPath);
        const sha256 = createHash('sha256').update(target).digest('hex');
        entries.push([relPath, { type: 'symlink', target, sha256, size: 0, mode }]);
      } else if (st.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (st.isFile()) {
        const sha256 = await sha256File(fullPath);
        fullBytes += st.size;
        entries.push([relPath, { sha256, size: st.size, mode }]);

        const blobPath = join(blobsDir, sha256);
        if (existsSync(blobPath) && statSync(blobPath).size === st.size) {
          reusedBlobs++;
        } else {
          const tmpBlob = `${blobPath}.tmp.${process.pid}`;
          copyFileSync(fullPath, tmpBlob);
          renameSync(tmpBlob, blobPath);
          newBlobs++;
        }
      }
    }
  }

  await walk(appDir, '');
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    files: Object.fromEntries(entries),
    fullBytes,
    newBlobs,
    reusedBlobs,
  };
}

function unregisterFromLaunchServices(appPath) {
  if (!existsSync(LSREGISTER)) return;
  try {
    execFileSync(LSREGISTER, ['-u', appPath], { stdio: 'ignore' });
  } catch {
    // 非致命
  }
}

async function releaseMac({ channel, version, releasedAt, notes, commit, channelDir }) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS 发布必须在 macOS 本机运行');
  }

  console.log(`\n▸ [macOS] 类型检查与构建 (${version})`);
  run('npm', ['run', '--silent', 'typecheck']);
  run('npm', ['run', 'build']);

  const distDir = join(ROOT, 'dist');
  rmSync(distDir, { recursive: true, force: true });

  console.log(`▸ [macOS] electron-builder --mac dir (${version})`);
  run('npx', ['electron-builder', '--mac', 'dir', `-c.extraMetadata.version=${version}`]);

  const builtApp = join(distDir, 'mac-arm64', 'Triumvir.app');
  if (!existsSync(builtApp)) {
    throw new Error(`未找到打包结果: ${builtApp}`);
  }

  console.log('▸ [macOS] ad-hoc 签名并校验');
  try {
    execFileSync('xattr', ['-cr', builtApp], { stdio: 'ignore' });
  } catch {
    // 非致命
  }
  run('codesign', ['--force', '--deep', '-s', '-', builtApp]);
  run('codesign', ['--verify', '--deep', builtApp]);

  console.log('▸ [macOS] 生成文件清单与去重 blobs');
  const blobsDir = join(channelDir, 'mac-blobs');
  const { files, fullBytes, newBlobs, reusedBlobs } = await scanAndStoreMacBlobs(builtApp, blobsDir);

  console.log('▸ [macOS] 生成完整 DMG（供首次安装使用）');
  run('npx', [
    'electron-builder',
    '--mac',
    'dmg',
    `--prepackaged=${builtApp}`,
    `-c.extraMetadata.version=${version}`,
  ]);

  const dmgCandidates = readdirSync(distDir).filter((f) => f.endsWith('.dmg'));
  if (dmgCandidates.length === 0) {
    throw new Error(`未在 ${distDir} 找到生成的 .dmg 文件`);
  }
  const srcDmg = join(distDir, dmgCandidates[0]);
  const dmgName = `Triumvir-${version}-arm64.dmg`;
  const outDmg = join(channelDir, dmgName);
  const tmpDmg = `${outDmg}.tmp.${process.pid}`;
  copyFileSync(srcDmg, tmpDmg);
  renameSync(tmpDmg, outDmg);
  const dmgSha256 = await sha256File(outDmg);
  const dmgSize = statSync(outDmg).size;

  const manifestPath = join(channelDir, 'latest-mac.json');
  const manifest = {
    version,
    releasedAt,
    notes,
    commit,
    fullBytes,
    dmg: {
      file: dmgName,
      sha256: dmgSha256,
      size: dmgSize,
    },
    files,
  };
  writeJsonAtomic(manifestPath, manifest);

  // 注销构建目录的 .app 并清理 dist/，避免污染 /Applications 与 LaunchServices
  unregisterFromLaunchServices(builtApp);
  rmSync(distDir, { recursive: true, force: true });

  return {
    manifestPath,
    dmgPath: outDmg,
    blobsDir,
    fileCount: Object.keys(files).length,
    newBlobs,
    reusedBlobs,
    fullBytes,
    dmgSize,
  };
}

async function releaseWin({ channel, version, releasedAt, notes, commit, channelDir }) {
  console.log(`\n▸ [Windows] 调用 scripts/test-win.sh 远程打包 (${version})`);
  const winDir = process.env.WIN_DIR || 'D:\\triumvir';
  const winName = winDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'triumvir';
  const winDistOut = join(ROOT, '.win-test', winName, 'dist');
  const publishUrl = `http://127.0.0.1:47900/${channel}`;

  run('bash', [
    join(ROOT, 'scripts', 'test-win.sh'),
    '--dist',
    '--version',
    version,
    '--channel',
    channel,
    '--publish-url',
    publishUrl,
  ]);

  if (!existsSync(winDistOut)) {
    throw new Error(`未找到 Windows 拉回产物目录: ${winDistOut}`);
  }
  const files = readdirSync(winDistOut);
  const exeName = files.find((f) => f.endsWith('.exe') && !f.includes('blockmap'));
  const blockmapName = files.find((f) => f.endsWith('.exe.blockmap'));
  const ymlCandidates = files.filter((f) => f.endsWith('.yml'));

  if (!exeName) {
    throw new Error(`Windows 产物中缺少 .exe 安装包 (${winDistOut})`);
  }

  const copied = [];
  for (const fname of [exeName, blockmapName].filter(Boolean)) {
    const dest = join(channelDir, fname);
    copyFileSync(join(winDistOut, fname), dest);
    copied.push(dest);
  }

  const targetYmlName = channel === 'beta' ? 'beta.yml' : 'latest.yml';
  const sourceYml = ymlCandidates.find((f) => f === targetYmlName) || ymlCandidates.find((f) => f === 'latest.yml') || ymlCandidates[0];
  if (!sourceYml) {
    throw new Error(`Windows 产物中缺少 yml 清单 (${winDistOut})`);
  }
  const outYmlPath = join(channelDir, targetYmlName);
  copyFileSync(join(winDistOut, sourceYml), outYmlPath);
  copied.push(outYmlPath);

  const exePath = join(channelDir, exeName);
  const exeSha256 = await sha256File(exePath);
  const exeSize = statSync(exePath).size;

  const manifestPath = join(channelDir, 'latest-win.json');
  writeJsonAtomic(manifestPath, {
    version,
    releasedAt,
    notes,
    commit,
    fullBytes: exeSize,
    ymlFile: targetYmlName,
    files: [
      {
        url: exeName,
        sha256: exeSha256,
        size: exeSize,
      },
    ],
  });

  return {
    manifestPath,
    ymlPath: outYmlPath,
    exePath,
    blockmapPath: blockmapName ? join(channelDir, blockmapName) : null,
    exeSize,
  };
}

async function main() {
  const { channel, platform, notes: explicitNotes } = parseArgs(process.argv.slice(2));
  const releaseDir = resolve(process.env.TRIUMVIR_RELEASE_DIR?.trim() || join(homedir(), 'TriumvirReleases'));
  const channelDir = join(releaseDir, channel);
  mkdirSync(channelDir, { recursive: true });

  const pkgPath = join(ROOT, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

  const prevMac = readJsonIfExists(join(channelDir, 'latest-mac.json'));
  const prevWin = readJsonIfExists(join(channelDir, 'latest-win.json'));
  const publishedCandidates = [
    ...(platform === 'mac' || platform === 'all' ? [prevMac?.version] : []),
    ...(platform === 'win' || platform === 'all' ? [prevWin?.version] : []),
  ].filter(Boolean);
  publishedCandidates.sort(compareSemver);
  const latestPublished = publishedCandidates[publishedCandidates.length - 1];

  const derived = deriveReleaseVersion({
    pkgVersion: pkg.version,
    channel,
    publishedVersion: latestPublished,
  });

  if (derived.writeBackPkgVersion) {
    pkg.version = derived.writeBackPkgVersion;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
    console.log(`▸ stable 版本号与已发布版本冲突，已自动递增并写回 package.json: ${derived.version}`);
  }

  let commit = '';
  try {
    commit = capture('git', ['rev-parse', 'HEAD']);
  } catch {
    commit = '';
  }

  const notes = collectNotes(explicitNotes, [prevMac, prevWin].filter(Boolean));
  const releasedAt = Date.now();

  let macResult = null;
  let winResult = null;

  if (platform === 'mac' || platform === 'all') {
    macResult = await releaseMac({
      channel,
      version: derived.version,
      releasedAt,
      notes,
      commit,
      channelDir,
    });
  }
  if (platform === 'win' || platform === 'all') {
    winResult = await releaseWin({
      channel,
      version: derived.version,
      releasedAt,
      notes,
      commit,
      channelDir,
    });
  }

  console.log('\n✓ 发布完成');
  console.log(`  发布目录: ${releaseDir}`);
  console.log(`  通道目录: ${channelDir}`);
  console.log(`  发布版本: ${derived.version} (${channel})`);
  if (macResult) {
    console.log(`  mac 清单: ${macResult.manifestPath}`);
    console.log(`  mac DMG:  ${macResult.dmgPath} (${(macResult.dmgSize / 1024 / 1024).toFixed(1)} MB)`);
    console.log(
      `  mac Blobs: ${macResult.blobsDir} (共 ${macResult.fileCount} 项，新增 ${macResult.newBlobs} / 复用 ${macResult.reusedBlobs})`,
    );
  }
  if (winResult) {
    console.log(`  win 清单: ${winResult.manifestPath}`);
    console.log(`  win YML:  ${winResult.ymlPath}`);
    console.log(`  win 安装包: ${winResult.exePath} (${(winResult.exeSize / 1024 / 1024).toFixed(1)} MB)`);
    if (winResult.blockmapPath) {
      console.log(`  win Blockmap: ${winResult.blockmapPath}`);
    }
  }
}

main().catch((err) => {
  console.error('✗ 发布失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
