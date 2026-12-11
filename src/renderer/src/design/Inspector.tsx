/**
 * 本地调整：色板、字号、间距、圆角、密度、组件风格。
 * 全部调用 @shared/design/adjust 生成「相对规格」的补丁，交给上层应用，不调用 Agent。
 */
import { setColor, scaleFont, setComponentStyle, setDensity, setRadius, setSpaceUnit } from '@shared/design/adjust';
import type { ColorTokens, ComponentStyles, DesignSpec, DesignTokens, Patch, SlideSpec } from '@shared/design/types';
import { Section, Segmented } from '../ui';
import { ZeroQuota } from './ZeroQuota';

export const COLOR_LABELS: Record<keyof ColorTokens, string> = {
  bg: '背景',
  surface: '卡片',
  surfaceAlt: '次级底色',
  border: '描边',
  text: '文字',
  textMuted: '次要文字',
  primary: '主色',
  primaryText: '主色上的文字',
  accent: '强调色',
  positive: '涨',
  negative: '跌',
  warning: '警示',
};

const STYLE_OPTIONS: { [K in keyof ComponentStyles]: { label: string; options: { value: ComponentStyles[K]; label: string }[] } } = {
  nav: { label: '导航', options: [{ value: 'sidebar', label: '侧栏' }, { value: 'topbar', label: '顶栏' }, { value: 'rail', label: '图标栏' }] },
  button: { label: '按钮', options: [{ value: 'solid', label: '实心' }, { value: 'outline', label: '描边' }, { value: 'ghost', label: '浅底' }, { value: 'pill', label: '胶囊' }] },
  card: { label: '卡片', options: [{ value: 'flat', label: '平铺' }, { value: 'bordered', label: '描边' }, { value: 'elevated', label: '投影' }] },
  table: { label: '表格', options: [{ value: 'striped', label: '斑马纹' }, { value: 'lined', label: '分隔线' }, { value: 'minimal', label: '极简' }] },
  chart: { label: '图表', options: [{ value: 'line', label: '折线' }, { value: 'area', label: '面积' }, { value: 'bar', label: '柱状' }] },
  input: { label: '输入框', options: [{ value: 'outlined', label: '描边' }, { value: 'filled', label: '填充' }, { value: 'underline', label: '下划线' }] },
};

const DENSITY: { value: DesignTokens['density']; label: string }[] = [
  { value: 'compact', label: '紧凑' },
  { value: 'regular', label: '标准' },
  { value: 'comfortable', label: '宽松' },
];

interface Props {
  spec: DesignSpec | SlideSpec;
  /** 规格相对路径的补丁；mergeKey 相同的连续调整合并为一步撤销 */
  onPatch(patch: Patch, label: string, mergeKey?: string): void;
  onError?(message: string): void;
}

function Slider({ label, value, min, max, step = 1, unit = 'px', onChange }: { label: string; value: number; min: number; max: number; step?: number; unit?: string; onChange(v: number): void }): React.JSX.Element {
  return (
    <label className="dz-slider">
      <span className="dz-slider-label">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} aria-label={label} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="dz-slider-value">
        {value}
        {unit}
      </span>
    </label>
  );
}

export function Inspector({ spec: source, onPatch, onError }: Props): React.JSX.Element {
  const slides = 'slides' in source;
  const spec: DesignSpec = slides
    ? { specVersion: source.specVersion, name: source.name, tokens: source.tokens, components: source.components, pages: [] }
    : source;
  const t = spec.tokens;
  const run = (label: string, mergeKey: string | undefined, f: () => Patch): void => {
    try {
      const p = f();
      if (p.length) onPatch(p, label, mergeKey);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="dz-inspector">
      <div className="dz-inspector-note">
        <span className="muted small">本地调整，不调用 Agent</span>
        <ZeroQuota />
      </div>
      <Section title="色板">
        <div className="dz-colors">
          {(Object.keys(COLOR_LABELS) as (keyof ColorTokens)[]).map((k) => (
            <label key={k} className="dz-color" title={`${COLOR_LABELS[k]} ${t.color[k]}`}>
              <input
                type="color"
                value={t.color[k]}
                aria-label={COLOR_LABELS[k]}
                onChange={(e) => run(`修改${COLOR_LABELS[k]}`, `color:${k}`, () => setColor(spec, k, e.target.value))}
              />
              <span>{COLOR_LABELS[k]}</span>
            </label>
          ))}
        </div>
      </Section>
      <Section title="字号与间距">
        <Slider label="基础字号" value={t.font.baseSize} min={12} max={18} onChange={(v) => run('调整字号', 'font', () => scaleFont(spec, v))} />
        <Slider label="间距单位" value={t.space.unit} min={2} max={8} onChange={(v) => run('调整间距', 'space', () => setSpaceUnit(spec, v))} />
        <Slider label="圆角" value={t.radius.md} min={0} max={24} onChange={(v) => run('调整圆角', 'radius', () => setRadius(spec, v))} />
        <div className="dz-row">
          <span className="dz-slider-label">密度</span>
          <Segmented size="sm" value={t.density} options={DENSITY} onChange={(v) => run('调整密度', undefined, () => setDensity(spec, v))} />
        </div>
      </Section>
      <Section title="组件风格">
        {(Object.keys(STYLE_OPTIONS) as (keyof ComponentStyles)[]).map((k) => {
          if (slides && k === 'nav') return null;
          const o = STYLE_OPTIONS[k];
          return (
            <div key={k} className="dz-row">
              <span className="dz-slider-label">{o.label}</span>
              <Segmented<string>
                size="sm"
                value={spec.components[k]}
                options={o.options as { value: string; label: string }[]}
                onChange={(v) => run(`修改${o.label}风格`, undefined, () => setComponentStyle(spec, k, v as never))}
              />
            </div>
          );
        })}
      </Section>
    </div>
  );
}
