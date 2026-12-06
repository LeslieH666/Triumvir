import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { RemoteHost, RemoteHostPatch, RemotePlatform } from '@shared/types';
import type { RemoteHostBinding, SettingsStore } from '../settings';
import {
  computeSshFingerprint,
  parseSshConfigEntries,
  resolveOpenSshBin,
  validateSshPort,
  validateSshTarget,
  type ParsedSshConfigEntry,
} from './sshArgs';

const execFileP = promisify(execFile);

export interface ResolvedSshTarget {
  hostname: string;
  port: number;
  /** 用于 known_hosts 查找与写入的标识（优先遵循 HostKeyAlias，否则 hostname / [hostname]:port） */
  knownHostsEntry: string;
  hostKeyAlias?: string;
  knownHostsFiles: string[];
  proxyJump?: string;
}

export interface PendingHostTrust {
  hostId: string;
  target: string;
  port?: number;
  fingerprint: string;
  /** 仅保存向用户展示并确认的那一把公钥行（review-w3 #3） */
  keyLine: string;
  resolved: ResolvedSshTarget;
  createdAt: number;
}

function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

/** 解析 ssh -G -- <target> 输出的真实 hostname、port、hostkeyalias、userknownhostsfile 与 proxyjump */
export async function resolveSshTarget(
  target: string,
  port?: number,
  source: 'manual' | 'ssh-config' = 'ssh-config',
): Promise<ResolvedSshTarget> {
  const validated = validateSshTarget(target, source);
  const safePort = validateSshPort(port);
  const sshBin = resolveOpenSshBin('ssh');
  const args = ['-G', ...(safePort ? ['-p', String(safePort)] : []), '--', validated.target];

  let hostname = validated.host;
  let effectivePort = safePort ?? 22;
  let hostKeyAlias: string | undefined;
  let proxyJump: string | undefined;
  const knownHostsFiles: string[] = [];

  try {
    const { stdout } = await execFileP(sshBin, args, {
      timeout: 5000,
      windowsHide: true,
      encoding: 'utf8',
    });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+(.+)$/.exec(line.trim());
      if (!m) continue;
      const k = m[1].toLowerCase();
      const v = m[2].trim();
      if (k === 'hostname') hostname = v;
      else if (k === 'port') {
        const p = Number(v);
        if (Number.isInteger(p) && p > 0) effectivePort = p;
      } else if (k === 'hostkeyalias' && v && v.toLowerCase() !== 'none') {
        hostKeyAlias = v;
      } else if (k === 'proxyjump' && v && v.toLowerCase() !== 'none') {
        proxyJump = v;
      } else if (k === 'userknownhostsfile') {
        for (const item of v.split(/\s+/)) {
          if (item && item.toLowerCase() !== 'none') {
            knownHostsFiles.push(expandTilde(item));
          }
        }
      }
    }
  } catch {
    // 回退到用户填写的目标主机名
  }

  const effectiveFiles = knownHostsFiles.length ? [...new Set(knownHostsFiles)] : [join(homedir(), '.ssh', 'known_hosts')];
  const lookupHost = hostKeyAlias ?? hostname;
  const knownHostsEntry =
    hostKeyAlias ? hostKeyAlias : effectivePort === 22 ? lookupHost : `[${lookupHost}]:${effectivePort}`;
  return {
    hostname,
    port: effectivePort,
    knownHostsEntry,
    ...(hostKeyAlias ? { hostKeyAlias } : {}),
    knownHostsFiles: effectiveFiles,
    ...(proxyJump ? { proxyJump } : {}),
  };
}

/** 检查配置的 known_hosts 文件是否已信任目标主机 */
export async function isHostKnown(resolved: ResolvedSshTarget): Promise<boolean> {
  const keygenBin = resolveOpenSshBin('ssh-keygen');
  const candidates = resolved.knownHostsFiles.length
    ? resolved.knownHostsFiles
    : [join(homedir(), '.ssh', 'known_hosts')];

  for (const knownHostsFile of candidates) {
    if (!existsSync(knownHostsFile)) continue;
    try {
      const { stdout } = await execFileP(keygenBin, ['-F', resolved.knownHostsEntry, '-f', knownHostsFile], {
        timeout: 5000,
        windowsHide: true,
        encoding: 'utf8',
      });
      if (stdout.trim().length > 0) return true;
    } catch {
      // ssh-keygen -F 未找到时返回退出码 1
    }

    // 兜底：明文扫描 known_hosts（兼容未哈希条目）
    try {
      const content = readFileSync(knownHostsFile, 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const hostField = line.split(/\s+/)[0];
        if (!hostField) continue;
        const names = hostField.split(',');
        if (
          names.includes(resolved.knownHostsEntry) ||
          (!resolved.hostKeyAlias && resolved.port === 22 && names.includes(resolved.hostname))
        ) {
          return true;
        }
      }
    } catch {
      // 忽略
    }
  }
  return false;
}

/** 将 ssh-keyscan 返回的单条公钥行规范化为与 knownHostsEntry 对齐的条目（含 HostKeyAlias / 端口格式） */
export function formatConfirmedKeyLine(rawKeyLine: string, knownHostsEntry: string): string {
  const parts = rawKeyLine.trim().split(/\s+/);
  if (parts.length < 3) throw new Error('无效的公钥行');
  return `${knownHostsEntry} ${parts[1]} ${parts[2]}`;
}

/**
 * 使用 ssh-keyscan 获取远程主机公钥与 SHA256 指纹：
 * 仅返回将向用户展示并确认的那一把公钥（优先 ed25519 -> ecdsa -> rsa，review-w3 #3）。
 */
export async function scanHostFingerprint(resolved: ResolvedSshTarget): Promise<{
  fingerprint: string;
  keyLine: string;
}> {
  if (resolved.hostname.startsWith('-')) {
    throw new Error(`无效的主机地址：${resolved.hostname}`);
  }
  const keyscanBin = resolveOpenSshBin('ssh-keyscan');
  const args = ['-T', '10', '-p', String(resolved.port), '--', resolved.hostname];
  const { stdout } = await execFileP(keyscanBin, args, {
    timeout: 15_000,
    windowsHide: true,
    encoding: 'utf8',
  });
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  if (!lines.length) {
    throw new Error(`无法获取远程主机 ${resolved.knownHostsEntry} 的 SSH 主机指纹。请检查网络和设备的 SSH 服务。`);
  }

  // 优先展示 ed25519，其次 ecdsa，再其次 rsa；仅信任这把确认过的公钥
  const preferred =
    lines.find((l) => l.includes(' ssh-ed25519 ')) ??
    lines.find((l) => l.includes(' ecdsa-sha2-')) ??
    lines[0];
  const fingerprint = computeSshFingerprint(preferred);
  if (!fingerprint) {
    throw new Error(`无法解析远程主机 ${resolved.knownHostsEntry} 的公钥指纹`);
  }

  return {
    fingerprint,
    keyLine: formatConfirmedKeyLine(preferred, resolved.knownHostsEntry),
  };
}

/** 将用户确认后的单把主机公钥追加写入主 known_hosts 文件 */
export function writeKnownHostKey(keyLine: string, targetFile?: string): void {
  const knownHostsFile = targetFile ?? join(homedir(), '.ssh', 'known_hosts');
  const sshDir = join(knownHostsFile, '..');
  mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  appendFileSync(knownHostsFile, keyLine.trim() + '\n', { encoding: 'utf8', mode: 0o644 });
}

const ALLOWED_PATCH_KEYS = new Set(['label', 'target', 'port']);
const ALLOWED_ADD_KEYS = new Set(['label', 'target', 'port']);

/** 运行时校验 hostId 必须为非空字符串 */
export function assertValidHostId(hostId: unknown): string {
  if (typeof hostId !== 'string' || !hostId.trim()) {
    throw new Error('无效的设备标识：hostId 必须是非空字符串');
  }
  return hostId;
}

/** 运行时校验 boolean 参数严格为布尔类型（禁止把字符串 "false" 误转为 true） */
export function assertStrictBoolean(value: unknown, field = 'hidden'): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`无效的参数：${field} 必须是布尔值`);
  }
  return value;
}

/** 运行时校验 RemoteHostPatch：必须是对象、仅允许白名单字段，且严格检查类型 */
export function validateRemoteHostPatch(patch: unknown): RemoteHostPatch {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new Error('无效的编辑参数：patch 必须是对象');
  }
  const obj = patch as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) {
      throw new Error(`包含不支持的编辑字段：${key}`);
    }
  }

  const out: RemoteHostPatch = {};
  if ('label' in obj && obj.label !== undefined) {
    if (typeof obj.label !== 'string') {
      throw new Error('无效的设备名称：label 必须是字符串');
    }
    out.label = obj.label;
  }
  if ('target' in obj && obj.target !== undefined) {
    if (typeof obj.target !== 'string') {
      throw new Error('无效的 SSH 地址：target 必须是字符串');
    }
    out.target = obj.target;
  }
  if ('port' in obj && obj.port !== undefined) {
    if (obj.port === null) {
      out.port = null;
    } else if (typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1 && obj.port <= 65535) {
      out.port = obj.port;
    } else {
      throw new Error(`无效的 SSH 端口：${String(obj.port)}`);
    }
  }
  return out;
}

/** 运行时校验 remote:addHost 入参 */
export function validateAddManualInput(input: unknown): { label: string; target: string; port?: number } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('无效的设备参数');
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ADD_KEYS.has(key)) {
      throw new Error(`包含不支持的字段：${key}`);
    }
  }
  if (typeof obj.label !== 'string') {
    throw new Error('无效的设备名称：label 必须是字符串');
  }
  if (typeof obj.target !== 'string') {
    throw new Error('无效的 SSH 地址：target 必须是字符串');
  }
  let port: number | undefined;
  if ('port' in obj && obj.port !== undefined) {
    if (typeof obj.port !== 'number' || !Number.isInteger(obj.port) || obj.port < 1 || obj.port > 65535) {
      throw new Error(`无效的 SSH 端口：${String(obj.port)}`);
    }
    port = obj.port;
  }
  return { label: obj.label, target: obj.target, ...(port !== undefined ? { port } : {}) };
}

function bindingFromSshEntry(entry: ParsedSshConfigEntry): RemoteHostBinding {
  return {
    target: entry.host.target,
    hostname: (entry.hostname ?? entry.host.target).toLowerCase(),
    ...(entry.host.port ? { port: entry.host.port } : {}),
    ...(entry.user ? { user: entry.user } : {}),
  };
}

function isSameBinding(a: RemoteHostBinding, b: RemoteHostBinding): boolean {
  return (
    a.target === b.target &&
    a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
    (a.port ?? 22) === (b.port ?? 22) &&
    (a.user ?? '') === (b.user ?? '')
  );
}

/**
 * 远程设备列表管理器：合并 ~/.ssh/config 与 SettingsStore 中的手动设备及元信息（不保存密码）。
 */
export class RemoteHostRegistry {
  private readonly pendingTrusts = new Map<string, PendingHostTrust>();

  constructor(
    private readonly settings?: SettingsStore,
    private readonly sshConfigPath?: string,
  ) {}

  private readSshConfigEntries(): ParsedSshConfigEntry[] {
    const configPath = this.sshConfigPath ?? join(homedir(), '.ssh', 'config');
    if (!existsSync(configPath)) return [];
    try {
      return parseSshConfigEntries(readFileSync(configPath, 'utf8'));
    } catch {
      return [];
    }
  }

  list(): RemoteHost[] {
    const fromConfig = this.readSshConfigEntries();
    // 过滤保留字 local（任何来源都不得使用）
    const saved = (this.settings?.remoteHosts() ?? []).filter((h) => h.id.toLowerCase() !== 'local');
    const savedById = new Map(saved.map((h) => [h.id, h]));
    // 已有同名手动设备优先，跳过同名 ssh-config 条目
    const manualIds = new Set(saved.filter((h) => h.source === 'manual').map((h) => h.id));

    const result: RemoteHost[] = [];
    const seen = new Set<string>();

    for (const entry of fromConfig) {
      const h = entry.host;
      if (h.id.toLowerCase() === 'local') continue;
      if (manualIds.has(h.id)) continue;
      seen.add(h.id);
      const meta = savedById.get(h.id);
      const currentBinding = bindingFromSshEntry(entry);
      const savedBinding = this.settings?.remoteHostBinding(h.id);
      const targetChanged = !!savedBinding && !isSameBinding(savedBinding, currentBinding);

      if (targetChanged) {
        // 解析目标已变化：丢弃 fingerprint、platform、hostVersion，仅保留 label 与 hidden
        result.push({
          ...h,
          ...(meta?.label ? { label: meta.label } : {}),
          ...(meta?.hidden ? { hidden: true } : {}),
        });
      } else {
        result.push({
          ...h,
          ...(meta?.label ? { label: meta.label } : {}),
          ...(meta?.platform ? { platform: meta.platform } : {}),
          ...(meta?.fingerprint ? { fingerprint: meta.fingerprint } : {}),
          ...(meta?.hidden ? { hidden: true } : {}),
          ...(typeof meta?.lastConnectedAt === 'number' ? { lastConnectedAt: meta.lastConnectedAt } : {}),
          ...(meta?.hostVersion ? { hostVersion: meta.hostVersion } : {}),
        });
      }
    }

    for (const h of saved) {
      if (h.source === 'manual' && !seen.has(h.id)) {
        seen.add(h.id);
        result.push(h);
      }
    }
    return result;
  }

  get(hostId: string): RemoteHost | undefined {
    return this.list().find((h) => h.id === hostId);
  }

  /** 读取某个 ssh-config 设备当前解析出的绑定目标 */
  getSshConfigBinding(hostId: string): RemoteHostBinding | undefined {
    const entry = this.readSshConfigEntries().find((e) => e.host.id === hostId);
    return entry ? bindingFromSshEntry(entry) : undefined;
  }

  addManual(input: { label: string; target: string; port?: number }): RemoteHost {
    const valid = validateAddManualInput(input);
    const { target } = validateSshTarget(valid.target, 'manual');
    const safePort = validateSshPort(valid.port);
    const label = valid.label.trim() || target;
    const existing = this.list();
    let baseId = label.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'remote';
    if (baseId.toLowerCase() === 'local') {
      baseId = 'remote';
    }
    let id = baseId;
    let suffix = 2;
    while (id.toLowerCase() === 'local' || existing.some((h) => h.id === id)) {
      id = `${baseId}-${suffix++}`;
    }
    const host: RemoteHost = {
      id,
      label,
      target,
      ...(safePort ? { port: safePort } : {}),
      source: 'manual',
    };
    this.pendingTrusts.delete(id);
    this.settings?.upsertRemoteHost(host);
    return host;
  }

  update(hostId: string, patch: RemoteHostPatch): RemoteHost {
    const safeId = assertValidHostId(hostId);
    const validPatch = validateRemoteHostPatch(patch);
    const current = this.get(safeId);
    if (!current) {
      throw new Error(`找不到远程设备「${safeId}」`);
    }

    if (current.source === 'ssh-config') {
      if (validPatch.target !== undefined || validPatch.port !== undefined) {
        throw new Error('此设备来自 SSH 配置，地址与端口请在 ~/.ssh/config 中修改');
      }
      const nextLabel = validPatch.label !== undefined ? validPatch.label.trim() || current.id : current.label;
      const updated: RemoteHost = {
        ...current,
        label: nextLabel,
      };
      this.settings?.upsertRemoteHost(updated);
      return updated;
    }

    let nextTarget = current.target;
    if (validPatch.target !== undefined) {
      nextTarget = validateSshTarget(validPatch.target, 'manual').target;
    }

    let nextPort = current.port;
    if (validPatch.port !== undefined) {
      nextPort = validPatch.port === null ? undefined : validateSshPort(validPatch.port);
    }

    const nextLabel = validPatch.label !== undefined ? validPatch.label.trim() || nextTarget : current.label;
    const connectionChanged = nextTarget !== current.target || nextPort !== current.port;

    const updated: RemoteHost = {
      id: current.id,
      label: nextLabel,
      target: nextTarget,
      ...(nextPort ? { port: nextPort } : {}),
      source: 'manual',
      ...(connectionChanged
        ? {}
        : {
            ...(current.platform ? { platform: current.platform } : {}),
            ...(current.fingerprint ? { fingerprint: current.fingerprint } : {}),
            ...(current.hostVersion ? { hostVersion: current.hostVersion } : {}),
          }),
      ...(typeof current.lastConnectedAt === 'number' ? { lastConnectedAt: current.lastConnectedAt } : {}),
    };

    if (connectionChanged) {
      this.pendingTrusts.delete(safeId);
    }
    this.settings?.upsertRemoteHost(updated);
    return updated;
  }

  setHidden(hostId: string, hidden: boolean): void {
    const safeId = assertValidHostId(hostId);
    const safeHidden = assertStrictBoolean(hidden, 'hidden');
    const current = this.get(safeId);
    if (!current) {
      throw new Error(`找不到远程设备「${safeId}」`);
    }
    if (current.source !== 'ssh-config') {
      throw new Error('手动添加的设备不支持隐藏，请直接删除');
    }
    if (safeHidden) {
      this.pendingTrusts.delete(safeId);
    }
    const next: RemoteHost = { ...current };
    if (safeHidden) next.hidden = true;
    else delete next.hidden;
    this.settings?.upsertRemoteHost(next);
  }

  remove(hostId: string): void {
    const safeId = assertValidHostId(hostId);
    const h = this.get(safeId);
    if (!h) return;
    if (h.source === 'ssh-config') {
      throw new Error('此设备来自 SSH 配置，无法直接删除，请改为隐藏或在 ~/.ssh/config 中移除');
    }
    this.pendingTrusts.delete(safeId);
    this.settings?.removeRemoteHost(safeId);
  }

  updateMeta(
    hostId: string,
    patch: {
      platform?: RemotePlatform | null;
      fingerprint?: string | null;
      lastConnectedAt?: number | null;
      hostVersion?: string | null;
    },
  ): void {
    const current = this.get(hostId);
    if (!current || !this.settings) return;
    const next: RemoteHost = { ...current };
    if (patch.platform !== undefined) {
      if (patch.platform === null) delete next.platform;
      else next.platform = patch.platform;
    }
    if (patch.fingerprint !== undefined) {
      if (patch.fingerprint === null) delete next.fingerprint;
      else next.fingerprint = patch.fingerprint;
    }
    if (patch.lastConnectedAt !== undefined) {
      if (patch.lastConnectedAt === null) delete next.lastConnectedAt;
      else next.lastConnectedAt = patch.lastConnectedAt;
    }
    if (patch.hostVersion !== undefined) {
      if (patch.hostVersion === null) delete next.hostVersion;
      else next.hostVersion = patch.hostVersion;
    }
    this.settings.upsertRemoteHost(next);
    // 为 ssh-config 设备记录绑定时的 target/hostname/port/user，用于后续检测目标变化
    if (
      current.source === 'ssh-config' &&
      (patch.platform || patch.fingerprint || patch.hostVersion)
    ) {
      const binding = this.getSshConfigBinding(hostId);
      if (binding) {
        this.settings.setRemoteHostBinding(hostId, binding);
      }
    }
  }

  setPendingTrust(entry: PendingHostTrust): void {
    this.pendingTrusts.set(entry.hostId, entry);
  }

  /** 一次性消费并校验绑定的 host/target/port 与指纹（review-w3 #3） */
  consumePendingTrust(host: RemoteHost, fingerprint: string): PendingHostTrust {
    const pending = this.pendingTrusts.get(host.id);
    this.pendingTrusts.delete(host.id);
    if (!pending) {
      throw new Error('没有待确认的主机指纹。请重新连接。');
    }
    if (pending.target !== host.target || pending.port !== host.port) {
      throw new Error('设备连接配置已变更，原待确认指纹已失效。请重新连接。');
    }
    if (pending.fingerprint !== fingerprint) {
      throw new Error('主机指纹不匹配。请核对后重新连接。');
    }
    return pending;
  }

  getPendingTrust(hostId: string): PendingHostTrust | undefined {
    return this.pendingTrusts.get(hostId);
  }

  clearPendingTrust(hostId: string): void {
    this.pendingTrusts.delete(hostId);
  }
}
