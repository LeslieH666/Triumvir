import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { AgentModels, ModelOption } from '@shared/types';

const execFileP = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

/** Antigravity agentapi 支持的模型简称（agentapi new-conversation --model=…） */
const GEMINI_MODELS: ModelOption[] = [
  { value: 'pro', label: 'Gemini Pro', description: '能力最强，适合复杂任务' },
  { value: 'flash', label: 'Gemini Flash', description: '速度与能力平衡' },
  { value: 'flash_lite', label: 'Gemini Flash-Lite', description: '最快、最省' },
];

let cache: Promise<AgentModels> | null = null;

/** 列出三家可选模型。Claude、Codex 从各自运行时实时读取；结果缓存，refresh 时重新读取 */
export function listModels(refresh = false): Promise<AgentModels> {
  if (!cache || refresh) {
    cache = Promise.all([claudeModels(), codexModels()]).then(([claude, codex]) => ({
      claude: [{ value: '', label: '默认', description: '跟随 Claude 设置' }, ...claude],
      codex: [{ value: '', label: '默认', description: '跟随 ~/.codex/config.toml' }, ...codex],
      antigravity: [{ value: '', label: '默认', description: '跟随 Antigravity 设置' }, ...GEMINI_MODELS],
    }));
    cache.catch(() => (cache = null));
  }
  return cache;
}

async function claudeModels(): Promise<ModelOption[]> {
  // 不发送任何提示词：只启动运行时、读取模型列表后关闭
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  async function* prompt(): AsyncGenerator<never> {
    await hold;
  }
  const q = query({ prompt: prompt(), options: { settingSources: [] } });
  try {
    const list = await withTimeout(q.supportedModels(), 20000);
    return list
      .filter((m) => m.value !== 'default')
      .map((m) => ({ value: m.value, label: m.displayName, description: m.description }));
  } catch {
    return [
      { value: 'opus', label: 'Opus' },
      { value: 'sonnet', label: 'Sonnet' },
      { value: 'haiku', label: 'Haiku' },
    ];
  } finally {
    release();
    q.close();
  }
}

async function codexModels(): Promise<ModelOption[]> {
  const bin = codexBinary();
  if (!bin) return [];
  try {
    const { stdout } = await execFileP(bin, ['debug', 'models'], { timeout: 20000, maxBuffer: 20 * 1024 * 1024 });
    const data = JSON.parse(stdout) as {
      models: { slug: string; display_name?: string; description?: string; visibility?: string }[];
    };
    return data.models
      .filter((m) => m.visibility !== 'hide')
      .map((m) => ({ value: m.slug, label: m.display_name ?? m.slug, description: m.description }));
  } catch {
    return [];
  }
}

/** SDK 自带的 codex 二进制：node_modules/@openai/codex-<平台>-<架构>/vendor/<triple>/bin/codex */
function codexBinary(): string | null {
  try {
    const pkgDir = dirname(requireFromHere.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
    const vendor = join(pkgDir, 'vendor');
    for (const triple of readdirSync(vendor)) {
      const bin = join(vendor, triple, 'bin', 'codex');
      if (existsSync(bin)) return bin;
    }
  } catch {
    // 找不到平台包
  }
  return null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
