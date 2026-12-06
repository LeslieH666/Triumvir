export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  raw: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_RE = /^(0|[1-9]\d*)$/;

/** 解析 SemVer 字符串（支持预发布标签如 0.1.1-beta.202612061305） */
export function parseSemver(version: string): ParsedSemver | null {
  const trimmed = version.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const [, maj, min, pat, pre] = match;
  const prerelease: (string | number)[] = pre
    ? pre.split('.').map((part) => (NUMERIC_RE.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(maj),
    minor: Number(min),
    patch: Number(pat),
    prerelease,
    raw: trimmed.replace(/^v/, ''),
  };
}

/**
 * SemVer 2.0.0 比较：a < b 返回 -1，a == b 返回 0，a > b 返回 1。
 * 无法解析的版本按字符串兜底比较，避免抛出未捕获异常。
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }

  for (const [x, y] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ] as const) {
    if (x !== y) return x < y ? -1 : 1;
  }

  const ap = pa.prerelease;
  const bp = pb.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1; // 正式版 > 预发布版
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
    if (aNum !== bNum) return aNum ? -1 : 1; // 数字标识符优先级低于非数字标识符
    return String(ai) < String(bi) ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) > 0;
}

export function isBetaVersion(version: string): boolean {
  const parsed = parseSemver(version);
  if (parsed) return parsed.prerelease.length > 0;
  return /-beta/i.test(version);
}

/**
 * 格式化本地时间为 YYYYMMDDHHmm（12 位纯数字，保证同 patch 下单调递增）。
 */
export function formatBetaTimestamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
  ].join('');
}

export interface DeriveVersionOptions {
  pkgVersion: string;
  channel: 'stable' | 'beta';
  /** 该通道最近一次已发布的版本号（如从 latest-mac.json / latest-win.json 读取） */
  publishedVersion?: string;
  now?: Date;
}

export interface DerivedVersion {
  version: string;
  /** 若 stable 碰撞自动把 patch+1，需要写回 package.json */
  writeBackPkgVersion?: string;
}

/**
 * 按契约推导发布版本号：
 * - stable：用 package.json version；若与已发布版本相同（或更低），把 patch+1 并写回 package.json。
 * - beta：`<下一个 patch>-beta.<YYYYMMDDHHmm>`；若同一分钟内重复发布导致 <= 已发布版本，则把后缀数字 +1 保持严格递增。
 */
export function deriveReleaseVersion(opts: DeriveVersionOptions): DerivedVersion {
  const parsed = parseSemver(opts.pkgVersion);
  if (!parsed) {
    throw new Error(`package.json version 不是合法的 semver: ${opts.pkgVersion}`);
  }
  const baseVersion = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  const pub = opts.publishedVersion ? parseSemver(opts.publishedVersion) : null;

  if (opts.channel === 'stable') {
    if (opts.publishedVersion && compareSemver(baseVersion, opts.publishedVersion) <= 0) {
      const bumped = pub
        ? pub.prerelease.length > 0
          ? `${pub.major}.${pub.minor}.${pub.patch}`
          : `${pub.major}.${pub.minor}.${pub.patch + 1}`
        : `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
      if (compareSemver(bumped, opts.publishedVersion) <= 0) {
        throw new Error(`推导版本号 ${bumped} 未严格大于已发布版本 ${opts.publishedVersion}`);
      }
      return { version: bumped, writeBackPkgVersion: bumped };
    }
    return { version: baseVersion };
  }

  // beta: 取本地与已发布最大版本中较高者作为基线，保证候选严格大于已发布版本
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

  let stamp = Number(formatBetaTimestamp(opts.now));
  if (
    pub &&
    pub.major === targetMajor &&
    pub.minor === targetMinor &&
    pub.patch === targetPatch &&
    pub.prerelease.length > 0
  ) {
    if (pub.prerelease[0] === 'beta' && typeof pub.prerelease[1] === 'number' && pub.prerelease[1] >= stamp) {
      stamp = pub.prerelease[1] + 1;
    } else if (compareSemver(`${targetMajor}.${targetMinor}.${targetPatch}-beta.${stamp}`, opts.publishedVersion!) <= 0) {
      targetPatch += 1;
    }
  }

  const candidate = `${targetMajor}.${targetMinor}.${targetPatch}-beta.${stamp}`;
  if (opts.publishedVersion && compareSemver(candidate, opts.publishedVersion) <= 0) {
    throw new Error(`推导版本号 ${candidate} 未严格大于已发布版本 ${opts.publishedVersion}`);
  }
  return { version: candidate };
}
