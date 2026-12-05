import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { AgentId, AgentModels, EffortOption, ModelChoice, ModelOption } from '@shared/types';
import { languageServerCall, type Endpoint } from './antigravity';

const execFileP = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

const EFFORT_LABEL: Record<string, string> = {
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: '极限',
  persistent: '持续',
};
const effort = (v: string): EffortOption => ({ value: v, label: EFFORT_LABEL[v] ?? v });

/** Antigravity 未运行时的兜底：agentapi 支持的模型简称 */
const GEMINI_FALLBACK: ModelOption[] = [
  { value: 'pro', label: 'Gemini Pro', description: 'Antigravity 未运行，打开后可获取完整模型列表' },
  { value: 'flash', label: 'Gemini Flash' },
  { value: 'flash_lite', label: 'Gemini Flash-Lite' },
];

let cache: Promise<AgentModels> | null = null;

/** 列出三家可选模型与思考强度，均从各自运行时实时读取；结果缓存，refresh 时重新读取 */
export function listModels(refresh = false): Promise<AgentModels> {
  if (!cache || refresh) {
    cache = Promise.all([claudeModels(), codexModels(), geminiModels()]).then(([claude, codex, gemini]) => ({
      claude,
      codex,
      antigravity: gemini,
    }));
    cache.catch(() => (cache = null));
  }
  return cache;
}

/** 把用户选择转换为传给 Agent 的参数（Antigravity 的思考强度体现在模型 ID 上） */
export async function resolveModel(agent: AgentId, choice: ModelChoice | undefined): Promise<ModelChoice> {
  if (!choice?.model && !choice?.effort) return {};
  if (agent !== 'antigravity') return { model: choice.model || undefined, effort: choice.effort || undefined };
  const options = (await listModels())[agent];
  const opt = options.find((o) => o.value === choice.model);
  // 不在列表中的值（如旧版的 flash / pro 简称）原样交给 agentapi
  if (!opt) return { model: choice.model || undefined };
  if (!opt.value) return {};
  const eff = opt.efforts?.find((e) => e.value === (choice.effort || opt.defaultEffort)) ?? opt.efforts?.[0];
  return { model: eff?.modelId ?? opt.value };
}

// ---------- Claude ----------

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
    return list.map((m) => ({
      value: m.value === 'default' ? '' : m.value,
      label: m.value === 'default' ? '默认' : m.displayName,
      description: m.value === 'default' ? `跟随 Claude 设置 · ${m.description}` : m.description,
      efforts: m.supportsEffort ? m.supportedEffortLevels?.map(effort) : undefined,
    }));
  } catch {
    return [{ value: '', label: '默认', description: '跟随 Claude 设置' }];
  } finally {
    release();
    q.close();
  }
}

// ---------- Codex ----------

async function codexModels(): Promise<ModelOption[]> {
  const bin = codexBinary();
  const fallback: ModelOption[] = [{ value: '', label: '默认', description: '跟随 Codex 设置' }];
  if (!bin) return fallback;
  try {
    const { stdout } = await execFileP(bin, ['debug', 'models'], {
      timeout: 20000, maxBuffer: 20 * 1024 * 1024, windowsHide: true,
    });
    const data = JSON.parse(stdout) as {
      models: {
        slug: string;
        display_name?: string;
        description?: string;
        visibility?: string;
        default_reasoning_level?: string;
        supported_reasoning_levels?: { effort: string }[];
      }[];
    };
    const toOption = (m: (typeof data.models)[number]): ModelOption => ({
      value: m.slug,
      label: m.display_name ?? m.slug,
      description: m.description,
      efforts: m.supported_reasoning_levels?.map((r) => effort(r.effort)),
      defaultEffort: m.default_reasoning_level,
    });
    const listed = data.models.filter((m) => m.visibility !== 'hide');
    // “默认”沿用 config.toml 中的模型，思考强度也按该模型提供
    const configured = codexConfiguredModel();
    const base = data.models.find((m) => m.slug === configured);
    const def: ModelOption = {
      ...(base ? toOption(base) : {}),
      value: '',
      label: '默认',
      description: `跟随 Codex 设置${configured ? `（${base?.display_name ?? configured}）` : ''}`,
    };
    return [def, ...listed.map(toOption)];
  } catch {
    return fallback;
  }
}

function codexConfiguredModel(): string | undefined {
  try {
    return readFileSync(join(homedir(), '.codex', 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m)?.[1];
  } catch {
    return undefined;
  }
}

/** SDK 自带的 codex 二进制：node_modules/@openai/codex-<平台>-<架构>/vendor/<triple>/bin/codex */
export function codexBinary(): string | null {
  try {
    const sdkRequire = createRequire(import.meta.resolve('@openai/codex-sdk'));
    const codexRequire = createRequire(sdkRequire.resolve('@openai/codex/package.json'));
    const pkgDir = dirname(codexRequire.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
    const vendor = join(pkgDir, 'vendor');
    for (const triple of readdirSync(vendor)) {
      const bin = join(vendor, triple, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
      if (existsSync(bin)) return bin;
    }
  } catch {
    // 找不到平台包
  }
  return null;
}

// ---------- Gemini（Antigravity） ----------

interface ClientModelConfig {
  label: string;
  modelId?: string;
  tagTitle?: string;
}

const LEVEL = /^(.*?)\s*\((low|medium|high|xhigh|max)\)$/i;

/**
 * 与 Antigravity 模型选择器一致：GetCascadeModelConfigData 的 clientModelConfigs。
 * “Gemini 4 Neon (High)” 拆成模型 “Gemini 4 Neon” + 思考强度 “High”；只保留 Gemini 系列（Claude 由 Claude 自己负责）。
 */
export async function geminiModels(signal?: AbortSignal, endpoint?: Endpoint): Promise<ModelOption[]> {
  const head: ModelOption = { value: '', label: '默认', description: '跟随 Antigravity 设置' };
  let configs: ClientModelConfig[];
  try {
    configs = (await languageServerCall<{ clientModelConfigs?: ClientModelConfig[] }>('GetCascadeModelConfigData', {}, signal, endpoint))
      .clientModelConfigs ?? [];
  } catch {
    signal?.throwIfAborted();
    return [head, ...GEMINI_FALLBACK];
  }
  const families = new Map<string, ModelOption>();
  for (const c of configs) {
    if (!c.modelId?.startsWith('gemini')) continue;
    const m = c.label.match(LEVEL);
    if (!m) {
      families.set(c.modelId, { value: c.modelId, label: c.label });
      continue;
    }
    const [, name, level] = m;
    const key = c.modelId.replace(new RegExp(`-${level}$`, 'i'), '');
    const fam = families.get(key) ?? { value: key, label: name, efforts: [] };
    fam.efforts!.push({ ...effort(level.toLowerCase()), modelId: c.modelId });
    families.set(key, fam);
  }
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  for (const f of families.values()) {
    f.efforts?.sort((a, b) => order.indexOf(a.value) - order.indexOf(b.value));
    f.defaultEffort = f.efforts?.some((e) => e.value === 'high') ? 'high' : f.efforts?.[0]?.value;
  }
  return families.size ? [head, ...families.values()] : [head, ...GEMINI_FALLBACK];
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
