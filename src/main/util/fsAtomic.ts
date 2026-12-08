import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const RENAME_MAX_ATTEMPTS = 6;
const RENAME_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

/**
 * 带 Windows EBUSY/EPERM/EACCES 有界重试的原子 rename，绝不退化为非原子的 copyFile 覆盖。
 */
function renameAtomic(src: string, dest: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt++) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && code && RENAME_RETRY_CODES.has(code) && attempt < RENAME_MAX_ATTEMPTS - 1) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/** 验证并读取合法 JSON 文本，若文件不存在或损坏返回 null */
function readValidJsonRaw(file: string): string | null {
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, 'utf8');
    JSON.parse(raw.replace(/^\uFEFF/, ''));
    return raw;
  } catch {
    return null;
  }
}

/**
 * 原子写入 JSON：
 * 1. 先写同目录临时文件；
 * 2. 若旧主文件存在且通过 JSON 解析验证，才通过临时文件 + rename 原子更新 .bak（避免用已损坏的主文件覆盖好备份）；
 * 3. 通过带 Windows 有界重试的 rename 替换主文件。
 * privateFile 使用 0600 临时文件并清理旧备份，不生成新备份。
 */
export function writeJsonAtomic(file: string, data: unknown, options?: { privateFile: true }): void {
  mkdirSync(dirname(file), { recursive: true });
  const json = JSON.stringify(data, null, 2);
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, json, { encoding: 'utf8', flag: 'wx', mode: options?.privateFile ? 0o600 : undefined });
    // Secret stores must never retain old credentials in an automatic backup.
    if (options?.privateFile) rmSync(`${file}.bak`, { force: true });
    const prevValid = options?.privateFile ? null : readValidJsonRaw(file);
    if (prevValid !== null) {
      const bakTmp = `${file}.bak.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      try {
        writeFileSync(bakTmp, prevValid, 'utf8');
        renameAtomic(bakTmp, `${file}.bak`);
      } catch {
        rmSync(bakTmp, { force: true });
      }
    }

    renameAtomic(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * 安全读取 JSON：优先读主文件，不存在或解析失败时回退到 .bak；都不可用时返回 fallback。
 */
export function readJsonSafe<T>(file: string, fallback: T): T;
export function readJsonSafe<T>(file: string): T | undefined;
export function readJsonSafe<T>(file: string, fallback?: T): T | undefined {
  for (const candidate of [file, `${file}.bak`]) {
    if (!existsSync(candidate)) continue;
    try {
      const raw = readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw) as T;
    } catch {
      // 损坏则尝试下一个候选（.bak）
    }
  }
  return fallback;
}
