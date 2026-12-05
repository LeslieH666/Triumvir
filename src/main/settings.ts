import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { AgentId, ModelSettings } from '@shared/types';

interface Settings {
  models: ModelSettings;
}

/** 平台设置（目前只有每个 Agent 的模型选择），存于 userData/settings.json */
export class SettingsStore {
  private data: Settings = { models: {} };

  constructor(private readonly file: string) {
    if (existsSync(file)) {
      try {
        this.data = { models: {}, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Settings>) };
      } catch {
        // 损坏时使用默认值
      }
    }
  }

  models(): ModelSettings {
    return { ...this.data.models };
  }

  model(agent: AgentId): string | undefined {
    return this.data.models[agent] || undefined;
  }

  setModel(agent: AgentId, model: string): ModelSettings {
    if (model) this.data.models[agent] = model;
    else delete this.data.models[agent];
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    return this.models();
  }
}
