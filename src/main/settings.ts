import {
  DEFAULT_ROLES,
  type AgentId,
  type CliPathSettings,
  type LifecycleSettings,
  type ModelChoice,
  type ModelSettings,
  type PermissionMode,
  type RemoteHost,
  type RoleAssignment,
  type RoleScores,
  type RoleSettings,
  type ThemeMode,
  type UpdateChannel,
  type UpdateSettings,
} from '@shared/types';
import { readJsonSafe, writeJsonAtomic } from './util/fsAtomic';
import { readProjectId } from './util/project';
import { resolveSourceBase } from './update/source';

export const DEFAULT_LIFECYCLE_SETTINGS: LifecycleSettings = {
  idleDays: 30,
  archiveDays: 90,
  purgeAttachmentsOnArchive: false,
};

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  channel: 'stable',
  source: '',
  checkIntervalHours: 4,
  autoDownload: false,
  serveOnLan: false,
};

/** 某个项目最近一次方案评审的结论，之后在同一项目里的对话直接沿用 */
export interface ProjectRoles {
  roles: RoleAssignment;
  scores?: RoleScores;
  at: number;
  /** 评审时各 Agent 的模型设置快照，用于判断模型变更后评审结论是否过时（§6.2） */
  models?: ModelSettings;
}

/** ssh-config 设备元信息绑定的解析目标（用于检测别名指向变更后丢弃过期指纹/平台/版本） */
export interface RemoteHostBinding {
  target: string;
  hostname: string;
  port?: number;
  user?: string;
}

interface Settings {
  models: ModelSettings;
  theme?: ThemeMode;
  permissionMode?: PermissionMode;
  roles?: RoleSettings;
  projectRoles?: Record<string, ProjectRoles>;
  /** 按 .triumvir/project.json 的项目 UUID 索引，文件夹移动/改名后仍可找回 */
  projectRolesById?: Record<string, ProjectRoles>;
  /** 每个工作区当前文件状态对应的 runId（最近一次运行或 checkout 的分支） */
  workspaceHeads?: Record<string, string>;
  workspaceHeadsById?: Record<string, string>;
  /** 生命周期配置（§6） */
  lifecycle?: LifecycleSettings;
  /** 上次执行生命周期扫描的时间戳（毫秒），保证每天最多运行一次 */
  lastLifecycleRunAt?: number;
  /** 手动添加的远程设备与已检测到的远程元信息（不保存密码） */
  remoteHosts?: RemoteHost[];
  /** ssh-config 设备元信息绑定的目标地址（hostId -> target/hostname/port/user） */
  remoteHostBindings?: Record<string, RemoteHostBinding>;
  /** 应用内增量更新设置 */
  update?: UpdateSettings;
  /** 用户指定的本机 CLI 路径（Claude / Codex） */
  cliPaths?: CliPathSettings;
}

/** 平台设置（每个 Agent 的模型与思考强度、外观、生命周期与工作区头指针），存于 userData/settings.json */
export class SettingsStore {
  private data: Settings = { models: {} };

  constructor(private readonly file: string) {
    const loaded = readJsonSafe<Partial<Settings>>(file);
    if (loaded) {
      this.data = { models: {}, ...loaded };
      // 旧格式：models[agent] 为模型字符串
      for (const [k, v] of Object.entries(this.data.models)) {
        if (typeof v === 'string') this.data.models[k as AgentId] = { model: v };
      }
    }
  }

  models(): ModelSettings {
    return { ...this.data.models };
  }

  choice(agent: AgentId): ModelChoice | undefined {
    return this.data.models[agent];
  }

  setModel(agent: AgentId, choice: ModelChoice): ModelSettings {
    if (choice.model || choice.effort) this.data.models[agent] = choice;
    else delete this.data.models[agent];
    this.write();
    return this.models();
  }

  theme(): ThemeMode {
    return this.data.theme ?? 'system';
  }

  setTheme(mode: ThemeMode): ThemeMode {
    this.data.theme = mode;
    this.write();
    return mode;
  }

  permissionMode(): PermissionMode {
    return this.data.permissionMode ?? 'auto';
  }

  setPermissionMode(mode: PermissionMode): PermissionMode {
    this.data.permissionMode = mode;
    this.write();
    return mode;
  }

  roles(): RoleSettings {
    return this.data.roles ?? { mode: 'auto', manual: { ...DEFAULT_ROLES } };
  }

  setRoles(r: RoleSettings): RoleSettings {
    this.data.roles = r;
    this.write();
    return r;
  }

  cliPaths(): CliPathSettings {
    const raw = this.data.cliPaths;
    const out: CliPathSettings = {};
    if (typeof raw?.claude === 'string' && raw.claude.trim()) out.claude = raw.claude.trim();
    if (typeof raw?.codex === 'string' && raw.codex.trim()) out.codex = raw.codex.trim();
    return out;
  }

  cliPath(agent: 'claude' | 'codex'): string | undefined {
    const val = this.data.cliPaths?.[agent];
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  }

  setCliPath(agent: 'claude' | 'codex', filePath: string | null): CliPathSettings {
    const next: CliPathSettings = this.cliPaths();
    if (filePath === null || !filePath.trim()) {
      delete next[agent];
    } else {
      next[agent] = filePath.trim();
    }
    this.data.cliPaths = Object.keys(next).length ? next : undefined;
    this.write();
    return { ...next };
  }

  projectRoles(workspace: string): ProjectRoles | undefined {
    const pid = readProjectId(workspace);
    return (pid ? this.data.projectRolesById?.[pid] : undefined) ?? this.data.projectRoles?.[workspace];
  }

  setProjectRoles(workspace: string, value: ProjectRoles): void {
    const entry: ProjectRoles = {
      ...value,
      models: value.models ?? this.models(),
    };
    this.data.projectRoles = { ...this.data.projectRoles, [workspace]: entry };
    const pid = readProjectId(workspace);
    if (pid) {
      this.data.projectRolesById = { ...this.data.projectRolesById, [pid]: entry };
    }
    this.write();
  }

  /** 当前工作区文件对应的 runId（最近运行或 checkout 的分支） */
  workspaceHead(workspace: string): string | undefined {
    const pid = readProjectId(workspace);
    return (pid ? this.data.workspaceHeadsById?.[pid] : undefined) ?? this.data.workspaceHeads?.[workspace];
  }

  setWorkspaceHead(workspace: string, runId: string | undefined): void {
    const pid = readProjectId(workspace);
    if (runId) {
      this.data.workspaceHeads = { ...this.data.workspaceHeads, [workspace]: runId };
      if (pid) {
        this.data.workspaceHeadsById = { ...this.data.workspaceHeadsById, [pid]: runId };
      }
    } else {
      if (this.data.workspaceHeads) delete this.data.workspaceHeads[workspace];
      if (pid && this.data.workspaceHeadsById) delete this.data.workspaceHeadsById[pid];
    }
    this.write();
  }

  /** 工作区移动重新定位时同步更新路径索引 */
  relocateWorkspace(oldWorkspace: string, newWorkspace: string): void {
    let dirty = false;
    if (this.data.projectRoles?.[oldWorkspace]) {
      this.data.projectRoles[newWorkspace] = this.data.projectRoles[oldWorkspace];
      if (oldWorkspace !== newWorkspace) delete this.data.projectRoles[oldWorkspace];
      dirty = true;
    }
    if (this.data.workspaceHeads?.[oldWorkspace]) {
      this.data.workspaceHeads[newWorkspace] = this.data.workspaceHeads[oldWorkspace];
      if (oldWorkspace !== newWorkspace) delete this.data.workspaceHeads[oldWorkspace];
      dirty = true;
    }
    if (dirty) this.write();
  }

  lifecycle(): LifecycleSettings {
    return {
      idleDays: this.data.lifecycle?.idleDays ?? DEFAULT_LIFECYCLE_SETTINGS.idleDays,
      archiveDays: this.data.lifecycle?.archiveDays ?? DEFAULT_LIFECYCLE_SETTINGS.archiveDays,
      purgeAttachmentsOnArchive:
        this.data.lifecycle?.purgeAttachmentsOnArchive ?? DEFAULT_LIFECYCLE_SETTINGS.purgeAttachmentsOnArchive,
    };
  }

  setLifecycle(s: LifecycleSettings): LifecycleSettings {
    const idleDays = Math.max(1, Math.floor(Number(s.idleDays) || DEFAULT_LIFECYCLE_SETTINGS.idleDays));
    const archiveDays = Math.max(idleDays + 1, Math.floor(Number(s.archiveDays) || DEFAULT_LIFECYCLE_SETTINGS.archiveDays));
    const next: LifecycleSettings = {
      idleDays,
      archiveDays,
      purgeAttachmentsOnArchive: Boolean(s.purgeAttachmentsOnArchive),
    };
    this.data.lifecycle = next;
    this.write();
    return next;
  }

  lastLifecycleRunAt(): number | undefined {
    return this.data.lastLifecycleRunAt;
  }

  setLastLifecycleRunAt(ts: number): void {
    this.data.lastLifecycleRunAt = ts;
    this.write();
  }

  /** 读取保存的远程设备列表（手动设备与已缓存的平台/指纹元信息，绝不含密码） */
  remoteHosts(): RemoteHost[] {
    return (this.data.remoteHosts ?? []).map((h) => ({ ...h }));
  }

  upsertRemoteHost(host: RemoteHost): RemoteHost[] {
    if (typeof host.id !== 'string' || !host.id.trim() || host.id.trim().toLowerCase() === 'local') {
      throw new Error('设备标识无效或使用了保留字 local');
    }
    const list = this.remoteHosts();
    const clean: RemoteHost = {
      id: host.id,
      label: host.label,
      target: host.target,
      ...(host.port ? { port: host.port } : {}),
      source: host.source,
      ...(host.platform ? { platform: host.platform } : {}),
      ...(host.fingerprint ? { fingerprint: host.fingerprint } : {}),
      ...(host.hidden ? { hidden: true } : {}),
      ...(typeof host.lastConnectedAt === 'number' && Number.isFinite(host.lastConnectedAt)
        ? { lastConnectedAt: host.lastConnectedAt }
        : {}),
      ...(host.hostVersion ? { hostVersion: host.hostVersion } : {}),
    };
    const idx = list.findIndex((h) => h.id === clean.id);
    if (idx >= 0) list[idx] = clean;
    else list.push(clean);
    this.data.remoteHosts = list;
    this.write();
    return list;
  }

  removeRemoteHost(hostId: string): RemoteHost[] {
    const list = this.remoteHosts().filter((h) => h.id !== hostId);
    this.data.remoteHosts = list;
    if (this.data.remoteHostBindings && hostId in this.data.remoteHostBindings) {
      delete this.data.remoteHostBindings[hostId];
    }
    this.write();
    return list;
  }

  remoteHostBinding(hostId: string): RemoteHostBinding | undefined {
    const b = this.data.remoteHostBindings?.[hostId];
    return b ? { ...b } : undefined;
  }

  setRemoteHostBinding(hostId: string, binding: RemoteHostBinding): void {
    this.data.remoteHostBindings = {
      ...this.data.remoteHostBindings,
      [hostId]: {
        target: binding.target,
        hostname: binding.hostname,
        ...(binding.port ? { port: binding.port } : {}),
        ...(binding.user ? { user: binding.user } : {}),
      },
    };
    this.write();
  }

  removeRemoteHostBinding(hostId: string): void {
    if (!this.data.remoteHostBindings || !(hostId in this.data.remoteHostBindings)) return;
    delete this.data.remoteHostBindings[hostId];
    this.write();
  }

  update(defaultChannel?: UpdateChannel): UpdateSettings {
    const stored = this.data.update;
    const channel: UpdateChannel =
      stored?.channel === 'beta' || stored?.channel === 'stable'
        ? stored.channel
        : defaultChannel ?? DEFAULT_UPDATE_SETTINGS.channel;
    return {
      channel,
      source: typeof stored?.source === 'string' ? stored.source : DEFAULT_UPDATE_SETTINGS.source,
      checkIntervalHours:
        typeof stored?.checkIntervalHours === 'number' && Number.isFinite(stored.checkIntervalHours)
          ? Math.max(0, stored.checkIntervalHours)
          : DEFAULT_UPDATE_SETTINGS.checkIntervalHours,
      autoDownload: stored?.autoDownload ?? DEFAULT_UPDATE_SETTINGS.autoDownload,
      serveOnLan: stored?.serveOnLan ?? DEFAULT_UPDATE_SETTINGS.serveOnLan,
    };
  }

  setUpdate(s: UpdateSettings): UpdateSettings {
    if (s?.channel !== 'stable' && s?.channel !== 'beta') {
      throw new Error(`未知更新通道：${String(s?.channel)}`);
    }
    const rawSource = typeof s.source === 'string' ? s.source.trim() : '';
    let source = rawSource;
    if (rawSource) {
      // 校验来源格式（必须是 github:owner/repo、https://github.com/owner/repo、http(s):// 或本机绝对路径）
      const resolved = resolveSourceBase(rawSource);
      if (resolved.kind === 'github') {
        source = resolved.normalized;
      }
    }
    const rawHours = Number(s.checkIntervalHours);
    const checkIntervalHours =
      Number.isFinite(rawHours) && rawHours >= 0 ? rawHours : DEFAULT_UPDATE_SETTINGS.checkIntervalHours;
    const next: UpdateSettings = {
      channel: s.channel,
      source,
      checkIntervalHours,
      autoDownload: Boolean(s.autoDownload),
      serveOnLan: Boolean(s.serveOnLan),
    };
    this.data.update = next;
    this.write();
    return { ...next };
  }

  private write(): void {
    writeJsonAtomic(this.file, this.data);
  }
}
