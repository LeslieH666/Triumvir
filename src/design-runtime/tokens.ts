/**
 * 把设计规格里的 tokens 映射为 CSS 变量（--ds-*）。
 * 所有值都在这里做一次清洗：颜色只接受十六进制，数值限制范围，字体去掉可能打破声明的字符，
 * 这样即使 Agent 给出异常值，也只会影响观感，不会注入额外的 CSS。
 */
import type { ColorTokens, DesignTokens } from '@shared/design/types';

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export const COLOR_KEYS: (keyof ColorTokens)[] = [
  'bg',
  'surface',
  'surfaceAlt',
  'border',
  'text',
  'textMuted',
  'primary',
  'primaryText',
  'accent',
  'positive',
  'negative',
  'warning',
];

const FALLBACK_COLORS: Record<'light' | 'dark', ColorTokens> = {
  light: {
    bg: '#f6f7f9',
    surface: '#ffffff',
    surfaceAlt: '#f0f2f5',
    border: '#e2e5ea',
    text: '#14171c',
    textMuted: '#69707d',
    primary: '#2f6bff',
    primaryText: '#ffffff',
    accent: '#7a5af8',
    positive: '#12a150',
    negative: '#e5484d',
    warning: '#d97706',
  },
  dark: {
    bg: '#0d1015',
    surface: '#151a21',
    surfaceAlt: '#1b212a',
    border: '#262d38',
    text: '#e7eaef',
    textMuted: '#8a93a3',
    primary: '#4c8dff',
    primaryText: '#ffffff',
    accent: '#a78bfa',
    positive: '#2fbf71',
    negative: '#f0565c',
    warning: '#f0a63a',
  },
};

export const isHex = (v: unknown): v is string => typeof v === 'string' && HEX.test(v.trim());
export const kebab = (s: string): string => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

const num = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

/** 字体栈：只保留字母、数字、空格、引号、逗号、连字符和中日韩字符；空白统一为单个空格 */
export function cleanFontFamily(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  // 空白统一成空格：换行会让带引号的字体名在 CSS 里变成未闭合的字符串
  const s = v.replace(/[^\p{L}\p{N}\s'",\-_.]/gu, '').replace(/\s+/g, ' ').trim();
  return s || fallback;
}

const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif`;
const MONO = `'SF Mono', ui-monospace, Menlo, Consolas, monospace`;

const DENSITY = {
  compact: { gap: 2, pad: 2.5, row: 28 },
  regular: { gap: 3, pad: 4, row: 34 },
  comfortable: { gap: 4, pad: 5, row: 42 },
} as const;

const SHADOW = {
  none: 'none',
  subtle: '0 1px 2px rgba(0,0,0,.06), 0 2px 8px rgba(0,0,0,.05)',
  strong: '0 2px 6px rgba(0,0,0,.12), 0 12px 32px rgba(0,0,0,.16)',
} as const;

/** tokens → CSS 变量表（键含 `--` 前缀） */
export function tokensToVars(tokens: DesignTokens): Record<string, string> {
  const mode = tokens?.mode === 'light' ? 'light' : 'dark';
  const vars: Record<string, string> = {};
  const fb = FALLBACK_COLORS[mode];
  for (const k of COLOR_KEYS) {
    const v = tokens?.color?.[k];
    vars[`--ds-color-${kebab(k)}`] = isHex(v) ? v.trim() : fb[k];
  }
  const f = tokens?.font ?? ({} as DesignTokens['font']);
  const base = num(f.baseSize, 10, 22, 14);
  const scale = num(f.scale, 1.05, 1.6, 1.25);
  vars['--ds-font'] = cleanFontFamily(f.family, SANS);
  vars['--ds-mono'] = cleanFontFamily(f.mono, MONO);
  vars['--ds-fs'] = `${base}px`;
  vars['--ds-fs-sm'] = `${Math.round((base / scale) * 10) / 10}px`;
  vars['--ds-fs-h3'] = `${Math.round(base * scale * 10) / 10}px`;
  vars['--ds-fs-h2'] = `${Math.round(base * scale * scale * 10) / 10}px`;
  vars['--ds-fs-h1'] = `${Math.round(base * scale ** 3 * 10) / 10}px`;
  vars['--ds-w-regular'] = String(Math.round(num(f.weightRegular, 300, 600, 400)));
  vars['--ds-w-bold'] = String(Math.round(num(f.weightBold, 500, 900, 600)));

  const d = DENSITY[tokens?.density] ?? DENSITY.regular;
  const unit = num(tokens?.space?.unit, 2, 8, 4);
  vars['--ds-space'] = `${unit}px`;
  vars['--ds-gap'] = `${unit * d.gap}px`;
  vars['--ds-pad'] = `${unit * d.pad}px`;
  vars['--ds-row-h'] = `${d.row}px`;

  const r = tokens?.radius ?? ({} as DesignTokens['radius']);
  vars['--ds-radius-sm'] = `${num(r.sm, 0, 32, 4)}px`;
  vars['--ds-radius-md'] = `${num(r.md, 0, 40, 8)}px`;
  vars['--ds-radius-lg'] = `${num(r.lg, 0, 48, 12)}px`;
  vars['--ds-shadow'] = SHADOW[tokens?.shadow] ?? SHADOW.subtle;
  vars['color-scheme'] = mode;
  return vars;
}

/** 读取 token 路径（如 color.primary）对应的已清洗值；不存在时返回空串 */
export function tokenValue(tokens: DesignTokens, path: string): string {
  const [group, key] = path.split('.');
  const vars = tokensToVars(tokens);
  if (group === 'color' && key) return vars[`--ds-color-${kebab(key)}`] ?? '';
  if (group === 'font') return { family: vars['--ds-font'], mono: vars['--ds-mono'], baseSize: vars['--ds-fs'] }[key] ?? '';
  if (group === 'radius') return vars[`--ds-radius-${key}`] ?? '';
  if (group === 'space') return vars['--ds-space'];
  return '';
}
