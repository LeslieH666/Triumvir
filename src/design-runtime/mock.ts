/**
 * 骨架组件的数据读取：优先取 MockData[dataKey]，形状不对或缺失时按区块 id 生成确定性的占位数据
 * （同一个区块每次渲染结果相同，快照稳定）。
 */
import type { Block, MockData } from '@shared/design/types';

export interface Series {
  name: string;
  values: number[];
}
export interface SeriesData {
  labels: string[];
  series: Series[];
}
export interface Candle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface LabeledValue {
  label: string;
  value: number;
}
export interface Kpi {
  label: string;
  value: string;
  delta?: number; // 百分比，正为涨
  spark?: number[];
}
export interface TableData {
  columns: string[];
  rows: (string | number)[][];
}
export interface WatchItem {
  symbol: string;
  name?: string;
  price: number;
  change: number; // 百分比
  spark?: number[];
}
export interface NewsItem {
  title: string;
  source?: string;
  time?: string;
  tag?: string;
}
export interface CardItem {
  title: string;
  value?: string;
  desc?: string;
}

/** 字符串种子的确定性伪随机数（mulberry32） */
export function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (n: number, d = 2): number => Math.round(n * 10 ** d) / 10 ** d;

export function walk(seed: string, n: number, start = 100, vol = 0.02): number[] {
  const r = rng(seed);
  const out: number[] = [];
  let v = start;
  for (let i = 0; i < n; i++) {
    v = v * (1 + (r() - 0.48) * vol * 2);
    out.push(round(v));
  }
  return out;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const arr = (v: unknown): unknown[] | null => (Array.isArray(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export function raw(block: Block, mock: MockData | undefined): unknown {
  return block.dataKey && mock ? mock[block.dataKey] : undefined;
}

const MONTHS = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

export function seriesData(block: Block, mock?: MockData): SeriesData {
  const o = obj(raw(block, mock));
  if (o) {
    const labels = arr(o.labels)?.map(String) ?? [];
    const series = (arr(o.series) ?? [])
      .map((s) => obj(s))
      .filter((s): s is Record<string, unknown> => !!s && Array.isArray(s.values))
      .map((s) => ({ name: isStr(s.name) ? s.name : '', values: (s.values as unknown[]).filter(isNum) }));
    if (series.length && series[0].values.length > 1) return { labels, series };
  }
  // 纯数组：单条序列
  const a = arr(raw(block, mock));
  if (a && a.filter(isNum).length > 1) return { labels: [], series: [{ name: block.title ?? '', values: a.filter(isNum) }] };
  const n = 24;
  return {
    labels: Array.from({ length: n }, (_, i) => MONTHS[i % 12]),
    series: [
      { name: '组合', values: walk(`${block.id}:a`, n, 100, 0.03) },
      { name: '基准', values: walk(`${block.id}:b`, n, 100, 0.02) },
    ],
  };
}

export function candles(block: Block, mock?: MockData): Candle[] {
  const a = arr(raw(block, mock));
  if (a) {
    const out = a
      .map((x) => obj(x))
      .filter((x): x is Record<string, unknown> => !!x && [x.o, x.h, x.l, x.c].every(isNum))
      .map((x) => ({ t: String(x.t ?? ''), o: x.o as number, h: x.h as number, l: x.l as number, c: x.c as number }));
    if (out.length) return out;
  }
  const r = rng(`${block.id}:k`);
  const out: Candle[] = [];
  let prev = 100;
  for (let i = 0; i < 40; i++) {
    const o = prev;
    const c = round(o * (1 + (r() - 0.48) * 0.05));
    const h = round(Math.max(o, c) * (1 + r() * 0.02));
    const l = round(Math.min(o, c) * (1 - r() * 0.02));
    out.push({ t: `D${i + 1}`, o, h, l, c });
    prev = c;
  }
  return out;
}

export function labeled(block: Block, mock?: MockData, fallbackLabels = ['股票', '债券', '基金', '现金', '其他']): LabeledValue[] {
  const v = raw(block, mock);
  const a = arr(v);
  if (a) {
    const out = a
      .map((x) => obj(x))
      .filter((x): x is Record<string, unknown> => !!x && isNum(x.value))
      .map((x) => ({ label: String(x.label ?? x.name ?? ''), value: x.value as number }));
    if (out.length) return out;
  }
  const o = obj(v);
  if (o && Array.isArray(o.labels) && Array.isArray(o.values)) {
    return (o.labels as unknown[]).map((l, i) => ({ label: String(l), value: Number((o.values as unknown[])[i]) || 0 }));
  }
  const r = rng(`${block.id}:l`);
  return fallbackLabels.map((label) => ({ label, value: round(5 + r() * 40, 1) }));
}

export function kpis(block: Block, mock?: MockData): Kpi[] {
  const a = arr(raw(block, mock));
  if (a) {
    const out = a
      .map((x) => obj(x))
      .filter((x): x is Record<string, unknown> => !!x && x.label != null && x.value != null)
      .map((x) => ({
        label: String(x.label),
        value: String(x.value),
        delta: isNum(x.delta) ? x.delta : undefined,
        spark: arr(x.spark)?.filter(isNum),
      }));
    if (out.length) return out;
  }
  const r = rng(`${block.id}:kpi`);
  return [
    { label: '总资产', value: '¥ 1,284,530', delta: round((r() - 0.3) * 4) },
    { label: '今日盈亏', value: '+¥ 8,214', delta: round((r() - 0.3) * 3) },
    { label: '持仓收益率', value: '12.48%', delta: round((r() - 0.4) * 2) },
    { label: '可用资金', value: '¥ 156,000' },
  ].map((k, i) => ({ ...k, spark: walk(`${block.id}:s${i}`, 16) }));
}

export function table(block: Block, mock?: MockData): TableData {
  const o = obj(raw(block, mock));
  if (o && Array.isArray(o.columns) && Array.isArray(o.rows)) {
    return {
      columns: (o.columns as unknown[]).map(String),
      rows: (o.rows as unknown[]).filter(Array.isArray).map((row) => (row as unknown[]).map((c) => (isNum(c) ? c : String(c ?? '')))),
    };
  }
  const a = arr(raw(block, mock));
  if (a && a.length && obj(a[0])) {
    const columns = Object.keys(obj(a[0])!);
    return { columns, rows: a.map((x) => columns.map((c) => { const v = obj(x)?.[c]; return isNum(v) ? v : String(v ?? ''); })) };
  }
  const r = rng(`${block.id}:t`);
  const names = ['贵州茅台', '宁德时代', '招商银行', '腾讯控股', '比亚迪', '中国平安'];
  return {
    columns: ['名称', '持仓', '现价', '市值', '涨跌幅'],
    rows: names.map((n) => {
      const price = round(20 + r() * 1800);
      const qty = Math.round(100 + r() * 900);
      return [n, qty, price, round(price * qty), `${r() > 0.45 ? '+' : '-'}${round(r() * 6)}%`];
    }),
  };
}

export function watchlist(block: Block, mock?: MockData): WatchItem[] {
  const a = arr(raw(block, mock));
  if (a) {
    const out = a
      .map((x) => obj(x))
      .filter((x): x is Record<string, unknown> => !!x && isStr(x.symbol) && isNum(x.price))
      .map((x) => ({
        symbol: x.symbol as string,
        name: isStr(x.name) ? x.name : undefined,
        price: x.price as number,
        change: isNum(x.change) ? x.change : 0,
        spark: arr(x.spark)?.filter(isNum),
      }));
    if (out.length) return out;
  }
  const r = rng(`${block.id}:w`);
  return [
    ['600519', '贵州茅台'],
    ['300750', '宁德时代'],
    ['AAPL', 'Apple'],
    ['NVDA', 'NVIDIA'],
    ['BTC', 'Bitcoin'],
  ].map(([symbol, name], i) => ({
    symbol,
    name,
    price: round(10 + r() * 900),
    change: round((r() - 0.45) * 8),
    spark: walk(`${block.id}:w${i}`, 20),
  }));
}

export function news(block: Block, mock?: MockData): NewsItem[] {
  const a = arr(raw(block, mock));
  if (a) {
    const out = a
      .map((x) => (isStr(x) ? { title: x } : obj(x)))
      .filter((x): x is Record<string, unknown> => !!x && isStr(x.title))
      .map((x) => ({ title: x.title as string, source: isStr(x.source) ? x.source : undefined, time: isStr(x.time) ? x.time : undefined, tag: isStr(x.tag) ? x.tag : undefined }));
    if (out.length) return out;
  }
  return [
    { title: '央行宣布下调存款准备金率 0.25 个百分点', source: '财经日报', time: '10 分钟前', tag: '宏观' },
    { title: '新能源板块午后拉升，龙头股涨超 5%', source: '证券时报', time: '32 分钟前', tag: '行业' },
    { title: '美联储会议纪要：多数官员支持维持利率不变', source: '路透', time: '1 小时前', tag: '海外' },
    { title: '三季度公募基金规模再创新高', source: '基金周刊', time: '3 小时前' },
  ];
}

export function cards(block: Block, mock?: MockData): CardItem[] {
  const a = arr(raw(block, mock));
  if (a) {
    const out = a
      .map((x) => obj(x))
      .filter((x): x is Record<string, unknown> => !!x && isStr(x.title))
      .map((x) => ({ title: x.title as string, value: x.value != null ? String(x.value) : undefined, desc: isStr(x.desc) ? x.desc : undefined }));
    if (out.length) return out;
  }
  return [
    { title: '稳健理财', value: '3.85%', desc: '七日年化 · 低风险' },
    { title: '指数增强', value: '+18.2%', desc: '近一年 · 中风险' },
    { title: '科技成长', value: '+26.7%', desc: '近一年 · 高风险' },
  ];
}
