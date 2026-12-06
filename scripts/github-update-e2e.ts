/**
 * GitHub Releases 应用内更新端到端验证脚本（只读：绝不创建或修改任何 Release）。
 *
 * 运行方式：
 *   npm run e2e:update -- --platform mac --from /Applications/Triumvir.app [--channel beta|stable] [--source <来源>] [--keep]
 *   npm run e2e:update -- --platform win [--channel beta|stable] [--source <来源>] [--keep]
 *
 * - mac：走应用里真实的代码路径（UpdateSourceClient 选 Release → latest-mac.json → scan/diff →
 *   applyMacDeltaUpdate 从 pack 用 Range 取 blob 并暂存），暂存到临时目录（不动 /Applications、不重启），
 *   再重新扫描暂存结果与清单逐文件比对。
 * - win：按 winUpdater 相同逻辑解析 tag 与 feedUrl，下载 beta.yml / latest.yml，完整下载安装包并校验
 *   size 与 sha512（base64，与 electron-updater 一致），再与 latest-win.json 核对。
 *
 * 环境变量（测试注入，对齐 source.ts 的 FetchOptions）：
 *   TRIUMVIR_GITHUB_API_BASE   覆盖 https://api.github.com
 *   TRIUMVIR_GITHUB_WEB_BASE   覆盖 https://github.com
 *   GITHUB_TOKEN               可选，提高 API 限额
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UpdateChannel } from '@shared/types';
import { applyMacDeltaUpdate, computeMacUpdatePlan } from '../src/main/update/macUpdater';
import {
  scanAppManifest,
  sha256File,
  type MacFileEntry,
  type MacLatestManifest,
  type WinLatestManifest,
} from '../src/main/update/manifest';
import { compareSemver } from '../src/main/update/semver';
import {
  DEFAULT_GITHUB_SOURCE,
  formatSourceLabel,
  resolveSourceBase,
  UpdateSourceClient,
  type FetchOptions,
} from '../src/main/update/source';
import { WinUpdaterDriver } from '../src/main/update/winUpdater';

export class E2eError extends Error {}

export interface E2eArgs {
  source: string;
  channel: UpdateChannel;
  platform: 'mac' | 'win';
  from?: string;
  keep: boolean;
}

export interface E2eEnv {
  /** 日志输出（默认 console.log） */
  log?: (line: string) => void;
  /** 环境变量（默认 process.env），读取 TRIUMVIR_GITHUB_API_BASE / TRIUMVIR_GITHUB_WEB_BASE */
  env?: NodeJS.ProcessEnv;
  /** 额外 FetchOptions（测试可缩短超时/重试） */
  fetchOptions?: FetchOptions;
}

const USAGE = `用法：
  npm run e2e:update -- --platform mac --from <旧版 Triumvir.app> [--channel beta|stable] [--source <来源>] [--keep]
  npm run e2e:update -- --platform win [--channel beta|stable] [--source <来源>] [--keep]`;

export function parseE2eArgs(argv: string[]): E2eArgs {
  const args: E2eArgs = { source: '', channel: 'beta', platform: process.platform === 'win32' ? 'win' : 'mac', keep: false };
  let platformGiven = false;
  const takeValue = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new E2eError(`参数 ${flag} 缺少取值\n${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--source':
        args.source = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : '';
        break;
      case '--channel': {
        const v = takeValue(i, a);
        i++;
        if (v !== 'beta' && v !== 'stable') throw new E2eError(`--channel 只能是 stable 或 beta（收到 ${v}）`);
        args.channel = v;
        break;
      }
      case '--platform': {
        const v = takeValue(i, a);
        i++;
        if (v !== 'mac' && v !== 'win') throw new E2eError(`--platform 只能是 mac 或 win（收到 ${v}）`);
        args.platform = v;
        platformGiven = true;
        break;
      }
      case '--from':
        args.from = takeValue(i, a);
        i++;
        break;
      case '--keep':
        args.keep = true;
        break;
      case '-h':
      case '--help':
        throw new E2eError(USAGE);
      default:
        throw new E2eError(`未知参数：${a}\n${USAGE}`);
    }
  }
  if (!platformGiven && process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new E2eError(`请用 --platform 指定 mac 或 win\n${USAGE}`);
  }
  if (args.platform === 'mac' && !args.from) {
    throw new E2eError(`mac 模式需要 --from <旧版 Triumvir.app 目录>\n${USAGE}`);
  }
  return args;
}

function fetchOptionsFromEnv(env: NodeJS.ProcessEnv, extra?: FetchOptions): FetchOptions {
  const opts: FetchOptions = { ...extra };
  const api = env.TRIUMVIR_GITHUB_API_BASE?.trim();
  const web = env.TRIUMVIR_GITHUB_WEB_BASE?.trim();
  if (api) opts.githubApiBaseUrl = api;
  if (web) opts.githubWebBaseUrl = web;
  return opts;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** 读取 .app 的 CFBundleShortVersionString（先按 XML 解析，失败时用 plutil） */
export function readMacAppVersion(appDir: string): string | null {
  const plist = join(appDir, 'Contents', 'Info.plist');
  if (!existsSync(plist)) return null;
  const text = readFileSync(plist, 'utf8');
  const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
  if (m) return m[1].trim();
  try {
    return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** 逐文件比对扫描结果与清单（sha256 / size / mode / symlink），返回中文差异描述 */
export function compareFilesToManifest(
  actual: Record<string, MacFileEntry>,
  expected: Record<string, MacFileEntry>,
): string[] {
  const problems: string[] = [];
  for (const [path, exp] of Object.entries(expected)) {
    const act = actual[path];
    if (!act) {
      problems.push(`缺少文件：${path}`);
      continue;
    }
    const expSym = exp.type === 'symlink';
    const actSym = act.type === 'symlink';
    if (expSym !== actSym) {
      problems.push(`类型不一致：${path}（清单为${expSym ? '符号链接' : '普通文件'}，实际为${actSym ? '符号链接' : '普通文件'}）`);
      continue;
    }
    if (expSym) {
      if (act.target !== exp.target) problems.push(`符号链接目标不一致：${path}（期望 ${exp.target}，实际 ${act.target}）`);
      continue;
    }
    if (act.size !== exp.size) problems.push(`大小不一致：${path}（期望 ${exp.size}，实际 ${act.size}）`);
    if (act.sha256 !== exp.sha256) problems.push(`SHA-256 不一致：${path}`);
    if ((act.mode & 0o777) !== (exp.mode & 0o777)) {
      problems.push(`权限不一致：${path}（期望 ${(exp.mode & 0o777).toString(8)}，实际 ${(act.mode & 0o777).toString(8)}）`);
    }
  }
  for (const path of Object.keys(actual)) {
    if (!(path in expected)) problems.push(`多出文件：${path}`);
  }
  return problems;
}

interface FetchStats {
  total: number;
  rangeRequests: number;
  rangeBytes: number;
}

/** 临时包裹全局 fetch，统计请求数与 Range 请求（含重试） */
async function withFetchStats<T>(fn: (stats: FetchStats) => Promise<T>): Promise<T> {
  const stats: FetchStats = { total: 0, rangeRequests: 0, rangeBytes: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    stats.total++;
    const range = new Headers(init?.headers).get('range');
    if (range) {
      stats.rangeRequests++;
      const m = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
      if (m) stats.rangeBytes += Number(m[2]) - Number(m[1]) + 1;
    }
    return original(input, init);
  }) as typeof fetch;
  try {
    return await fn(stats);
  } finally {
    globalThis.fetch = original;
  }
}

function explainSourceError(err: unknown, source: string): E2eError {
  const msg = err instanceof Error ? err.message : String(err);
  if (/还没有可用/.test(msg)) {
    return new E2eError(
      `${msg}：${formatSourceLabel(source)} 上暂无满足该通道和平台附件要求的 Release。请先发布一个版本（beta 通道需 prerelease 或正式版，且带本平台的清单附件）后再运行本脚本。`,
    );
  }
  return new E2eError(msg);
}

export interface MacE2eResult {
  tag: string | null;
  fromVersion: string | null;
  toVersion: string;
  downloadBytes: number;
  fullBytes: number;
  rangeRequests: number;
  fileCount: number;
  stagedAppPath: string;
}

export async function runMacE2e(args: E2eArgs, workDir: string, envOpts: E2eEnv = {}): Promise<MacE2eResult> {
  const log = envOpts.log ?? console.log;
  const fromApp = resolve(args.from ?? '');
  if (!existsSync(join(fromApp, 'Contents'))) {
    throw new E2eError(`--from 不是有效的 .app 目录（缺少 Contents）：${fromApp}`);
  }
  const source = args.source;
  const client = new UpdateSourceClient(source, fetchOptionsFromEnv(envOpts.env ?? process.env, envOpts.fetchOptions));
  const isGithub = resolveSourceBase(source).kind === 'github';
  log(`▸ 来源：${formatSourceLabel(source)}　通道：${args.channel}　平台：mac`);

  return withFetchStats(async (stats) => {
    let tag: string | null = null;
    let manifest: MacLatestManifest;
    try {
      // 与 service.checkMac 一致：readJson(`${channel}/latest-mac.json`)；GitHub 源先显式解析 tag 便于输出（结果有缓存，同一个 tag）
      if (isGithub) tag = await client.resolveGithubTag(args.channel, 'latest-mac.json');
      manifest = await client.readJson<MacLatestManifest>(`${args.channel}/latest-mac.json`);
    } catch (err) {
      throw explainSourceError(err, source);
    }
    if (!manifest?.version || !manifest.files || typeof manifest.files !== 'object') {
      throw new E2eError('latest-mac.json 缺少版本号或文件列表');
    }
    if (tag && tag !== `v${manifest.version}`) {
      throw new E2eError(`Release tag ${tag} 与 latest-mac.json 版本 ${manifest.version} 不一致`);
    }
    const fromVersion = readMacAppVersion(fromApp);
    log(`▸ 选中 Release：${tag ?? '（非 GitHub 来源）'}`);
    log(`▸ 版本：${fromVersion ?? '未知'} → ${manifest.version}`);
    if (fromVersion && compareSemver(manifest.version, fromVersion) <= 0) {
      log(`  ⚠ 目标版本不比旧版新，应用内不会提示更新；仍继续验证暂存流程`);
    }

    const { diff } = await computeMacUpdatePlan(fromApp, manifest);
    log(
      `▸ 差异：新增 ${diff.added.length}、修改 ${diff.modified.length}、仅权限 ${diff.chmodOnly.length}、删除 ${diff.removed.length}；需下载 blob ${diff.blobsToDownload.length} 个`,
    );

    const stagedAppPath = join(workDir, 'staged', 'Triumvir.app');
    const blobsDir = join(workDir, 'blobs');
    const fetchesBefore = stats.total;
    await applyMacDeltaUpdate({
      currentAppPath: fromApp,
      stagedAppPath,
      blobsDir,
      channel: args.channel,
      manifest,
      diff,
      source: client,
      // 不重签、不验签：保持暂存结果与清单逐字节可比，也避免对旧版做任何改动
      signApp: async () => {},
      verifyApp: async () => {},
      getAppSignatureInfo: async () => ({ kind: 'adhoc', identifier: 'app.triumvir.desktop' }),
    });
    const fullBytes = manifest.fullBytes ?? 0;
    const pct = fullBytes > 0 ? ` (${((diff.downloadBytes / fullBytes) * 100).toFixed(1)}%)` : '';
    log(`▸ 增量下载：${formatBytes(diff.downloadBytes)} / 完整 ${formatBytes(fullBytes)}${pct}`);
    log(
      `▸ 下载请求：${stats.total - fetchesBefore} 次，其中 Range 请求 ${stats.rangeRequests} 次（共请求 ${formatBytes(stats.rangeBytes)}）`,
    );

    const { files: stagedFiles } = await scanAppManifest(stagedAppPath);
    const problems = compareFilesToManifest(stagedFiles, manifest.files);
    const stagedVersion = readMacAppVersion(stagedAppPath);
    if (stagedVersion && stagedVersion !== manifest.version) {
      problems.push(`暂存应用 Info.plist 版本 ${stagedVersion} 与清单版本 ${manifest.version} 不一致`);
    }
    const fileCount = Object.keys(manifest.files).length;
    if (problems.length > 0) {
      const shown = problems.slice(0, 20).map((p) => `  - ${p}`);
      if (problems.length > 20) shown.push(`  …… 另有 ${problems.length - 20} 处`);
      throw new E2eError(`暂存结果与清单不一致（${problems.length} 处）：\n${shown.join('\n')}`);
    }
    log(`▸ 比对：${fileCount} 个条目的 sha256/size/mode/symlink 全部一致`);
    return {
      tag,
      fromVersion,
      toVersion: manifest.version,
      downloadBytes: diff.downloadBytes,
      fullBytes,
      rangeRequests: stats.rangeRequests,
      fileCount,
      stagedAppPath,
    };
  });
}

export interface WinYmlInfo {
  version: string;
  files: Array<{ url: string; sha512: string; size: number }>;
  path?: string;
  sha512?: string;
}

function unquoteYaml(v: string): string {
  const t = v.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  return t;
}

/** 解析 electron-builder 生成的 latest.yml / beta.yml（只关心 version、files、path、sha512） */
export function parseWinYml(text: string): WinYmlInfo {
  const info: WinYmlInfo = { version: '', files: [] };
  let inFiles = false;
  let cur: Partial<{ url: string; sha512: string; size: number }> | null = null;
  const flush = (): void => {
    if (cur) info.files.push({ url: cur.url ?? '', sha512: cur.sha512 ?? '', size: cur.size ?? NaN });
    cur = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const top = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(raw);
    if (top) {
      flush();
      inFiles = top[1] === 'files';
      const val = unquoteYaml(top[2]);
      if (top[1] === 'version') info.version = val;
      else if (top[1] === 'path') info.path = val;
      else if (top[1] === 'sha512') info.sha512 = val;
      continue;
    }
    if (!inFiles) continue;
    const item = /^\s+-\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(raw);
    const field = item ?? /^\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(raw);
    if (!field) continue;
    if (item) {
      flush();
      cur = {};
    }
    if (!cur) cur = {};
    const val = unquoteYaml(field[2]);
    if (field[1] === 'url') cur.url = val;
    else if (field[1] === 'sha512') cur.sha512 = val;
    else if (field[1] === 'size') cur.size = Number(val);
  }
  flush();
  return info;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new E2eError(`下载失败（HTTP ${res.status}）：${url}`);
  return res.text();
}

async function downloadWithHashes(
  url: string,
  dest: string,
): Promise<{ size: number; sha512: string; sha256: string }> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new E2eError(`下载安装包失败（HTTP ${res.status}）：${url}`);
  const h512 = createHash('sha512');
  const h256 = createHash('sha256');
  let size = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      h512.update(chunk);
      h256.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
    tap,
    createWriteStream(dest),
  );
  return { size, sha512: h512.digest('base64'), sha256: h256.digest('hex') };
}

export interface WinE2eResult {
  tag: string | null;
  feedUrl: string;
  version: string;
  installer: string;
  size: number;
  installerPath: string;
}

export async function runWinE2e(args: E2eArgs, workDir: string, envOpts: E2eEnv = {}): Promise<WinE2eResult> {
  const log = envOpts.log ?? console.log;
  const source = args.source;
  const fetchOptions = fetchOptionsFromEnv(envOpts.env ?? process.env, envOpts.fetchOptions);
  const client = new UpdateSourceClient(source, fetchOptions);
  const driver = new WinUpdaterDriver(join(workDir, 'userData'), fetchOptions);
  const isGithub = resolveSourceBase(source).kind === 'github';
  const ymlName = args.channel === 'beta' ? 'beta.yml' : 'latest.yml';
  log(`▸ 来源：${formatSourceLabel(source)}　通道：${args.channel}　平台：win`);

  try {
    let tag: string | null = null;
    let feedUrl: string;
    try {
      // 与 WinUpdaterDriver.check 相同：GitHub 源按 yml 附件选 tag，再拼 releases/download/<tag>
      if (isGithub) {
        tag = await client.resolveGithubTag(args.channel, ymlName);
        feedUrl = client.githubReleaseDownloadBaseForTag(tag);
      } else {
        feedUrl = await driver.resolveFeedUrl(source, args.channel, client);
      }
    } catch (err) {
      throw explainSourceError(err, source);
    }
    log(`▸ 选中 Release：${tag ?? '（非 GitHub 来源）'}`);
    log(`▸ feedUrl：${feedUrl}`);

    const yml = parseWinYml(await fetchText(`${feedUrl}/${ymlName}`));
    if (!yml.version) throw new E2eError(`${ymlName} 缺少 version`);
    const file = yml.files[0];
    if (!file || !file.url) throw new E2eError(`${ymlName} 缺少 files[0].url`);
    if (!file.sha512) throw new E2eError(`${ymlName} 缺少 sha512`);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new E2eError(`${ymlName} 中的 size 无效`);
    if (tag && tag !== `v${yml.version}`) {
      throw new E2eError(`Release tag ${tag} 与 ${ymlName} 版本 ${yml.version} 不一致`);
    }
    log(`▸ ${ymlName}：版本 ${yml.version}，安装包 ${file.url}（${formatBytes(file.size)}）`);

    let winJson: WinLatestManifest;
    try {
      winJson = tag
        ? await client.readJsonForGithubTag<WinLatestManifest>(tag, 'latest-win.json')
        : await client.readJson<WinLatestManifest>(`${args.channel}/latest-win.json`);
    } catch (err) {
      throw new E2eError(`读取 latest-win.json 失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (winJson.version !== yml.version) {
      throw new E2eError(`latest-win.json 版本 ${winJson.version} 与 ${ymlName} 版本 ${yml.version} 不一致`);
    }

    const installerName = file.url.split('/').pop() || 'installer.exe';
    const installerPath = join(workDir, installerName);
    // 与 electron-updater generic provider 一致：files[].url 相对 feedUrl 解析
    const installerUrl = new URL(file.url, `${feedUrl}/`).toString();
    log(`▸ 下载安装包：${installerUrl}`);
    const got = await downloadWithHashes(installerUrl, installerPath);

    const problems: string[] = [];
    if (got.size !== file.size) problems.push(`安装包大小不一致（${ymlName} ${file.size}，实际 ${got.size}）`);
    if (got.sha512 !== file.sha512) problems.push(`安装包 sha512 与 ${ymlName} 不一致`);
    if (yml.sha512 && yml.sha512 !== file.sha512) problems.push(`${ymlName} 顶层 sha512 与 files[0].sha512 不一致`);
    const jsonFile = winJson.files?.find((f) => f.url === file.url) ?? winJson.files?.[0];
    if (!jsonFile) {
      problems.push('latest-win.json 缺少 files');
    } else {
      if (jsonFile.url !== file.url) problems.push(`latest-win.json 安装包名 ${jsonFile.url} 与 ${ymlName} 的 ${file.url} 不一致`);
      if (jsonFile.size !== got.size) problems.push(`latest-win.json size ${jsonFile.size} 与实际 ${got.size} 不一致`);
      if (jsonFile.sha256 && jsonFile.sha256 !== got.sha256) problems.push('latest-win.json sha256 与安装包不一致');
      if (jsonFile.sha512 && jsonFile.sha512 !== got.sha512) problems.push('latest-win.json sha512 与安装包不一致');
    }
    if (problems.length > 0) {
      throw new E2eError(`Windows 更新产物不一致：\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    }
    // 防御：落盘文件与流式哈希一致
    if (statSync(installerPath).size !== got.size || (await sha256File(installerPath)) !== got.sha256) {
      throw new E2eError('安装包落盘内容与下载流不一致');
    }
    log(`▸ 校验：size ${got.size}、sha512(base64) 与 ${ymlName} 一致；latest-win.json 版本 ${winJson.version} 一致`);
    return { tag, feedUrl, version: yml.version, installer: installerName, size: got.size, installerPath };
  } finally {
    await driver.dispose();
  }
}

/** CLI 入口：返回进程退出码 */
export async function main(argv: string[], envOpts: E2eEnv = {}): Promise<number> {
  const log = envOpts.log ?? console.log;
  const errLog = envOpts.log ?? console.error;
  let args: E2eArgs;
  try {
    args = parseE2eArgs(argv);
  } catch (err) {
    errLog(err instanceof Error ? err.message : String(err));
    return 2;
  }
  if (!args.source) log(`（未指定 --source，使用官方来源 ${DEFAULT_GITHUB_SOURCE}）`);
  const workDir = mkdtempSync(join(tmpdir(), 'triumvir-update-e2e-'));
  mkdirSync(workDir, { recursive: true });
  try {
    if (args.platform === 'mac') {
      await runMacE2e(args, workDir, envOpts);
      if (args.keep) log(`▸ 暂存结果已保留：${join(workDir, 'staged', 'Triumvir.app')}`);
    } else {
      const r = await runWinE2e(args, workDir, envOpts);
      if (args.keep) log(`▸ 安装包已保留：${r.installerPath}`);
    }
    log('✓ 端到端验证通过');
    return 0;
  } catch (err) {
    errLog(`✗ 端到端验证失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (!args.keep) rmSync(workDir, { recursive: true, force: true });
  }
}
