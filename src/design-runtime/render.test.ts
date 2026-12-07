import { describe, expect, it } from 'vitest';
import type { Block, DesignSpec, MockData } from '@shared/design/types';
import { BLOCK_TYPES, renderBlock } from './blocks';
import { renderSpec } from './render';
import { tokensToVars } from './tokens';
import financeRaw from './fixtures/finance.json?raw';
import financeMockRaw from './fixtures/finance.mock.json?raw';

const SPEC = JSON.parse(financeRaw) as DesignSpec;
const MOCK = JSON.parse(financeMockRaw) as MockData;

/** 每种区块的固定规格（不带 dataKey 的用确定性占位数据） */
const FIXED: Record<string, Block> = {
  header: { id: 'h', type: 'header', title: '资产总览', props: { subtitle: '收盘', actions: ['转入', '交易'], search: '搜索' } },
  'kpi-row': { id: 'k', type: 'kpi-row', dataKey: 'kpis' },
  'line-chart': { id: 'l', type: 'line-chart', title: '走势', dataKey: 'performance' },
  'area-chart': { id: 'a', type: 'area-chart', title: '收益', dataKey: 'performance' },
  'candle-chart': { id: 'c', type: 'candle-chart', title: '日 K', dataKey: 'kline', props: { periods: ['日K', '周K'] } },
  'bar-chart': { id: 'b', type: 'bar-chart', title: '成交量', dataKey: 'volume' },
  donut: { id: 'd', type: 'donut', title: '配置', dataKey: 'allocation' },
  table: { id: 't', type: 'table', title: '持仓', dataKey: 'positions' },
  watchlist: { id: 'w', type: 'watchlist', title: '自选', dataKey: 'watchlist' },
  'order-form': { id: 'o', type: 'order-form', title: '下单', props: { symbol: '600519' } },
  'news-list': { id: 'n', type: 'news-list', title: '要闻', dataKey: 'news' },
  tabs: { id: 'tb', type: 'tabs', props: { tabs: ['持仓', '委托'] }, children: [{ id: 'x1', type: 'text', props: { text: '一' } }, { id: 'x2', type: 'text', props: { text: '二' } }] },
  'card-grid': { id: 'cg', type: 'card-grid', title: '基金', dataKey: 'funds', props: { columns: 2 } },
  text: { id: 'tx', type: 'text', props: { text: '标题', variant: 'h2' } },
  stack: { id: 's', type: 'stack', children: [{ id: 's1', type: 'text', props: { text: 'A' } }] },
  grid: { id: 'g', type: 'grid', children: [{ id: 'g1', type: 'text', span: 6, props: { text: 'B' } }] },
  custom: { id: 'cu', type: 'custom', customId: 'risk-badge' },
};

describe('骨架组件快照', () => {
  it('覆盖全部 BlockType', () => {
    expect(Object.keys(FIXED).sort()).toEqual([...BLOCK_TYPES].sort());
  });

  for (const type of BLOCK_TYPES) {
    it(type, () => {
      const el = renderBlock(FIXED[type], { spec: SPEC, mock: MOCK, highlights: new Set() }, '/pages/0/blocks/0');
      expect(el.getAttribute('data-spec-path')).toBe('/pages/0/blocks/0');
      expect(el.querySelector('.ds-placeholder')).toBeNull();
      expect(el.outerHTML).toMatchSnapshot();
    });
  }

  it('缺少 mock 数据时生成确定性占位数据', () => {
    const ctx = { spec: SPEC, highlights: new Set<string>() };
    const a = renderBlock({ id: 'same', type: 'candle-chart' }, ctx, '/x').outerHTML;
    const b = renderBlock({ id: 'same', type: 'candle-chart' }, ctx, '/x').outerHTML;
    expect(a).toBe(b);
  });

  it('未知区块类型显示占位而不是崩溃', () => {
    const el = renderBlock({ id: 'u', type: 'nope' as never }, { spec: SPEC, highlights: new Set() }, '/p');
    expect(el.textContent).toContain('未知区块类型');
  });
});

describe('renderSpec', () => {
  it('tokens 映射为 CSS 变量，组件风格映射为 data 属性', () => {
    const root = document.createElement('div');
    renderSpec(root, SPEC, { mockData: MOCK });
    expect(root.style.getPropertyValue('--ds-color-primary')).toBe('#3d8bfd');
    expect(root.style.getPropertyValue('--ds-fs')).toBe('13px');
    expect(root.dataset.card).toBe('bordered');
    expect(root.dataset.table).toBe('lined');
  });

  it('每个区块（含嵌套）都带 JSON Pointer 路径', () => {
    const root = document.createElement('div');
    renderSpec(root, SPEC, { mockData: MOCK });
    const paths = [...root.querySelectorAll('[data-spec-path]')].map((e) => e.getAttribute('data-spec-path'));
    expect(paths).toContain('/pages/0/blocks/0');
    expect(paths).toContain('/pages/0/blocks/4/children/1/children/0');
    expect(paths).toContain('/pages/0/blocks/4/children/0/children/0');
  });

  it('按 pageId 渲染对应页面，路径使用该页的下标', () => {
    const root = document.createElement('div');
    const r = renderSpec(root, SPEC, { mockData: MOCK, pageId: 'trade' });
    expect(r.pageIndex).toBe(1);
    expect(root.querySelector('[data-spec-path="/pages/1/blocks/1"]')?.classList.contains('ds-b-candle-chart')).toBe(true);
    expect(root.querySelector('.ds-app')?.getAttribute('data-layout')).toBe('split');
  });

  it('批注路径加标记', () => {
    const root = document.createElement('div');
    renderSpec(root, SPEC, { mockData: MOCK, highlights: ['/pages/0/blocks/1'] });
    expect(root.querySelector('[data-spec-path="/pages/0/blocks/1"]')?.hasAttribute('data-annotated')).toBe(true);
  });

  it('整页快照（金融仪表盘示例）', () => {
    const root = document.createElement('div');
    renderSpec(root, SPEC, { mockData: MOCK });
    expect(root.outerHTML).toMatchSnapshot();
  });
});

describe('tokensToVars', () => {
  it('非法颜色回退为默认值，数值限制范围', () => {
    const vars = tokensToVars({
      ...SPEC.tokens,
      color: { ...SPEC.tokens.color, primary: 'red;} body{display:none' },
      font: { ...SPEC.tokens.font, family: "Inter; } * { x: url(evil)", baseSize: 99 },
    });
    expect(vars['--ds-color-primary']).toMatch(/^#[0-9a-f]{6}$/i);
    expect(vars['--ds-font']).not.toMatch(/[;{}()]/);
    expect(vars['--ds-fs']).toBe('22px');
  });
});
