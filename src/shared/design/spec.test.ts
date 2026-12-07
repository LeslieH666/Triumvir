import { describe, expect, it } from 'vitest';
import { validateSpec } from './spec';
import { sampleSpec } from './test-fixture';

describe('设计规格', () => {
  it('规范化名称及十六进制色值', () => {
    const spec = sampleSpec();
    spec.name = '  概览 ';
    spec.tokens.color.primary = '#ABCDEF';
    const result = validateSpec(spec);
    expect(result).toMatchObject({ ok: true, value: { name: '概览', tokens: { color: { primary: '#abcdef' } } } });
    expect(spec.tokens.color.primary).toBe('#ABCDEF');
  });

  it.each([
    (spec: ReturnType<typeof sampleSpec>) => { spec.tokens.color.primary = '#fff'; },
    (spec: ReturnType<typeof sampleSpec>) => { spec.tokens.font.baseSize = 11; },
    (spec: ReturnType<typeof sampleSpec>) => { spec.tokens.font.scale = 1.6; },
    (spec: ReturnType<typeof sampleSpec>) => { spec.tokens.font.family = 'system-ui; color: red'; },
    (spec: ReturnType<typeof sampleSpec>) => { spec.tokens.space.unit = 9; },
    (spec: ReturnType<typeof sampleSpec>) => { spec.tokens.radius.md = -1; },
    (spec: ReturnType<typeof sampleSpec>) => { spec.pages[0].blocks[1].children![0].span = 13; },
  ])('拒绝非法颜色、字体和数值范围（%#）', (mutate) => {
    const spec = sampleSpec();
    mutate(spec);
    expect(validateSpec(spec)).toMatchObject({ ok: false, error: { code: 'INVALID_SPEC' } });
  });

  it('拒绝嵌套区块与其他页面的重复 ID', () => {
    const spec = sampleSpec();
    spec.pages.push({ id: 'holdings', name: '持仓', layout: 'split', blocks: [{ id: 'daily', type: 'table' }] });
    expect(validateSpec(spec)).toMatchObject({ ok: false, error: { code: 'INVALID_SPEC', message: expect.stringContaining('ID 重复') } });
  });

  it('要求自定义区块引用存在的定义', () => {
    const spec = sampleSpec();
    spec.pages[0].blocks.push({ id: 'custom-block', type: 'custom', customId: 'widget' });
    expect(validateSpec(spec)).toMatchObject({ ok: false, error: { code: 'INVALID_SPEC' } });
    spec.custom = [{ id: 'widget', html: '<div>摘要</div>', css: '' }];
    expect(validateSpec(spec).ok).toBe(true);
  });
});
