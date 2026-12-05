import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  DEFAULT_ROLES,
  type AgentId,
  type ModelChoice,
  type ModelSettings,
  type PermissionMode,
  type RoleAssignment,
  type RoleScores,
  type RoleSettings,
  type ThemeMode,
} from '@shared/types';

/** 某个项目最近一次方案评审的结论，之后在同一项目里的对话直接沿用 */
export interface ProjectRoles {
  roles: RoleAssignment;
  scores?: RoleScores;
  at: number;
}

interface Settings {
  models: ModelSettings;
  theme?: ThemeMode;
  permissionMode?: PermissionMode;
  roles?: RoleSettings;
  projectRoles?: Record<string, ProjectRoles>;
}

/** 平台设置（每个 Agent 的模型与思考强度、外观），存于 userData/settings.json */
export class SettingsStore {
  private data: Settings = { models: {} };

  constructor(private readonly file: string) {
    if (existsSync(file)) {
      try {
        this.data = { models: {}, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Settings>) };
        // 旧格式：models[agent] 为模型字符串
        for (const [k, v] of Object.entries(this.data.models)) {
          if (typeof v === 'string') this.data.models[k as AgentId] = { model: v };
        }
      } catch {
        // 损坏时使用默认值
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

  projectRoles(workspace: string): ProjectRoles | undefined {
    return this.data.projectRoles?.[workspace];
  }

  setProjectRoles(workspace: string, value: ProjectRoles): void {
    this.data.projectRoles = { ...this.data.projectRoles, [workspace]: value };
    this.write();
  }

  private write(): void {
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
}
