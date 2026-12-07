import { expect, it } from 'vitest';
import { mixSpecs } from './mix';
import { validateSpec } from './spec';
import { sampleSpec } from './test-fixture';

it('按部件混搭，并随页面迁移自定义定义', () => {
  const base = sampleSpec();
  const color = sampleSpec();
  color.tokens.mode = 'dark';
  color.tokens.color.primary = '#123456';
  const font = sampleSpec();
  font.tokens.font.baseSize = 16;
  const shape = sampleSpec();
  shape.tokens.density = 'compact';
  shape.tokens.radius.md = 15;
  shape.tokens.shadow = 'strong';
  shape.tokens.space.unit = 6;
  const components = sampleSpec();
  components.components.button = 'ghost';
  const layout = sampleSpec();
  layout.custom = [{ id: 'chart-extra', html: '<p>摘要</p>', css: '' }];
  layout.pages[0].blocks.push({ id: 'chart-card', type: 'custom', customId: 'chart-extra' });
  const result = mixSpecs({ color, font, shape, components, layout }, base);
  expect(result).toMatchObject({
    tokens: { mode: 'dark', color: { primary: '#123456' }, font: { baseSize: 16 }, density: 'compact',
      radius: { md: 15 }, shadow: 'strong', space: { unit: 6 } },
    components: { button: 'ghost' }, pages: layout.pages, custom: layout.custom,
  });
  expect(validateSpec(result).ok).toBe(true);
  result.pages[0].blocks.pop();
  expect(layout.pages[0].blocks).toHaveLength(3);
  expect(base.tokens.mode).toBe('light');
});
