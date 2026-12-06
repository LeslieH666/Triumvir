#!/usr/bin/env node
/**
 * Triumvir 发布脚本（npm run release）
 *
 * 用法：
 *   npm run release -- [--channel stable|beta] [--platform mac|win|all] [--github] [--dry-run] [--skip-notarize] [--notes "..."]
 *
 * 环境变量：
 *   TRIUMVIR_RELEASE_DIR     覆盖发布目录（默认 ~/TriumvirReleases）
 *   TRIUMVIR_GITHUB_REPO     覆盖 GitHub 仓库（默认 LeslieH666/Triumvir）
 *   GITHUB_TOKEN             可选，读取 GitHub Releases 列表时提高限额
 *   TRIUMVIR_SIGN_IDENTITY   可选，macOS Developer ID 签名身份（默认 Leslie Huang (BD89BV2WDJ)，缺失时退回 ad-hoc）
 *   TRIUMVIR_NOTARY_PROFILE  可选，notarytool 钥匙串 profile（默认 triumvir-notary）
 *   TRIUMVIR_SKIP_NOTARIZE   设为 1 时跳过 macOS Apple 公证
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adHocSignApp,
  findMacSignIdentity,
  getElectronBuilderNoSignConfig,
  getNotaryProfile,
  notarizeAndStapleApp,
  shouldSkipNotarize,
  signAndNotarizeDmg,
  signAppWithDeveloperId,
} from './mac-sign.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export const DEFAULT_GITHUB_REPO = 'LeslieH666/Triumvir';
export const MAX_PACK_BYTES = 500 * 1024 * 1024; // 单个 mac-pack 上限 500MB
export const MAX_GITHUB_RELEASE_PAGES = 5;

const GITHUB_REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_RE = /^(0|[1-9]\d*)$/;

export function parseSemver(version) {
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

export function compareSemver(a, b) {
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

/**
 * 按完整 semver 取本地 package.json 版本与已发布最大版本中较高者为基线推导候选版本，
 * 并断言候选严格大于已发布最大版本。
 */
export function deriveReleaseVersion({ pkgVersion, channel, publishedVersion, now = new Date() }) {
  const parsed = parseSemver(pkgVersion);
  if (!parsed) throw new Error(`package.json version 不是合法 semver: ${pkgVersion}`);
  const baseVersion = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  const pub = publishedVersion ? parseSemver(publishedVersion) : null;

  if (channel === 'stable') {
    if (publishedVersion && compareSemver(baseVersion, publishedVersion) <= 0) {
      const bumped = pub
        ? pub.prerelease.length > 0
          ? `${pub.major}.${pub.minor}.${pub.patch}`
          : `${pub.major}.${pub.minor}.${pub.patch + 1}`
        : `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
      if (compareSemver(bumped, publishedVersion) <= 0) {
        throw new Error(`推导版本号 ${bumped} 未严格大于已发布版本 ${publishedVersion}`);
      }
      return { version: bumped, writeBackPkgVersion: bumped };
    }
    return { version: baseVersion, writeBackPkgVersion: null };
  }

  let targetMajor = parsed.major;
  let targetMinor = parsed.minor;
  let targetPatch = parsed.prerelease.length > 0 ? parsed.patch : parsed.patch + 1;

  if (pub) {
    if (pub.major > targetMajor || (pub.major === targetMajor && pub.minor > targetMinor)) {
      targetMajor = pub.major;
      targetMinor = pub.minor;
      targetPatch = pub.prerelease.length === 0 ? pub.patch + 1 : pub.patch;
    } else if (pub.major === targetMajor && pub.minor === targetMinor) {
      if (pub.prerelease.length === 0 && pub.patch >= targetPatch) {
        targetPatch = pub.patch + 1;
      } else if (pub.prerelease.length > 0 && pub.patch > targetPatch) {
        targetPatch = pub.patch;
      }
    }
  }

  let stamp = Number(formatBetaTimestamp(now));
  if (
    pub &&
    pub.major === targetMajor &&
    pub.minor === targetMinor &&
    pub.patch === targetPatch &&
    pub.prerelease.length > 0
  ) {
    if (pub.prerelease[0] === 'beta' && typeof pub.prerelease[1] === 'number' && pub.prerelease[1] >= stamp) {
      stamp = pub.prerelease[1] + 1;
    } else if (compareSemver(`${targetMajor}.${targetMinor}.${targetPatch}-beta.${stamp}`, publishedVersion) <= 0) {
      targetPatch += 1;
    }
  }

  const candidate = `${targetMajor}.${targetMinor}.${targetPatch}-beta.${stamp}`;
  if (publishedVersion && compareSemver(candidate, publishedVersion) <= 0) {
    throw new Error(`推导版本号 ${candidate} 未严格大于已发布版本 ${publishedVersion}`);
  }
  return { version: candidate, writeBackPkgVersion: null };
}

function requireOptionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--') || /^-[A-Za-z]$/.test(value)) {
    throw new Error(`参数 ${flag} 缺少值（若内容以选项前缀开头，请使用 ${flag}=... 写法）`);
  }
  return value;
}

export function parseArgs(argv, defaultPlatform = process.platform === 'darwin' ? 'mac' : 'win') {
  let channel = 'stable';
  let platform = defaultPlatform;
  let notes;
  let github = false;
  let dryRun = false;
  let skipNotarize = false;
  let repo = process.env.TRIUMVIR_GITHUB_REPO?.trim() || DEFAULT_GITHUB_REPO;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--channel' || arg === '-c') {
      channel = requireOptionValue(argv, i, arg);
      i++;
    } else if (arg.startsWith('--channel=')) {
      channel = arg.slice('--channel='.length);
      if (!channel) throw new Error('参数 --channel 缺少值');
    } else if (arg === '--platform' || arg === '-p') {
      platform = requireOptionValue(argv, i, arg);
      i++;
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
      if (!platform) throw new Error('参数 --platform 缺少值');
    } else if (arg === '--notes' || arg === '-n') {
      notes = requireOptionValue(argv, i, arg);
      i++;
    } else if (arg.startsWith('--notes=')) {
      notes = arg.slice('--notes='.length);
    } else if (arg === '--github') {
      github = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-notarize') {
      skipNotarize = true;
    } else if (arg === '--repo') {
      repo = requireOptionValue(argv, i, arg);
      i++;
    } else if (arg.startsWith('--repo=')) {
      repo = arg.slice('--repo='.length);
      if (!repo) throw new Error('参数 --repo 缺少值');
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: npm run release -- [--channel stable|beta] [--platform mac|win|all] [--github] [--dry-run] [--skip-notarize] [--notes "..."]',
      );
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
  if (dryRun && !github) {
    throw new Error('--dry-run 仅与 --github 一起使用');
  }
  if (github && !dryRun && platform !== 'all') {
    throw new Error(
      '正式发布到 GitHub 必须同时构建双平台（请使用 --platform all），避免单平台 Release 缺少另一端更新清单；单平台构建仅支持配合 --dry-run 预演',
    );
  }
  if (github && !GITHUB_REPO_RE.test(String(repo))) {
    throw new Error(`无效 GitHub 仓库: ${repo}（应为 owner/repo）`);
  }
  return { channel, platform, notes, github, dryRun, repo, skipNotarize };
}

/**
 * 校验发布前的 Git 状态：工作区必须干净、HEAD 有效且已推送到 origin。
 */
export function validateGitPublishState({ porcelain, headSha, remoteBranches }) {
  const errors = [];
  if (String(porcelain || '').trim().length > 0) {
    errors.push('工作区存在未提交改动，请先提交并推送后再发布到 GitHub');
  }
  const sha = String(headSha || '').trim();
  if (!FULL_SHA_RE.test(sha)) {
    errors.push('无法获取完整的 Git HEAD 提交哈希');
  }
  const branches = Array.isArray(remoteBranches)
    ? remoteBranches
    : String(remoteBranches || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
  const pushedToOrigin = branches.some((b) => b.startsWith('origin/'));
  if (!pushedToOrigin) {
    errors.push('当前本地 HEAD 尚未推送到 origin，请先执行 git push 后再发布到 GitHub');
  }
  return { ok: errors.length === 0, headSha: sha, errors };
}

/**
 * 分页拉取 GitHub Releases（每页 100 条，最多 maxPages 页），遇到不足 100 条提前终止。
 */
export async function fetchPaginatedGithubReleases(fetchPage, maxPages = MAX_GITHUB_RELEASE_PAGES) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = await fetchPage(page, 100);
    if (!Array.isArray(items) || items.length === 0) break;
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

/**
 * 从 GitHub Releases 列表挑选用于版本号推导的最新已发布版本号（去掉前缀 v）。
 * - stable：非 draft、非 prerelease 中 semver 最大者
 * - beta：所有非 draft（含 prerelease 和正式版）中 semver 最大者
 */
export function selectPublishedVersionFromReleases(releases, channel) {
  const candidates = [];
  for (const r of releases || []) {
    if (!r || r.draft) continue;
    if (channel === 'stable' && r.prerelease) continue;
    const tag = typeof r.tag_name === 'string' ? r.tag_name.trim() : '';
    if (!tag || !parseSemver(tag)) continue;
    candidates.push(tag.replace(/^v/, ''));
  }
  if (candidates.length === 0) return undefined;
  candidates.sort(compareSemver);
  return candidates[candidates.length - 1];
}

/**
 * 合并仓库已有非 draft Release 的 latest-mac.json 中的 blobLocations。
 * validAssetsByTag 支持 Map<tag, Map<assetName, assetSize>> 或 Map<tag, Set<assetName>>：
 * - 过滤掉指向已删除 Release / 缺失附件的引用
 * - 若已知 asset 大小，同时校验 offset + size <= assetSize（防止越界偏移被复用到新版本）
 */
export function mergeExistingBlobLocations(manifests, validAssetsByTag) {
  const merged = {};
  for (const item of manifests || []) {
    const locs = item?.manifest?.blobLocations;
    if (!locs || typeof locs !== 'object') continue;
    for (const [sha, loc] of Object.entries(locs)) {
      if (!loc || typeof loc !== 'object') continue;
      if (
        typeof loc.tag !== 'string' ||
        !loc.tag.trim() ||
        typeof loc.asset !== 'string' ||
        !loc.asset.trim() ||
        !Number.isSafeInteger(loc.offset) ||
        loc.offset < 0 ||
        !Number.isSafeInteger(loc.size) ||
        loc.size < 0 ||
        !Number.isSafeInteger(loc.offset + loc.size)
      ) {
        continue;
      }
      if (validAssetsByTag && loc.size > 0) {
        const assets = validAssetsByTag.get(loc.tag);
        if (!assets) continue;
        if (assets instanceof Map) {
          const assetSize = assets.get(loc.asset);
          if (typeof assetSize !== 'number' || !Number.isSafeInteger(assetSize)) continue;
          if (loc.offset + loc.size > assetSize) continue;
        } else if (!assets.has(loc.asset)) {
          continue;
        }
      }
      if (!(sha in merged)) {
        merged[sha] = {
          tag: loc.tag,
          asset: loc.asset,
          offset: loc.offset,
          size: loc.size,
        };
      }
    }
  }
  return merged;
}

/**
 * 将本次新增的 macOS blob 顺序拼接为若干个 ≤ maxPackBytes 的 mac-pack-<version>-<n>.bin 文件，
 * 已存在于 existingBlobLocations 的 sha 直接复用。
 */
export function packMacBlobs({
  files,
  sourceFileBySha,
  existingBlobLocations = {},
  version,
  tag,
  outDir,
  maxPackBytes = MAX_PACK_BYTES,
}) {
  mkdirSync(outDir, { recursive: true });

  const uniqueBlobs = new Map();
  for (const entry of Object.values(files)) {
    if (!entry || entry.type === 'symlink') continue;
    if (!uniqueBlobs.has(entry.sha256)) {
      uniqueBlobs.set(entry.sha256, entry.size);
    }
  }

  const blobLocations = {};
  const newNonEmpty = [];
  const newEmpty = [];
  let reusedBlobs = 0;

  const sortedShas = Array.from(uniqueBlobs.keys()).sort();
  for (const sha of sortedShas) {
    const size = uniqueBlobs.get(sha);
    const prev = existingBlobLocations[sha];
    if (prev && prev.size === size) {
      blobLocations[sha] = { ...prev };
      reusedBlobs++;
    } else if (size === 0) {
      newEmpty.push(sha);
    } else {
      if (size > maxPackBytes) {
        throw new Error(`单个文件超过 pack 大小上限（${sha.slice(0, 12)}…: ${size} > ${maxPackBytes}）`);
      }
      const srcPath = sourceFileBySha.get(sha);
      if (!srcPath || !existsSync(srcPath)) {
        throw new Error(`打包 mac-pack 缺少源文件: ${sha}`);
      }
      newNonEmpty.push({ sha, size, srcPath });
    }
  }

  const packFiles = [];
  let packedBytes = 0;
  let packIndex = 0;
  let currentPack = null;
  let currentFd = null;
  const copyBuf = Buffer.allocUnsafe(4 * 1024 * 1024);

  const closeCurrentPack = () => {
    if (currentFd !== null) {
      closeSync(currentFd);
      currentFd = null;
    }
    if (currentPack) {
      packFiles.push(currentPack);
      currentPack = null;
    }
  };

  const openNextPack = () => {
    closeCurrentPack();
    packIndex++;
    const name = `mac-pack-${version}-${packIndex}.bin`;
    const filePath = join(outDir, name);
    currentFd = openSync(filePath, 'w');
    currentPack = { name, path: filePath, size: 0, blobCount: 0 };
  };

  try {
    for (const blob of newNonEmpty) {
      if (!currentPack || (currentPack.size > 0 && currentPack.size + blob.size > maxPackBytes)) {
        openNextPack();
      }

      const startOffset = currentPack.size;
      const inFd = openSync(blob.srcPath, 'r');
      let written = 0;
      try {
        while (true) {
          const bytesRead = readSync(inFd, copyBuf, 0, copyBuf.length, null);
          if (bytesRead <= 0) break;
          let off = 0;
          while (off < bytesRead) {
            off += writeSync(currentFd, copyBuf, off, bytesRead - off);
          }
          written += bytesRead;
        }
      } finally {
        closeSync(inFd);
      }

      if (written !== blob.size) {
        throw new Error(`写入 pack 时文件大小变化: ${blob.srcPath}（期望 ${blob.size}，实际 ${written}）`);
      }

      blobLocations[blob.sha] = {
        tag,
        asset: currentPack.name,
        offset: startOffset,
        size: blob.size,
      };
      currentPack.size += blob.size;
      currentPack.blobCount += 1;
      packedBytes += blob.size;
    }
  } finally {
    closeCurrentPack();
  }

  // 0 字节文件不单独生成空的 .bin 附件（GitHub 不允许上传 0 字节资产），客户端直接按空文件校验生成
  const emptyAssetName = packFiles[0]?.name || 'latest-mac.json';
  for (const sha of newEmpty) {
    blobLocations[sha] = {
      tag,
      asset: emptyAssetName,
      offset: 0,
      size: 0,
    };
  }

  return {
    blobLocations,
    packFiles,
    newBlobs: newNonEmpty.length + newEmpty.length,
    reusedBlobs,
    packedBytes,
  };
}

/**
 * 校验待上传附件均位于 stagingDir 根目录且文件名受控（不含 #、空格或路径分隔符），
 * 返回供 gh 在 stagingDir 下直接使用的文件名列表。
 */
export function validateStagingAssets(stagingDir, assetPaths) {
  const resolvedRoot = resolve(stagingDir);
  const names = [];
  for (const filePath of assetPaths || []) {
    const abs = resolve(filePath);
    if (dirname(abs) !== resolvedRoot) {
      throw new Error(`待上传附件必须位于暂存目录内: ${filePath}`);
    }
    const name = basename(abs);
    if (!SAFE_ASSET_NAME_RE.test(name)) {
      throw new Error(`待上传附件文件名包含不允许的字符（如空格或 #）: ${name}`);
    }
    names.push(name);
  }
  return names;
}

/**
 * 构造原子化 GitHub Release 发布计划：
 * 1. 已存在且非 draft 的同名 tag 一律拒绝（禁止覆盖已公开 Release）
 * 2. 新建草稿（--draft --target <headSha>）或复用已有草稿
 * 3. 上传所有附件（以 stagingDir 为 cwd，仅传受控文件名）
 * 4. 全部上传成功后才公开（--draft=false，stable 加 --latest，beta 加 --prerelease）
 */
export function buildGithubReleasePlan({
  repo,
  tag,
  channel,
  notesFileName,
  targetCommit,
  existingRelease,
  assetFilenames,
}) {
  if (existingRelease?.exists && !existingRelease.isDraft) {
    throw new Error(`GitHub Release ${tag} 已公开发布，禁止覆盖；请先递增版本号后重试`);
  }
  if (!FULL_SHA_RE.test(String(targetCommit || ''))) {
    throw new Error(`发布目标提交哈希无效: ${targetCommit}`);
  }
  if (!SAFE_ASSET_NAME_RE.test(String(notesFileName || ''))) {
    throw new Error(`更新说明文件名不合法: ${notesFileName}`);
  }
  if (!Array.isArray(assetFilenames) || assetFilenames.length === 0) {
    throw new Error('缺少待上传的 Release 附件');
  }
  for (const name of assetFilenames) {
    if (!SAFE_ASSET_NAME_RE.test(name)) {
      throw new Error(`待上传附件文件名不合法: ${name}`);
    }
  }

  const prepareArgs = existingRelease?.exists
    ? [
        'release',
        'edit',
        tag,
        '--repo',
        repo,
        '--draft',
        '--target',
        targetCommit,
        '--title',
        `Triumvir ${tag}`,
        '--notes-file',
        notesFileName,
        ...(channel === 'beta' ? ['--prerelease'] : ['--prerelease=false']),
      ]
    : [
        'release',
        'create',
        tag,
        '--repo',
        repo,
        '--draft',
        '--target',
        targetCommit,
        '--title',
        `Triumvir ${tag}`,
        '--notes-file',
        notesFileName,
        ...(channel === 'beta' ? ['--prerelease'] : []),
      ];

  const uploadArgs = ['release', 'upload', tag, '--repo', repo, '--clobber', ...assetFilenames];

  const publishArgs = [
    'release',
    'edit',
    tag,
    '--repo',
    repo,
    '--draft=false',
    '--title',
    `Triumvir ${tag}`,
    '--notes-file',
    notesFileName,
    ...(channel === 'beta' ? ['--prerelease', '--latest=false'] : ['--prerelease=false', '--latest']),
  ];

  return { prepareArgs, uploadArgs, publishArgs };
}

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
}

function capture(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', ...opts }).trim();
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

function ensureGhAuthenticated() {
  try {
    execFileSync('gh', ['auth', 'status'], { cwd: ROOT, stdio: 'ignore' });
  } catch {
    throw new Error('未安装 gh CLI 或尚未登录，请先运行 `gh auth login`');
  }
}

function checkGitPublishState({ dryRun }) {
  let porcelain = '';
  let headSha = '';
  let remoteBranches = '';
  try {
    porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
    headSha = capture('git', ['rev-parse', 'HEAD']);
    remoteBranches = execFileSync('git', ['branch', '-r', '--contains', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  } catch (err) {
    if (dryRun) {
      console.warn(`⚠ [--dry-run] 检查 Git 状态失败：${err instanceof Error ? err.message : err}`);
      return { headSha };
    }
    throw new Error(`无法检查 Git 发布状态：${err instanceof Error ? err.message : err}`);
  }

  const check = validateGitPublishState({ porcelain, headSha, remoteBranches });
  if (!check.ok) {
    const detail = check.errors.join('；');
    if (dryRun) {
      console.warn(`⚠ [--dry-run] Git 状态提示：${detail}`);
    } else {
      throw new Error(detail);
    }
  }
  return { headSha: check.headSha };
}

async function fetchGithubJson(url) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'Triumvir-Release',
  };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`请求 ${url} 失败（HTTP ${res.status}）`);
  }
  return await res.json();
}

async function fetchGithubReleases(repo, { dryRun }) {
  try {
    return await fetchPaginatedGithubReleases((page, perPage) => {
      const out = capture('gh', ['api', `repos/${repo}/releases?per_page=${perPage}&page=${page}`]);
      const parsed = JSON.parse(out);
      if (!Array.isArray(parsed)) {
        throw new Error('gh api 返回的 releases 不是数组');
      }
      return parsed;
    });
  } catch {
    // 回退到公开 GitHub API（--dry-run 或未登录 gh 时同样可用）
  }

  try {
    return await fetchPaginatedGithubReleases(async (page, perPage) => {
      const data = await fetchGithubJson(
        `https://api.github.com/repos/${repo}/releases?per_page=${perPage}&page=${page}`,
      );
      return Array.isArray(data) ? data : [];
    });
  } catch (err) {
    if (dryRun) {
      console.warn(
        `⚠ [--dry-run] 无法拉取已有 GitHub Releases（按首次发布处理）：${err instanceof Error ? err.message : err}`,
      );
      return [];
    }
    throw err;
  }
}

async function fetchGithubReleaseHistory(repo, { dryRun, needMacBlobs }) {
  const rawReleases = await fetchGithubReleases(repo, { dryRun });
  const releases = rawReleases.filter((r) => r && !r.draft && typeof r.tag_name === 'string');

  const validAssetSizesByTag = new Map();
  for (const r of releases) {
    const map = new Map();
    for (const a of r.assets || []) {
      if (a && typeof a.name === 'string' && typeof a.size === 'number') {
        map.set(a.name, a.size);
      }
    }
    validAssetSizesByTag.set(r.tag_name, map);
  }

  // 按 semver 从新到旧排序，优先使用最新 Release 的 commit 和 blobLocations
  const sortedReleases = [...releases].sort((a, b) => compareSemver(b.tag_name, a.tag_name));
  const macManifests = [];
  const recentManifests = [];

  for (const r of sortedReleases) {
    const macAsset = (r.assets || []).find((a) => a?.name === 'latest-mac.json' && a.browser_download_url);
    if (macAsset && (needMacBlobs || recentManifests.length === 0)) {
      try {
        const manifest = await fetchGithubJson(macAsset.browser_download_url);
        if (manifest) {
          macManifests.push({ tag: r.tag_name, manifest });
          if (recentManifests.length < 2) recentManifests.push(manifest);
        }
      } catch (err) {
        console.warn(`⚠ 读取 ${r.tag_name} 的 latest-mac.json 失败：${err instanceof Error ? err.message : err}`);
      }
    }
    if (recentManifests.length === 0) {
      const winAsset = (r.assets || []).find((a) => a?.name === 'latest-win.json' && a.browser_download_url);
      if (winAsset) {
        try {
          const manifest = await fetchGithubJson(winAsset.browser_download_url);
          if (manifest) recentManifests.push(manifest);
        } catch {
          // 忽略
        }
      }
    }
  }

  const existingBlobLocations = mergeExistingBlobLocations(macManifests, validAssetSizesByTag);
  return { releases, existingBlobLocations, recentManifests };
}

async function scanMacApp(appDir) {
  const entries = [];
  const sourceFileBySha = new Map();
  let fullBytes = 0;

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
        if (!sourceFileBySha.has(sha256)) {
          sourceFileBySha.set(sha256, fullPath);
        }
      }
    }
  }

  await walk(appDir, '');
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    files: Object.fromEntries(entries),
    sourceFileBySha,
    fullBytes,
  };
}

function storeLocalMacBlobs(files, sourceFileBySha, blobsDir) {
  mkdirSync(blobsDir, { recursive: true });
  let newBlobs = 0;
  let reusedBlobs = 0;
  const seen = new Set();

  for (const entry of Object.values(files)) {
    if (entry.type === 'symlink' || seen.has(entry.sha256)) continue;
    seen.add(entry.sha256);
    const blobPath = join(blobsDir, entry.sha256);
    if (existsSync(blobPath) && statSync(blobPath).size === entry.size) {
      reusedBlobs++;
    } else {
      const srcPath = sourceFileBySha.get(entry.sha256);
      const tmpBlob = `${blobPath}.tmp.${process.pid}`;
      copyFileSync(srcPath, tmpBlob);
      renameSync(tmpBlob, blobPath);
      newBlobs++;
    }
  }

  return { newBlobs, reusedBlobs };
}

function unregisterFromLaunchServices(appPath) {
  if (!existsSync(LSREGISTER)) return;
  try {
    execFileSync(LSREGISTER, ['-u', appPath], { stdio: 'ignore' });
  } catch {
    // 非致命
  }
}

async function releaseMac({
  version,
  releasedAt,
  notes,
  commit,
  outDir,
  github,
  tag,
  existingBlobLocations,
  skipNotarize = false,
}) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS 发布必须在 macOS 本机运行');
  }

  const signIdentity = findMacSignIdentity();
  const ebNoSign = getElectronBuilderNoSignConfig();
  const skipNotarizeEffective = shouldSkipNotarize(skipNotarize);

  console.log(`\n▸ [macOS] 类型检查与构建 (${version})`);
  run('npm', ['run', '--silent', 'typecheck']);
  run('npm', ['run', 'build']);

  const distDir = join(ROOT, 'dist');
  rmSync(distDir, { recursive: true, force: true });

  console.log(`▸ [macOS] electron-builder --mac dir (${version}，仅打包不签名)`);
  run('npx', ['electron-builder', '--mac', 'dir', `-c.extraMetadata.version=${version}`, ...ebNoSign.args], {
    env: ebNoSign.env,
  });

  const builtApp = join(distDir, 'mac-arm64', 'Triumvir.app');
  if (!existsSync(builtApp)) {
    throw new Error(`未找到打包结果: ${builtApp}`);
  }

  if (signIdentity) {
    console.log(`▸ [macOS] Developer ID 签名与严格校验 (${signIdentity.name} / ${signIdentity.hash})`);
    await signAppWithDeveloperId(builtApp, signIdentity.hash);

    if (skipNotarizeEffective) {
      console.log('▸ [macOS] 跳过 .app 公证（TRIUMVIR_SKIP_NOTARIZE / --skip-notarize）');
    } else {
      console.log(`▸ [macOS] 公证并装订 .app 票据（profile=${getNotaryProfile()}）`);
      notarizeAndStapleApp(builtApp);
    }
  } else {
    console.log('▸ [macOS] 未检测到 Developer ID，执行 ad-hoc 签名并校验');
    adHocSignApp(builtApp);
  }

  // 在公证并装订票据完成后才扫描 manifest 与打包 blobs，保证增量更新产物与最终发布的 .app 逐字节一致
  console.log(github ? '▸ [macOS] 生成文件清单与增量 pack' : '▸ [macOS] 生成文件清单与去重 blobs');
  const { files, sourceFileBySha, fullBytes } = await scanMacApp(builtApp);

  let blobsDir = null;
  let newBlobs = 0;
  let reusedBlobs = 0;
  let blobLocations;
  let packFiles = [];
  let packedBytes = 0;

  if (github) {
    const packed = packMacBlobs({
      files,
      sourceFileBySha,
      existingBlobLocations,
      version,
      tag,
      outDir,
    });
    blobLocations = packed.blobLocations;
    packFiles = packed.packFiles;
    newBlobs = packed.newBlobs;
    reusedBlobs = packed.reusedBlobs;
    packedBytes = packed.packedBytes;
  } else {
    blobsDir = join(outDir, 'mac-blobs');
    const stored = storeLocalMacBlobs(files, sourceFileBySha, blobsDir);
    newBlobs = stored.newBlobs;
    reusedBlobs = stored.reusedBlobs;
  }

  console.log('▸ [macOS] 生成完整 DMG（供首次安装使用）');
  run(
    'npx',
    [
      'electron-builder',
      '--mac',
      'dmg',
      `--prepackaged=${builtApp}`,
      `-c.extraMetadata.version=${version}`,
      ...ebNoSign.args,
    ],
    { env: ebNoSign.env },
  );

  const dmgCandidates = readdirSync(distDir).filter((f) => f.endsWith('.dmg'));
  if (dmgCandidates.length === 0) {
    throw new Error(`未在 ${distDir} 找到生成的 .dmg 文件`);
  }
  const srcDmg = join(distDir, dmgCandidates[0]);

  if (signIdentity) {
    console.log(
      skipNotarizeEffective
        ? '▸ [macOS] 签名 DMG（已跳过公证）'
        : `▸ [macOS] 签名、公证、装订并校验 DMG（profile=${getNotaryProfile()}）`,
    );
    await signAndNotarizeDmg(srcDmg, {
      identity: signIdentity.hash,
      skipNotarize: skipNotarizeEffective,
    });
  }

  const dmgName = `Triumvir-${version}-arm64.dmg`;
  const outDmg = join(outDir, dmgName);
  const tmpDmg = `${outDmg}.tmp.${process.pid}`;
  copyFileSync(srcDmg, tmpDmg);
  renameSync(tmpDmg, outDmg);
  const dmgSha256 = await sha256File(outDmg);
  const dmgSize = statSync(outDmg).size;

  const manifestPath = join(outDir, 'latest-mac.json');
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
    ...(blobLocations ? { blobLocations } : {}),
  };
  writeJsonAtomic(manifestPath, manifest);

  // 注销构建目录的 .app 并清理 dist/，避免污染 /Applications 与 LaunchServices
  unregisterFromLaunchServices(builtApp);
  rmSync(distDir, { recursive: true, force: true });

  const assets = [manifestPath, outDmg, ...packFiles.map((p) => p.path)];

  return {
    manifestPath,
    dmgPath: outDmg,
    blobsDir,
    packFiles,
    packedBytes,
    assets,
    fileCount: Object.keys(files).length,
    newBlobs,
    reusedBlobs,
    fullBytes,
    dmgSize,
  };
}

async function releaseWin({ channel, version, releasedAt, notes, commit, outDir, github, repo, tag }) {
  console.log(`\n▸ [Windows] 调用 scripts/test-win.sh 远程打包 (${version})`);
  const winDir = process.env.WIN_DIR || 'D:\\triumvir';
  const winName = winDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'triumvir';
  const winDistOut = join(ROOT, '.win-test', winName, 'dist');
  const publishUrl = github
    ? `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
    : `http://127.0.0.1:47900/${channel}`;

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

  for (const fname of [exeName, blockmapName].filter(Boolean)) {
    copyFileSync(join(winDistOut, fname), join(outDir, fname));
  }

  const targetYmlName = channel === 'beta' ? 'beta.yml' : 'latest.yml';
  const sourceYml =
    ymlCandidates.find((f) => f === targetYmlName) ||
    ymlCandidates.find((f) => f === 'latest.yml') ||
    ymlCandidates[0];
  if (!sourceYml) {
    throw new Error(`Windows 产物中缺少 yml 清单 (${winDistOut})`);
  }

  const ymlPaths = [];
  if (github) {
    // GitHub Release 同时产出 latest.yml 和 beta.yml（内容相同；stable 也传 beta.yml，使 beta 通道可升到更新的 stable）
    for (const ymlName of ['latest.yml', 'beta.yml']) {
      const dest = join(outDir, ymlName);
      copyFileSync(join(winDistOut, sourceYml), dest);
      ymlPaths.push(dest);
    }
  } else {
    const outYmlPath = join(outDir, targetYmlName);
    copyFileSync(join(winDistOut, sourceYml), outYmlPath);
    ymlPaths.push(outYmlPath);
  }

  const exePath = join(outDir, exeName);
  const blockmapPath = blockmapName ? join(outDir, blockmapName) : null;
  const exeSha256 = await sha256File(exePath);
  const exeSize = statSync(exePath).size;

  const manifestPath = join(outDir, 'latest-win.json');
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

  const assets = [manifestPath, ...ymlPaths, exePath, ...(blockmapPath ? [blockmapPath] : [])];

  return {
    manifestPath,
    ymlPath: ymlPaths[0],
    ymlPaths,
    exePath,
    blockmapPath,
    exeSize,
    assets,
  };
}

function inspectGithubRelease(repo, tag) {
  try {
    const out = execFileSync(
      'gh',
      ['release', 'view', tag, '--repo', repo, '--json', 'isDraft,tagName,targetCommitish'],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    const parsed = JSON.parse(out);
    return {
      exists: true,
      isDraft: Boolean(parsed.isDraft),
      targetCommitish: typeof parsed.targetCommitish === 'string' ? parsed.targetCommitish : undefined,
    };
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '') : '';
    const msg = err instanceof Error ? err.message : String(err);
    const combined = `${msg}\n${stderr}`;
    if (/release not found|not found|HTTP 404/i.test(combined)) {
      return { exists: false, isDraft: false };
    }
    throw new Error(`查询 GitHub Release ${tag} 状态失败：${stderr.trim() || msg}`);
  }
}

function publishToGithub({ repo, tag, channel, notes, targetCommit, stagingDir, assetPaths }) {
  const notesFileName = '.release-notes.md';
  writeFileSync(join(stagingDir, notesFileName), notes + '\n', 'utf8');

  const assetFilenames = validateStagingAssets(stagingDir, assetPaths);
  const existingRelease = inspectGithubRelease(repo, tag);
  const plan = buildGithubReleasePlan({
    repo,
    tag,
    channel,
    notesFileName,
    targetCommit,
    existingRelease,
    assetFilenames,
  });

  console.log(`\n▸ [GitHub] ${existingRelease.exists ? '复用草稿' : '创建草稿'} Release ${tag} (${repo}, target=${targetCommit.slice(0, 10)})`);
  run('gh', plan.prepareArgs, { cwd: stagingDir });

  try {
    console.log(`▸ [GitHub] 上传 ${assetFilenames.length} 个附件到草稿 Release（cwd=${stagingDir}）`);
    run('gh', plan.uploadArgs, { cwd: stagingDir });

    console.log(`▸ [GitHub] 附件全部上传完成，公开 Release ${tag}`);
    run('gh', plan.publishArgs, { cwd: stagingDir });
  } catch (err) {
    console.error(
      `✗ 上传或公开失败：草稿 Release ${tag} 仍保持未公开状态（不会影响线上用户）。修复问题后可重新运行继续补传，或手动删除草稿。`,
    );
    throw err;
  }
}

async function main() {
  const { channel, platform, notes: explicitNotes, github, dryRun, repo, skipNotarize } = parseArgs(
    process.argv.slice(2),
  );
  const releaseDir = resolve(process.env.TRIUMVIR_RELEASE_DIR?.trim() || join(homedir(), 'TriumvirReleases'));

  let commit = '';
  if (github) {
    if (!dryRun) {
      ensureGhAuthenticated();
    }
    const gitState = checkGitPublishState({ dryRun });
    commit = gitState.headSha;
  } else {
    try {
      commit = capture('git', ['rev-parse', 'HEAD']);
    } catch {
      commit = '';
    }
  }

  const pkgPath = join(ROOT, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

  let latestPublished;
  let prevManifests = [];
  let existingBlobLocations = {};

  if (github) {
    console.log(`▸ [GitHub] 读取仓库 ${repo} 的已有 Releases`);
    const history = await fetchGithubReleaseHistory(repo, {
      dryRun,
      needMacBlobs: platform === 'mac' || platform === 'all',
    });
    latestPublished = selectPublishedVersionFromReleases(history.releases, channel);
    prevManifests = history.recentManifests;
    existingBlobLocations = history.existingBlobLocations;
    console.log(
      `  已有 ${history.releases.length} 个 Release，当前通道最新: ${latestPublished || '无'}，可复用 mac blobs: ${Object.keys(existingBlobLocations).length}`,
    );
  } else {
    const channelDir = join(releaseDir, channel);
    mkdirSync(channelDir, { recursive: true });
    const prevMac = readJsonIfExists(join(channelDir, 'latest-mac.json'));
    const prevWin = readJsonIfExists(join(channelDir, 'latest-win.json'));
    const publishedCandidates = [
      ...(platform === 'mac' || platform === 'all' ? [prevMac?.version] : []),
      ...(platform === 'win' || platform === 'all' ? [prevWin?.version] : []),
    ].filter(Boolean);
    publishedCandidates.sort(compareSemver);
    latestPublished = publishedCandidates[publishedCandidates.length - 1];
    prevManifests = [prevMac, prevWin].filter(Boolean);
  }

  const derived = deriveReleaseVersion({
    pkgVersion: pkg.version,
    channel,
    publishedVersion: latestPublished,
  });
  const tag = `v${derived.version}`;

  // 正式发布前先检查目标 tag 是否已公开发布，避免耗时构建后才失败
  if (github && !dryRun) {
    const existing = inspectGithubRelease(repo, tag);
    if (existing.exists && !existing.isDraft) {
      throw new Error(`GitHub Release ${tag} 已公开发布，禁止覆盖；请先递增版本号后重试`);
    }
  }

  if (derived.writeBackPkgVersion) {
    if (dryRun) {
      console.log(`▸ [--dry-run] stable 版本号冲突，正式发布时将递增并写回 package.json: ${derived.version}`);
    } else if (github) {
      throw new Error(
        `package.json 版本（${pkg.version}）不高于 GitHub 已发布版本（${latestPublished}），请先将 package.json 更新至 ${derived.version}、提交并推送后再发布到 GitHub`,
      );
    } else {
      pkg.version = derived.writeBackPkgVersion;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      console.log(`▸ stable 版本号与已发布版本冲突，已自动递增并写回 package.json: ${derived.version}`);
    }
  }

  const notes = collectNotes(explicitNotes, prevManifests);
  const releasedAt = Date.now();
  const outDir = github ? join(releaseDir, 'github-staging', tag) : join(releaseDir, channel);
  if (github) {
    rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });

  let macResult = null;
  let winResult = null;

  if (platform === 'mac' || platform === 'all') {
    macResult = await releaseMac({
      version: derived.version,
      releasedAt,
      notes,
      commit,
      outDir,
      github,
      tag,
      existingBlobLocations,
      skipNotarize,
    });
  }
  if (platform === 'win' || platform === 'all') {
    winResult = await releaseWin({
      channel,
      version: derived.version,
      releasedAt,
      notes,
      commit,
      outDir,
      github,
      repo,
      tag,
    });
  }

  if (github) {
    const assetPaths = [...(macResult?.assets || []), ...(winResult?.assets || [])];
    const assetFilenames = validateStagingAssets(outDir, assetPaths);

    if (dryRun) {
      console.log('\n✓ [--dry-run] GitHub Release 产物已生成（未执行 gh 写操作）');
      console.log(`  目标仓库: ${repo}`);
      console.log(`  Release Tag: ${tag} (${channel === 'beta' ? 'prerelease' : 'latest'})`);
      console.log(`  暂存目录: ${outDir}`);
      console.log('  将上传的附件清单:');
      for (const name of assetFilenames) {
        const mb = (statSync(join(outDir, name)).size / 1024 / 1024).toFixed(2);
        console.log(`    - ${name} (${mb} MB)`);
      }
      if (macResult) {
        console.log(
          `  mac Blobs: 共 ${macResult.fileCount} 项，新增 ${macResult.newBlobs} / 复用 ${macResult.reusedBlobs}，pack 数 ${macResult.packFiles.length}（${(macResult.packedBytes / 1024 / 1024).toFixed(1)} MB）`,
        );
      }
      return;
    }

    publishToGithub({
      repo,
      tag,
      channel,
      notes,
      targetCommit: commit,
      stagingDir: outDir,
      assetPaths,
    });

    console.log('\n✓ GitHub 发布完成');
    console.log(`  Release: https://github.com/${repo}/releases/tag/${tag}`);
    console.log(`  发布版本: ${derived.version} (${channel})`);
    console.log(`  目标提交: ${commit}`);
    console.log(`  暂存目录: ${outDir}`);
    if (macResult) {
      console.log(
        `  mac Blobs: 共 ${macResult.fileCount} 项，新增 ${macResult.newBlobs} / 复用 ${macResult.reusedBlobs}，pack 数 ${macResult.packFiles.length}`,
      );
    }
    return;
  }

  console.log('\n✓ 发布完成');
  console.log(`  发布目录: ${releaseDir}`);
  console.log(`  通道目录: ${outDir}`);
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

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('✗ 发布失败:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
