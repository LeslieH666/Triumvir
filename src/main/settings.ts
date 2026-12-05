import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { AgentId, ModelChoice, ModelSettings, ThemeMode } from '@shared/types';

interface Settings {
  models: ModelSettings;
  theme?: ThemeMode;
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

  private write(): void {
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
}
