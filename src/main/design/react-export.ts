import { join } from 'node:path';
import { customScopeId, sanitizeCustomHtml, scopeCustomCss } from '@shared/design/sanitize';
import type { BlockType, DesignSpec, MockData } from '@shared/design/types';

const BLOCKS: Record<BlockType, string> = {
  header: `return <header><h1>{block.title ?? pageName}</h1><p>{text(block.props?.subtitle)}</p>
    {strings(block.props?.actions).map((action, i) => <button key={i} type="button">{action}</button>)}</header>;`,
  'kpi-row': `return <div className="tiles">{records(data).map((row, i) => <article key={i}>
    <small>{text(row.label)}</small><strong>{text(row.value)}</strong>
    {typeof row.delta === 'number' && <span data-sign={row.delta >= 0 ? 'up' : 'down'}>{row.delta}%</span>}
  </article>)}</div>;`,
  'line-chart': 'return <Chart data={data} kind="line" />;',
  'area-chart': 'return <Chart data={data} kind="area" />;',
  'candle-chart': 'return <Chart data={data} kind="candle" />;',
  'bar-chart': 'return <Chart data={data} kind="bar" />;',
  donut: 'return <Chart data={data} kind="donut" />;',
  table: `const model = object(data);
  const rows = records(data);
  const columns = Array.isArray(model.columns) ? model.columns.map(text) : Object.keys(rows[0] ?? {});
  const cells = Array.isArray(model.rows) ? model.rows.filter(Array.isArray) : rows.map((row) => columns.map((key) => row[key]));
  return <div className="table"><table><thead><tr>{columns.map((col, i) => <th scope="col" key={i}>{col}</th>)}</tr></thead>
    <tbody>{cells.slice(0, Number(block.props?.rows ?? 12)).map((row, i) => <tr key={i}>
      {row.map((cell, j) => <td key={j}>{text(cell)}</td>)}
    </tr>)}</tbody></table></div>;`,
  watchlist: `return <ul>{records(data).map((row, i) => <li className="row" key={i}>
    <strong>{text(row.symbol)}</strong><span>{text(row.name)}</span><span>{text(row.price)}</span>
    {typeof row.change === 'number' && <span data-sign={row.change >= 0 ? 'up' : 'down'}>{row.change}%</span>}
  </li>)}</ul>;`,
  'order-form': `const [side, setSide] = useState('买入');
  return <form onSubmit={(event) => event.preventDefault()}>
    <div role="group" aria-label="委托方向">{['买入', '卖出'].map((value) => <button key={value} type="button"
      aria-pressed={side === value} onClick={() => setSide(value)}>{value}</button>)}</div>
    <p>{text(block.props?.symbol)}</p>
    <label>委托价格 <input type="number" min="0" step="0.01" defaultValue={text(block.props?.price)} /></label>
    <label>委托数量 <input type="number" min="0" step="1" defaultValue={text(block.props?.quantity)} /></label>
    <button type="submit">{text(block.props?.submit) || side}</button>
  </form>;`,
  'news-list': `return <ul>{Array.isArray(data) && data.map((item: unknown, i: number) => {
    const row = object(item);
    return <li key={i}><strong>{text(row.title ?? item)}</strong>
      <small>{[row.source, row.time, row.tag].map(text).filter(Boolean).join(' · ')}</small></li>;
  })}</ul>;`,
  tabs: `const [active, select] = useState(Number(block.props?.active ?? 0));
  const labels = strings(block.props?.tabs);
  const names = labels.length ? labels : (block.children ?? []).map((child, i) => child.title ?? ('标签 ' + (i + 1)));
  return <><div role="group" aria-label="标签页">{names.map((name, i) => <button type="button" key={i}
    aria-pressed={i === active} onClick={() => select(i)}>{name}</button>)}</div>
    {renderChildren(names.length === block.children?.length ? block.children.slice(active, active + 1) : block.children)}
  </>;`,
  'card-grid': `return <div className="tiles" style={{ gridTemplateColumns: 'repeat(' +
    Math.min(6, Math.max(1, Math.round(Number(block.props?.columns) || 3))) + ', minmax(0, 1fr))' }}>
    {records(data).map((row, i) => <article key={i}>
      <strong>{text(row.title)}</strong><span>{text(row.value)}</span><small>{text(row.desc)}</small>
    </article>)}
  </div>;`,
  text: `const variant = block.props?.variant;
  const Tag = variant === 'h1' || variant === 'h2' || variant === 'h3' ? variant : 'p';
  return <Tag>{text(block.props?.text ?? block.title) || text(data)}</Tag>;`,
  stack: 'return <div className="stack">{renderChildren(block.children)}</div>;',
  grid: 'return <div className="grid">{renderChildren(block.children, true)}</div>;',
  custom: `return block.customId ? <Custom id={block.customId} title={block.title ?? '自定义组件'} /> : null;`,
};

const BLOCK_PROPS = `import type { ReactNode } from 'react';
export interface Block {
  id: string;
  type: string;
  title?: string;
  span?: number;
  dataKey?: string;
  props?: Record<string, string | number | boolean | string[]>;
  customId?: string;
  children?: Block[];
}
export interface BlockProps {
  block: Block;
  data: unknown;
  pageName: string;
  renderChildren: (blocks: Block[] | undefined, grid?: boolean) => ReactNode;
}
export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const records = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(object) : [];
export const text = (value: unknown): string =>
  typeof value === 'number' || typeof value === 'string' ? String(value) : '';
export const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(text) : [];
`;

const CHART = `import { object, records, text } from '../block';
const chartColors = ['var(--ds-color-primary)', 'var(--ds-color-accent)', 'var(--ds-color-warning)', 'var(--ds-color-positive)'];
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export function Chart({ data, kind }: { data: unknown; kind: 'line' | 'area' | 'candle' | 'bar' | 'donut' }) {
  const model = object(data);
  const items = records(data);
  const values = Array.isArray(data) ? data.filter(finite) : [];
  const candles = items.flatMap(({ o, h, l, c }) => finite(o) && finite(h) && finite(l) && finite(c) ? [{ o, h, l, c }] : []);
  const labeled = items.flatMap((item) => finite(item.value) ? [{ value: item.value, label: text(item.label ?? item.name) }] : []);
  const series = records(model.series).flatMap((row) => Array.isArray(row.values) ? [row.values.filter(finite)] : []);
  const lines = series.length ? series : [values.length ? values : labeled.map((item) => item.value)];
  const samples = kind === 'candle' ? candles.flatMap(({ h, l }) => [h, l]) : lines.flat();
  const low = Math.min(...samples, ...(kind === 'bar' ? [0] : []));
  const high = Math.max(...samples, ...(kind === 'bar' ? [0] : []));
  const y = (n: number) => 150 - (n - low) / (high - low || 1) * 135;
  if (!samples.length) return <p>暂无图表数据</p>;
  if (kind === 'donut') {
    const parts = (labeled.length ? labeled : lines[0].map((value, i) => ({ label: String(i + 1), value })))
      .filter(({ value }) => value > 0);
    const total = parts.reduce((sum, part) => sum + part.value, 0);
    let offset = 0;
    return <div className="donut"><svg viewBox="0 0 100 100" aria-hidden="true">
      {parts.map((part, i) => {
        const start = offset;
        const length = part.value / total * 100;
        offset += length;
        return <circle key={i} cx="50" cy="50" r="38" pathLength="100" fill="none" strokeWidth="16"
          stroke={chartColors[i % chartColors.length]} strokeDasharray={length + ' 100'} strokeDashoffset={-start}
          transform="rotate(-90 50 50)" />;
      })}
    </svg><ul>{parts.map((part, i) => <li key={i}>{part.label} · {part.value}</li>)}</ul></div>;
  }
  return <svg className="chart" viewBox="0 0 320 165" role="img" aria-label="数据图表" preserveAspectRatio="none">
    {kind === 'candle' && candles.map((item, i) => {
      const width = 300 / candles.length;
      const x = 10 + width * (i + 0.5);
      const color = item.c >= item.o ? 'var(--ds-color-positive)' : 'var(--ds-color-negative)';
      return <g key={i}><line x1={x} x2={x} y1={y(item.h)} y2={y(item.l)} stroke={color} />
        <rect x={x - width / 3} y={Math.min(y(item.o), y(item.c))} width={2 * width / 3}
          height={Math.max(1, Math.abs(y(item.o) - y(item.c)))} fill={color} /></g>;
    })}
    {kind === 'bar' && lines[0].map((value, i) => {
      const width = 300 / lines[0].length;
      return <rect key={i} x={10 + i * width} y={Math.min(y(0), y(value))} width={width * 0.7}
        height={Math.abs(y(value) - y(0))} fill={chartColors[0]} />;
    })}
    {(kind === 'line' || kind === 'area') && lines.map((line, i) => {
      const x = (index: number) => 10 + 300 * index / Math.max(1, line.length - 1);
      const points = line.map((value, j) => x(j) + ',' + y(value)).join(' ');
      const color = chartColors[i % chartColors.length];
      return <g key={i}>{kind === 'area' && <polygon points={'10,150 ' + points + ' ' + x(line.length - 1) + ',150'}
        fill={color} opacity="0.22" />}<polyline points={points} fill="none" stroke={color} strokeWidth="2" /></g>;
    })}
  </svg>;
}
`;

const CUSTOM_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">`;
const CUSTOM = `import { custom } from '../content';
export function Custom({ id, title }: { id: string; title: string }) {
  const component = custom.find((entry) => entry.id === id);
  if (!component) return null;
  const csp = ${JSON.stringify(CUSTOM_CSP)};
  const source = csp + '<style>' + component.css + '</style><div data-custom-id="' + component.scopeId + '">' + component.html + '</div>';
  return <iframe className="custom" title={title} sandbox="" srcDoc={source} />;
}
`;

const STYLES = `
* { box-sizing: border-box }
body { margin: 0; background: var(--ds-color-bg); color: var(--ds-color-text); font: var(--ds-weight-regular) var(--ds-font-size)/1.5 var(--ds-font) }
h1, h2, h3, p { margin: 0 0 var(--ds-space) }
h1 { font-size: calc(var(--ds-font-size) * var(--ds-scale) * var(--ds-scale)) }
h2 { font-size: calc(var(--ds-font-size) * var(--ds-scale)) }
strong, th { font-weight: var(--ds-weight-bold) }
small { display: block; color: var(--ds-color-text-muted) }
.shell { min-height: 100vh }
.layout-sidebar, .layout-split { display: grid; grid-template-columns: minmax(10rem, 18%) minmax(0, 1fr) }
.nav-rail.layout-sidebar { grid-template-columns: minmax(7rem, 12%) minmax(0, 1fr) }
.nav-topbar { display: block }
nav, main { padding: var(--ds-gap) }
nav { background: var(--ds-color-surface); border: 1px solid var(--ds-color-border) }
nav button { margin: var(--ds-space) }
nav strong { display: block; margin: var(--ds-space) }
main { max-width: 100rem; margin: 0 auto }
.stack, .grid, .tiles { display: grid; gap: var(--ds-gap) }
.tiles { grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr)) }
.grid { grid-template-columns: repeat(12, minmax(0, 1fr)) }
article, section { min-width: 0; padding: var(--ds-gap); background: var(--ds-color-surface); border-radius: var(--ds-radius-md) }
article strong { display: block }
.card-bordered section, .card-bordered article { border: 1px solid var(--ds-color-border) }
.card-elevated section, .card-elevated article { box-shadow: var(--ds-shadow) }
.type-stack, .type-grid { background: transparent; padding: 0 }
button, input { padding: calc(var(--ds-space) * 1.5) calc(var(--ds-space) * 2); font: inherit; border: 1px solid var(--ds-color-border); border-radius: var(--ds-radius-sm) }
button { cursor: pointer; color: var(--ds-color-primary-text); background: var(--ds-color-primary) }
.button-outline button, .button-ghost button, button[aria-pressed="false"] { background: transparent; color: var(--ds-color-text) }
.button-ghost button { border-color: transparent }
.button-pill button { border-radius: 999px }
input { color: inherit; background: var(--ds-color-bg) }
.input-filled input { background: var(--ds-color-surface-alt); border-color: transparent }
.input-underline input { border-width: 0 0 1px; border-radius: 0 }
form, label { display: grid; gap: var(--ds-space) }
ul { padding: 0; margin: 0; list-style: none }
li, th, td { padding: calc(var(--ds-space) * 2) }
.row { display: flex; gap: var(--ds-gap); justify-content: space-between; font-family: var(--ds-mono) }
.table { overflow: auto }
table { border-collapse: collapse; width: 100%; text-align: left }
.table-lined th, .table-lined td { border-bottom: 1px solid var(--ds-color-border) }
.table-striped tbody tr:nth-child(odd) { background: var(--ds-color-surface-alt) }
[data-sign="up"] { color: var(--ds-color-positive) }
[data-sign="down"] { color: var(--ds-color-negative) }
.chart, .custom { width: 100%; height: 12rem; border: 0 }
.donut { display: flex; align-items: center }
.donut svg { width: 10rem }
@media (max-width: 680px) {
  .layout-sidebar, .layout-split, .nav-rail.layout-sidebar { display: block }
  .grid { display: flex; flex-direction: column }
}
`;

export function reactFiles(spec: DesignSpec, mockData: MockData): Map<string, string> {
  const { tokens } = spec;
  const colors = Object.fromEntries(Object.entries(tokens.color).map(([key, val]) => [
    '--ds-color-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase()), val,
  ]));
  const vars = {
    ...colors, 'color-scheme': tokens.mode,
    '--ds-font': tokens.font.family, '--ds-mono': tokens.font.mono, '--ds-font-size': `${tokens.font.baseSize}px`,
    '--ds-scale': tokens.font.scale, '--ds-weight-regular': tokens.font.weightRegular, '--ds-weight-bold': tokens.font.weightBold,
    '--ds-space': `${tokens.space.unit}px`,
    '--ds-gap': `${tokens.space.unit * { compact: 2, regular: 3, comfortable: 4 }[tokens.density]}px`,
    '--ds-radius-sm': `${tokens.radius.sm}px`, '--ds-radius-md': `${tokens.radius.md}px`, '--ds-radius-lg': `${tokens.radius.lg}px`,
    '--ds-shadow': { none: 'none', subtle: '0 2px 8px #0002', strong: '0 12px 32px #0004' }[tokens.shadow],
  };
  const flatTokens: Record<string, string> = {
    ...Object.fromEntries(Object.entries(tokens.color).map(([name, value]) => [`color.${name}`, value])),
    ...Object.fromEntries(Object.entries(tokens.radius).map(([name, value]) => [`radius.${name}`, `${value}px`])),
    'space.unit': `${tokens.space.unit}px`, 'font.family': tokens.font.family,
    'font.mono': tokens.font.mono, 'font.baseSize': `${tokens.font.baseSize}px`,
  };
  const resolveToken = (name: string): string | undefined => flatTokens[name];
  const custom = (spec.custom ?? []).map(({ id, html, css }) => ({
    id, scopeId: customScopeId(id),
    html: sanitizeCustomHtml(html, resolveToken),
    css: scopeCustomCss(css, id, resolveToken),
  }));
  const packageJson = { name: 'triumvir-design-export', private: true, type: 'module',
    scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
    devDependencies: { vite: '^8.4.1', '@types/react': '^19.3.3', '@types/react-dom': '^19.3.0', typescript: '^7.0.2' },
  };
  const kinds = Object.keys(BLOCKS) as BlockType[];
  const componentName = (kind: string): string => kind.split('-').map((word) => word[0].toUpperCase() + word.slice(1)).join('') + 'Block';
  const map = new Map<string, string>([
    ['package.json', JSON.stringify(packageJson, null, 2) + '\n'],
    ['.node-version', '26.13.0\n'],
    ['index.html', '<!doctype html>\n<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Triumvir Design</title><div id="root"></div><script type="module" src="/src/main.tsx"></script></html>\n'],
    ['tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler',
      lib: ['ES2023', 'DOM', 'DOM.Iterable'], types: ['vite/client'],
      jsx: 'react-jsx', strict: true, skipLibCheck: true, noEmit: true }, include: ['src'] }, null, 2) + '\n'],
    [join('src', 'block.ts'), BLOCK_PROPS],
    [join('src', 'components', 'Chart.tsx'), CHART],
    [join('src', 'components', 'Custom.tsx'), CUSTOM],
    [join('src', 'style.css'), ':root {\n' + Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`).join('\n') + '\n}\n' + STYLES],
    [join('src', 'content.ts'), `import type { Block } from './block';
export const pages: { id: string; name: string; layout: string; blocks: Block[] }[] = ${JSON.stringify(spec.pages, null, 2)};
export const componentStyles = ${JSON.stringify(spec.components)};
export const mockData: Record<string, unknown> = ${JSON.stringify(mockData, null, 2)};
export const custom: { id: string; scopeId: string; html: string; css: string }[] = ${JSON.stringify(custom, null, 2)};
export const title = ${JSON.stringify(spec.name)};
`],
    [join('src', 'main.tsx'), `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Block } from './block';
import { pages, mockData, componentStyles, title } from './content';
import './style.css';
${kinds.map((kind) => `import { ${componentName(kind)} } from './components/${componentName(kind)}';`).join('\n')}
const components = { ${kinds.map((kind) => `'${kind}': ${componentName(kind)}`).join(', ')} };
function App() {
  const [active, setActive] = useState(pages[0].id);
  const page = pages.find((entry) => entry.id === active) ?? pages[0];
  function renderChildren(blocks: Block[] | undefined, grid = false): React.ReactNode {
    return blocks?.map((block) => {
      const Component = components[block.type as keyof typeof components];
      return <section key={block.id} className={'type-' + block.type} style={grid ? { gridColumn: 'span ' + (block.span ?? 12) } : {}}>
        {block.title && !['header', 'text'].includes(block.type) && <h2>{block.title}</h2>}
        <Component block={block} data={block.dataKey && mockData[block.dataKey]} pageName={page.name} renderChildren={renderChildren} />
      </section>;
    });
  }
  const styles = Object.entries(componentStyles).map(([key, value]) => key + '-' + value).join(' ');
  return <div className={'shell layout-' + page.layout + ' ' + styles}>
    <nav aria-label="设计页面"><strong>{title}</strong>{pages.map((entry) =>
      <button key={entry.id} type="button" aria-pressed={entry.id === active} onClick={() => setActive(entry.id)}>{entry.name}</button>)}</nav>
    <main className="stack" key={active}>{renderChildren(page.blocks)}</main>
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
`],
  ]);
  for (const kind of kinds) {
    const name = componentName(kind);
    map.set(join('src', 'components', name + '.tsx'), `import React, { useState } from 'react';
import { object, records, text, strings, type BlockProps } from '../block';
${BLOCKS[kind].includes('<Chart') ? "import { Chart } from './Chart';\n" : ''}${kind === 'custom' ? "import { Custom } from './Custom';\n" : ''}
export function ${name}({ block, data, pageName, renderChildren }: BlockProps) {
  ${BLOCKS[kind]}
}
`);
  }
  return map;
}
