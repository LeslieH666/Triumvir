#!/usr/bin/env node
/**
 * macOS Developer ID 签名、校验、公证与装订辅助模块（ESM）。
 *
 * 既可被 scripts/release.mjs、scripts/build-mac-dmg.mjs 导入调用，
 * 也可由 scripts/install-mac.sh 通过 `node scripts/mac-sign.mjs <subcommand>` 调用。
 *
 * 环境变量：
 *   TRIUMVIR_SIGN_IDENTITY   签名身份（默认 Developer ID Application: Leslie Huang (BD89BV2WDJ)）
 *                            设为 null / none / - 或本机钥匙串缺失时自动退回 ad-hoc
 *   TRIUMVIR_NOTARY_PROFILE  notarytool 钥匙串 profile（默认 triumvir-notary）
 *   TRIUMVIR_SKIP_NOTARIZE   设为 1 / true 跳过 Apple 公证
 */
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');

export const DEFAULT_SIGN_IDENTITY = 'Developer ID Application: Leslie Huang (BD89BV2WDJ)';
export const DEFAULT_NOTARY_PROFILE = 'triumvir-notary';
export const DEFAULT_ENTITLEMENTS_PATH = join(ROOT, 'build', 'entitlements.mac.plist');

export const DEFAULT_SIGN_MAX_RETRIES = 6;
export const DEFAULT_SIGN_BASE_DELAY_MS = 2000;

const DEVELOPER_ID_APP_PREFIX = 'Developer ID Application:';

const EB_CERT_PREFIXES = [
  'Developer ID Application:',
  'Developer ID Installer:',
  '3rd Party Mac Developer Application:',
  '3rd Party Mac Developer Installer:',
];

const IDENTITY_LINE_RE = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/;
const SHA1_HEX_RE = /^[0-9A-Fa-f]{40}$/;

const THIN_MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const FAT_MACHO_32_BE = 0xcafebabe;
const FAT_MACHO_32_LE = 0xbebafeca;
const FAT_MACHO_64_BE = 0xcafebabf;
const FAT_MACHO_64_LE = 0xbfbafeca;
const MIN_THIN_MACHO_HEADER_BYTES = 28;
const FAT_HEADER_BYTES = 8;
const FAT_ARCH_32_BYTES = 20;
const FAT_ARCH_64_BYTES = 32;
const MAX_REASONABLE_FAT_ARCHS = 20;

const NESTED_BUNDLE_EXTS = new Set(['.app', '.framework']);

const RETRYABLE_CODESIGN_PATTERNS = [
  /timestamp service is not available/i,
  /unable to obtain a secure timestamp/i,
  /timed?\s*out/i,
  /network is unreachable/i,
  /could not resolve host/i,
  /hostname could not be found/i,
  /internet connection appears to be offline/i,
  /connection (?:refused|reset|closed|aborted|dropped)/i,
  /temporarily unavailable/i,
  /\b(?:ssl|tls)\b.*(?:error|fail|handshake)/i,
  /a network error occurred/i,
];

function defaultExecFileSync(cmd, args, opts) {
  return execFileSync(cmd, args, opts);
}

/** 解析 `security find-identity -v -p codesigning` 输出 */
export function parseCodesigningIdentities(output) {
  const results = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = IDENTITY_LINE_RE.exec(line);
    if (!m) continue;
    results.push({ hash: m[1].toUpperCase(), name: m[2] });
  }
  return results;
}

/**
 * 将完整证书名称转换为 electron-builder `-c.mac.identity=...` 所需的限定名。
 * electron-builder v26 要求去掉 "Developer ID Application:" 等前缀，否则会抛 InvalidConfigurationError。
 */
export function toElectronBuilderIdentity(identity) {
  if (!identity) return null;
  let value = String(identity).trim();
  for (const prefix of EB_CERT_PREFIXES) {
    if (value.startsWith(prefix)) {
      value = value.slice(prefix.length).trim();
      break;
    }
  }
  return value || null;
}

/**
 * 在已解析的钥匙串身份列表中精确匹配目标 Developer ID Application 身份。
 * 仅接受名称以 `Developer ID Application:` 开头的证书（即使按 SHA-1 指定也必须校验名称）。
 */
export function matchSignIdentity(identities, requested) {
  const req = String(requested ?? '').trim();
  if (!req || req === '-' || req.toLowerCase() === 'null' || req.toLowerCase() === 'none') {
    return null;
  }

  const devIdIdentities = (identities || []).filter(
    (item) => typeof item?.name === 'string' && item.name.startsWith(DEVELOPER_ID_APP_PREFIX),
  );

  let matched = null;
  if (SHA1_HEX_RE.test(req)) {
    const upper = req.toUpperCase();
    matched = devIdIdentities.find((item) => item.hash.toUpperCase() === upper) || null;
  } else {
    matched =
      devIdIdentities.find((item) => item.name === req) ||
      devIdIdentities.find((item) => item.name === `${DEVELOPER_ID_APP_PREFIX} ${req}`) ||
      null;
  }

  if (!matched) return null;
  return {
    name: matched.name,
    hash: matched.hash.toUpperCase(),
    electronBuilderIdentity: toElectronBuilderIdentity(matched.name),
  };
}

/**
 * 检测本机钥匙串是否存在可用的 Developer ID Application 签名身份。
 * - `security` 查询失败时直接抛错（禁止悄悄退回 ad-hoc）
 * - 查询成功但无匹配证书时返回 null
 */
export function findMacSignIdentity(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return null;

  const envVal = process.env.TRIUMVIR_SIGN_IDENTITY;
  const requested =
    opts.identity !== undefined
      ? opts.identity
      : envVal !== undefined && envVal.trim() !== ''
        ? envVal.trim()
        : DEFAULT_SIGN_IDENTITY;

  const req = String(requested ?? '').trim();
  if (!req || req === '-' || req.toLowerCase() === 'null' || req.toLowerCase() === 'none') {
    return null;
  }

  const execFn = opts.execFn ?? defaultExecFileSync;
  let output = '';
  try {
    output = String(
      execFn('security', ['find-identity', '-v', '-p', 'codesigning'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }) ?? '',
    );
  } catch (err) {
    const detail = extractExecErrorText(err);
    throw new Error(`查询钥匙串签名证书失败（security find-identity）: ${detail}`);
  }

  return matchSignIdentity(parseCodesigningIdentities(output), req);
}

/** 从 `codesign -dv` 输出解析 TeamIdentifier（非团队签名或 `not set` 返回 null） */
export function parseTeamIdentifierFromCodesign(output) {
  const m = /^TeamIdentifier=(.+)$/m.exec(String(output || ''));
  if (!m) return null;
  const value = m[1].trim();
  if (!value || value.toLowerCase() === 'not set') return null;
  return value;
}

/** 读取指定 `.app` 的 TeamIdentifier（无法读取或无团队签名返回 null） */
export function readAppTeamIdentifier(appPath, { execFn = defaultExecFileSync } = {}) {
  const absPath = resolve(appPath);
  try {
    const out = execFn('codesign', ['-dv', absPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (out && typeof out === 'object') {
      return parseTeamIdentifierFromCodesign(`${out.stderr ?? ''}\n${out.stdout ?? ''}`);
    }
    return parseTeamIdentifierFromCodesign(String(out ?? ''));
  } catch (err) {
    return parseTeamIdentifierFromCodesign(extractExecErrorText(err));
  }
}

/** 构造让 electron-builder 只打包、不签名的参数与环境变量 */
export function getElectronBuilderNoSignConfig() {
  return {
    args: ['-c.mac.identity=null'],
    env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
  };
}

export function getNotaryProfile(override) {
  const val = override !== undefined ? String(override).trim() : '';
  if (val) return val;
  return process.env.TRIUMVIR_NOTARY_PROFILE?.trim() || DEFAULT_NOTARY_PROFILE;
}

export function shouldSkipNotarize(flag = false) {
  if (flag) return true;
  const raw = String(process.env.TRIUMVIR_SKIP_NOTARIZE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/** 解析 notarytool --output-format json 的输出 */
export function parseNotaryJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * 根据文件头部字节与文件总长度判断是否为 Mach-O 二进制（含 32/64 位 thin 与 fat/universal）。
 * - thin Mach-O：总长度至少 28 字节（mach_header 最小长度）
 * - fat Mach-O：arch 数量在 1..20（排除 Java class），且总长度足以容纳 fat_header + fat_arch 表（8 + 20*n / 8 + 32*n）
 */
export function isMachOBuffer(buf, totalSize) {
  if (!buf || buf.length < 4) return false;
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const size = totalSize === undefined ? view.length : totalSize;
  const magic = view.readUInt32BE(0);

  if (THIN_MACHO_MAGICS.has(magic)) {
    return size >= MIN_THIN_MACHO_HEADER_BYTES;
  }
  if (magic === FAT_MACHO_32_BE || magic === FAT_MACHO_64_BE) {
    if (view.length < FAT_HEADER_BYTES) return false;
    const nfatArch = view.readUInt32BE(4);
    if (nfatArch < 1 || nfatArch > MAX_REASONABLE_FAT_ARCHS) return false;
    const archEntrySize = magic === FAT_MACHO_64_BE ? FAT_ARCH_64_BYTES : FAT_ARCH_32_BYTES;
    return size >= FAT_HEADER_BYTES + archEntrySize * nfatArch;
  }
  if (magic === FAT_MACHO_32_LE || magic === FAT_MACHO_64_LE) {
    if (view.length < FAT_HEADER_BYTES) return false;
    const nfatArch = view.readUInt32LE(4);
    if (nfatArch < 1 || nfatArch > MAX_REASONABLE_FAT_ARCHS) return false;
    const archEntrySize = magic === FAT_MACHO_64_LE ? FAT_ARCH_64_BYTES : FAT_ARCH_32_BYTES;
    return size >= FAT_HEADER_BYTES + archEntrySize * nfatArch;
  }
  return false;
}

/** 读取文件前 8 字节并结合文件大小判断是否为 Mach-O 文件（不跟随符号链接） */
export function isMachOFile(filePath) {
  let fd;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size < MIN_THIN_MACHO_HEADER_BYTES) return false;
    fd = openSync(filePath, 'r');
    const header = Buffer.allocUnsafe(FAT_HEADER_BYTES);
    const bytesRead = readSync(fd, header, 0, FAT_HEADER_BYTES, 0);
    return isMachOBuffer(header.subarray(0, bytesRead), st.size);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略
      }
    }
  }
}

/**
 * 按路径深度从深到浅排序待签名目标；同深度时非 bundle 文件排在 .app/.framework 前，再按字典序稳定排序。
 */
export function sortSignTargets(paths) {
  const unique = Array.from(new Set(paths));
  const depthOf = (p) => p.split(/[\\/]+/).filter(Boolean).length;
  const isBundle = (p) => NESTED_BUNDLE_EXTS.has(extname(p).toLowerCase());

  return unique.sort((a, b) => {
    const diffDepth = depthOf(b) - depthOf(a);
    if (diffDepth !== 0) return diffDepth;
    const aBundle = isBundle(a) ? 1 : 0;
    const bBundle = isBundle(b) ? 1 : 0;
    if (aBundle !== bBundle) return aBundle - bBundle;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** 判断 codesign 报错文本（stderr / message）是否属于可重试的时间戳服务或网络类错误 */
export function isRetryableCodesignError(errorText) {
  const text = String(errorText || '');
  if (!text.trim()) return false;
  return RETRYABLE_CODESIGN_PATTERNS.some((re) => re.test(text));
}

/**
 * 遍历 `.app/Contents`（跳过所有符号链接），清理残留 `.cstemp`，
 * 收集所有 Mach-O 文件与嵌套的 `.app` / `.framework` 目录，并按深度从深到浅排序（不含主 `.app` 本身）。
 */
export function collectSignTargets(appPath) {
  const absAppPath = resolve(appPath);
  const contentsDir = join(absAppPath, 'Contents');
  if (!existsSync(contentsDir)) {
    throw new Error(`无效的 .app 包（缺少 Contents 目录）: ${absAppPath}`);
  }

  const machoFiles = [];
  const nestedBundles = [];

  function walk(dir) {
    const entries = readdirSync(dir);
    for (const name of entries) {
      const fullPath = join(dir, name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) continue;

      if (st.isFile()) {
        if (extname(fullPath) === '.cstemp') {
          rmSync(fullPath, { force: true });
          continue;
        }
        if (isMachOFile(fullPath)) {
          machoFiles.push(fullPath);
        }
      } else if (st.isDirectory()) {
        walk(fullPath);
        if (NESTED_BUNDLE_EXTS.has(extname(fullPath).toLowerCase())) {
          nestedBundles.push(fullPath);
        }
      }
    }
  }

  walk(contentsDir);
  const ordered = sortSignTargets([...machoFiles, ...nestedBundles]);
  return {
    targets: ordered,
    machoCount: machoFiles.length,
    nestedBundleCount: nestedBundles.length,
  };
}

function defaultSleep(ms) {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function extractExecErrorText(err) {
  if (!err || typeof err !== 'object') return String(err ?? '');
  const parts = [];
  if ('stderr' in err && err.stderr) parts.push(String(err.stderr));
  if ('stdout' in err && err.stdout) parts.push(String(err.stdout));
  if ('message' in err && err.message) parts.push(String(err.message));
  return parts.join('\n').trim();
}

function resolveSigningRef(identity) {
  if (identity && typeof identity === 'object') {
    const ref = identity.hash || identity.name;
    return ref ? String(ref).trim() : '';
  }
  return identity ? String(identity).trim() : '';
}

/**
 * 执行单次 `codesign` 并在遇到 Apple 时间戳服务 / 网络类错误时指数退避重试（默认最多重试 6 次：2s/4s/8s/16s/32s/64s）。
 * 支持注入 execFn / sleepFn 供单元测试验证重试与非重试路径。
 */
export async function codesignWithRetry(
  args,
  targetPath,
  {
    maxRetries = DEFAULT_SIGN_MAX_RETRIES,
    baseDelayMs = DEFAULT_SIGN_BASE_DELAY_MS,
    execFn = (cmd, cmdArgs) =>
      execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    sleepFn = defaultSleep,
    onRetry,
  } = {},
) {
  const cstempPath = targetPath ? `${targetPath}.cstemp` : null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (cstempPath && existsSync(cstempPath)) {
      rmSync(cstempPath, { force: true });
    }
    try {
      execFn('codesign', args);
      return { attempts: attempt + 1 };
    } catch (err) {
      if (cstempPath && existsSync(cstempPath)) {
        rmSync(cstempPath, { force: true });
      }
      const errText = extractExecErrorText(err);
      const retryable = isRetryableCodesignError(errText);
      if (!retryable || attempt >= maxRetries) {
        const label = targetPath ? ` (${basename(targetPath)})` : '';
        throw new Error(`codesign 失败${label}（已尝试 ${attempt + 1} 次）:\n${errText}`);
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      if (onRetry) {
        onRetry({ attempt: attempt + 1, maxRetries, delayMs, targetPath, errText });
      } else {
        console.warn(
          `  ⚠ codesign 时间戳/网络失败，${(delayMs / 1000).toFixed(0)}s 后第 ${attempt + 1}/${maxRetries} 次重试: ${targetPath}`,
        );
      }
      await sleepFn(delayMs);
    }
  }
}

/**
 * 使用 Developer ID（优先 SHA-1）逐文件签名整个 `.app`（Mach-O + 嵌套 .app/.framework，按深度从深到浅，最后签主 .app），
 * 每个目标支持时间戳/网络错误自动退避重试，完成后执行 `codesign --verify --deep --strict --verbose=2`。
 */
export async function signAppWithDeveloperId(
  appPath,
  identity,
  {
    entitlements = DEFAULT_ENTITLEMENTS_PATH,
    maxRetries = DEFAULT_SIGN_MAX_RETRIES,
    baseDelayMs = DEFAULT_SIGN_BASE_DELAY_MS,
  } = {},
) {
  const signRef = resolveSigningRef(identity);
  if (!signRef) {
    throw new Error('缺少用于签名 .app 的 Developer ID 身份');
  }

  const absAppPath = resolve(appPath);
  const absEntitlements = resolve(entitlements);
  if (!existsSync(absAppPath)) {
    throw new Error(`未找到待签名的 .app: ${absAppPath}`);
  }
  if (!existsSync(absEntitlements)) {
    throw new Error(`未找到 entitlements 文件: ${absEntitlements}`);
  }

  try {
    execFileSync('xattr', ['-cr', absAppPath], { stdio: 'ignore' });
  } catch {
    // 非致命
  }

  const { targets, machoCount, nestedBundleCount } = collectSignTargets(absAppPath);
  const allTargets = [...targets, absAppPath];
  console.log(
    `▸ [mac-sign] 开始逐项签名 ${basename(absAppPath)}（共 ${allTargets.length} 项：${machoCount} 个 Mach-O，${nestedBundleCount} 个嵌套 bundle，+ 主 .app）`,
  );

  let retriedCount = 0;
  for (let i = 0; i < allTargets.length; i++) {
    const target = allTargets[i];
    const rel = target === absAppPath ? basename(absAppPath) : target.slice(absAppPath.length + sep.length);
    const args = [
      '--sign',
      signRef,
      '--force',
      '--timestamp',
      '--options',
      'runtime',
      '--entitlements',
      absEntitlements,
      target,
    ];
    const res = await codesignWithRetry(args, target, {
      maxRetries,
      baseDelayMs,
      onRetry: ({ attempt, maxRetries: limit, delayMs }) => {
        console.warn(
          `  ⚠ [${i + 1}/${allTargets.length}] 时间戳/网络失败，${(delayMs / 1000).toFixed(0)}s 后重试 (${attempt}/${limit}): ${rel}`,
        );
      },
    });
    if (res.attempts > 1) retriedCount += 1;
  }

  console.log(
    `▸ [mac-sign] 签名完成（共 ${allTargets.length} 项${retriedCount > 0 ? `，其中 ${retriedCount} 项经重试成功` : ''}），执行严格校验`,
  );
  verifyAppSignature(absAppPath, { strict: true, verbose: true });
  return { totalSigned: allTargets.length, machoCount, nestedBundleCount, retriedCount };
}

/** 无 Developer ID 证书时的 ad-hoc 签名兜底；若目标带 TeamIdentifier 则拒绝执行 */
export function adHocSignApp(appPath, { execFn = defaultExecFileSync } = {}) {
  const absPath = resolve(appPath);
  const teamId = readAppTeamIdentifier(absPath, { execFn });
  if (teamId) {
    throw new Error(`拒绝使用 ad-hoc 签名覆盖带 TeamIdentifier=${teamId} 的应用: ${absPath}`);
  }
  try {
    execFn('xattr', ['-cr', absPath], { stdio: 'ignore' });
  } catch {
    // 非致命
  }
  execFn('codesign', ['--force', '--deep', '-s', '-', absPath], { stdio: 'inherit' });
  execFn('codesign', ['--verify', '--deep', absPath], { stdio: 'inherit' });
}

/** 校验 .app 的代码签名（默认 --deep --strict --verbose=2） */
export function verifyAppSignature(appPath, { strict = true, verbose = true, checkGatekeeper = false } = {}) {
  const absPath = resolve(appPath);
  const args = ['--verify', '--deep'];
  if (strict) args.push('--strict');
  if (verbose) args.push('--verbose=2');
  args.push(absPath);
  execFileSync('codesign', args, { stdio: 'inherit' });

  if (checkGatekeeper) {
    assessAppGatekeeper(absPath);
  }
}

/** 使用 Gatekeeper (spctl) 校验已公证的 .app */
export function assessAppGatekeeper(appPath) {
  const absPath = resolve(appPath);
  execFileSync('spctl', ['-a', '-vv', '-t', 'exec', absPath], { stdio: 'inherit' });
}

/** 使用 Gatekeeper (spctl) 校验已公证的 .dmg */
export function assessDmgGatekeeper(dmgPath) {
  const absPath = resolve(dmgPath);
  execFileSync('spctl', ['-a', '-vv', '-t', 'open', '--context', 'context:primary-signature', absPath], {
    stdio: 'inherit',
  });
}

/** 提交单个文件（.zip / .dmg）给 Apple notarytool 并等待完成；非 Accepted 时拉取公证日志并报错 */
export function notarizeFile(filePath, { profile, execFn = defaultExecFileSync } = {}) {
  const absPath = resolve(filePath);
  const notaryProfile = getNotaryProfile(profile);

  let stdout = '';
  let stderr = '';
  let execErr = null;
  try {
    stdout = String(
      execFn(
        'xcrun',
        [
          'notarytool',
          'submit',
          absPath,
          '--keychain-profile',
          notaryProfile,
          '--wait',
          '--output-format',
          'json',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ) ?? '',
    );
  } catch (err) {
    execErr = err;
    if (err && typeof err === 'object') {
      stdout = 'stdout' in err ? String(err.stdout || '') : '';
      stderr = 'stderr' in err ? String(err.stderr || '') : '';
    }
  }

  const parsed = parseNotaryJson(stdout);
  const status = parsed && typeof parsed.status === 'string' ? parsed.status : null;
  const submissionId = parsed && typeof parsed.id === 'string' ? parsed.id : null;

  if (execErr || status !== 'Accepted') {
    let logOutput = '';
    if (submissionId) {
      try {
        logOutput = String(
          execFn('xcrun', ['notarytool', 'log', submissionId, '--keychain-profile', notaryProfile], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }) ?? '',
        ).trim();
      } catch (logErr) {
        const logMsg = logErr instanceof Error ? logErr.message : String(logErr);
        logOutput = `(获取 notarytool log 失败: ${logMsg})`;
      }
    }

    let reason;
    if (status) {
      reason = `状态为 ${status}${submissionId ? ` (id=${submissionId})` : ''}`;
    } else if (!execErr) {
      reason = `公证返回结果不是合法 JSON: ${stdout.trim() || '(空输出)'}`;
    } else {
      reason = (stderr || stdout || (execErr instanceof Error ? execErr.message : String(execErr))).trim() || '未知错误';
    }
    const logBlock = logOutput ? `\n--- notarytool log ---\n${logOutput}` : '';
    throw new Error(`Apple 公证失败 (${basename(absPath)}): ${reason}${logBlock}`);
  }

  return parsed;
}

/** 装订公证票据并校验 */
export function stapleFile(targetPath) {
  const absPath = resolve(targetPath);
  execFileSync('xcrun', ['stapler', 'staple', absPath], { stdio: 'inherit' });
  execFileSync('xcrun', ['stapler', 'validate', absPath], { stdio: 'inherit' });
}

/** 将 .app 打包为临时 zip 提交公证，成功后装订票据并进行 codesign + spctl 校验 */
export function notarizeAndStapleApp(appPath, { profile } = {}) {
  const absAppPath = resolve(appPath);
  const tmpDir = mkdtempSync(join(tmpdir(), 'triumvir-notary-'));
  try {
    const zipPath = join(tmpDir, `${basename(absAppPath)}.zip`);
    execFileSync('ditto', ['-c', '-k', '--keepParent', absAppPath, zipPath], { stdio: 'inherit' });
    const result = notarizeFile(zipPath, { profile });
    stapleFile(absAppPath);
    verifyAppSignature(absAppPath, { strict: true, verbose: true, checkGatekeeper: true });
    return result;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 使用 Developer ID（优先 SHA-1）给 .dmg 签名（带时间戳与网络重试）并校验 */
export async function signDmg(
  dmgPath,
  identity,
  { maxRetries = DEFAULT_SIGN_MAX_RETRIES, baseDelayMs = DEFAULT_SIGN_BASE_DELAY_MS } = {},
) {
  const signRef = resolveSigningRef(identity);
  if (!signRef) {
    throw new Error('缺少用于签名 DMG 的 Developer ID 身份');
  }
  const absDmgPath = resolve(dmgPath);
  await codesignWithRetry(['--force', '--sign', signRef, '--timestamp', absDmgPath], absDmgPath, {
    maxRetries,
    baseDelayMs,
  });
  execFileSync('codesign', ['--verify', '--strict', '--verbose=2', absDmgPath], { stdio: 'inherit' });
}

/** 给 .dmg 签名；除非跳过公证，否则执行公证、装订票据与 spctl 校验 */
export async function signAndNotarizeDmg(dmgPath, { identity, profile, skipNotarize = false } = {}) {
  const absDmgPath = resolve(dmgPath);
  await signDmg(absDmgPath, identity);
  if (shouldSkipNotarize(skipNotarize)) {
    return { notarized: false };
  }
  const result = notarizeFile(absDmgPath, { profile });
  stapleFile(absDmgPath);
  assessDmgGatekeeper(absDmgPath);
  return { notarized: true, result };
}

async function runCli(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'detect': {
      const found = findMacSignIdentity();
      if (found) process.stdout.write(`${found.name}\n`);
      return;
    }
    case 'detect-hash': {
      const found = findMacSignIdentity();
      if (found) process.stdout.write(`${found.hash}\n`);
      return;
    }
    case 'detect-eb': {
      const found = findMacSignIdentity();
      if (found && found.electronBuilderIdentity) {
        process.stdout.write(`${found.electronBuilderIdentity}\n`);
      }
      return;
    }
    case 'sign-app': {
      let target = null;
      let entitlements = DEFAULT_ENTITLEMENTS_PATH;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--entitlements') {
          entitlements = rest[i + 1];
          if (!entitlements) throw new Error('参数 --entitlements 缺少值');
          i++;
        } else if (arg.startsWith('--entitlements=')) {
          entitlements = arg.slice('--entitlements='.length);
          if (!entitlements) throw new Error('参数 --entitlements 缺少值');
        } else if (!arg.startsWith('--') && !target) {
          target = arg;
        } else {
          throw new Error(`未知参数: ${arg}`);
        }
      }
      if (!target) throw new Error('用法: node scripts/mac-sign.mjs sign-app <appPath> [--entitlements <plist>]');
      const found = findMacSignIdentity();
      if (!found) throw new Error('未在钥匙串中找到可用的 Developer ID 签名身份');
      await signAppWithDeveloperId(target, found, { entitlements });
      return;
    }
    case 'verify-app': {
      const target = rest.find((a) => !a.startsWith('--'));
      if (!target) throw new Error('用法: node scripts/mac-sign.mjs verify-app <appPath> [--spctl]');
      const checkGatekeeper = rest.includes('--spctl');
      verifyAppSignature(target, { strict: true, verbose: true, checkGatekeeper });
      return;
    }
    case 'adhoc-app': {
      const target = rest[0];
      if (!target) throw new Error('用法: node scripts/mac-sign.mjs adhoc-app <appPath>');
      adHocSignApp(target);
      return;
    }
    case 'notarize-app': {
      const target = rest[0];
      if (!target) throw new Error('用法: node scripts/mac-sign.mjs notarize-app <appPath>');
      notarizeAndStapleApp(target);
      return;
    }
    case 'sign-dmg': {
      const target = rest[0];
      if (!target) throw new Error('用法: node scripts/mac-sign.mjs sign-dmg <dmgPath>');
      const found = findMacSignIdentity();
      if (!found) throw new Error('未在钥匙串中找到可用的 Developer ID 签名身份');
      await signDmg(target, found);
      return;
    }
    case 'notarize-dmg': {
      const target = rest[0];
      if (!target) throw new Error('用法: node scripts/mac-sign.mjs notarize-dmg <dmgPath>');
      const found = findMacSignIdentity();
      if (!found) throw new Error('未在钥匙串中找到可用的 Developer ID 签名身份');
      await signAndNotarizeDmg(target, { identity: found, skipNotarize: false });
      return;
    }
    default:
      throw new Error(
        `未知子命令: ${cmd || '(空)'}（支持: detect | detect-hash | detect-eb | sign-app | verify-app | adhoc-app | notarize-app | sign-dmg | notarize-dmg）`,
      );
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error('✗ mac-sign 失败:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
