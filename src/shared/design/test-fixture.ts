import type { DesignSpec } from './types';

export function sampleSpec(): DesignSpec {
  return {
    specVersion: 1, name: '投资概览',
    tokens: {
      mode: 'light', color: {
        bg: '#f6f7f9', surface: '#ffffff', surfaceAlt: '#f0f2f5', border: '#e2e5ea',
        text: '#14171c', textMuted: '#69707d', primary: '#2f6bff', primaryText: '#ffffff',
        accent: '#7a5af8', positive: '#12a150', negative: '#e5484d', warning: '#d97706',
      },
      font: { family: 'system-ui, sans-serif', mono: 'ui-monospace, monospace', baseSize: 14, scale: 1.25, weightRegular: 400, weightBold: 700 },
      space: { unit: 4 }, radius: { sm: 4, md: 8, lg: 12 }, density: 'regular', shadow: 'subtle',
    },
    components: { nav: 'sidebar', button: 'solid', card: 'bordered', table: 'lined', chart: 'line', input: 'outlined' },
    pages: [{ id: 'dashboard', name: '概览', layout: 'sidebar', blocks: [
      { id: 'dashboard-header', type: 'header', title: '账户' },
      { id: 'dashboard-grid', type: 'grid', children: [{ id: 'daily', type: 'text', span: 6, title: '今日' }] },
    ] }],
  };
}
