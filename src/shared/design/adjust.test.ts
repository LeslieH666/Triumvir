import { expect, it } from 'vitest';
import { scaleFont, setColor, setComponentStyle, setDensity, setRadius, setSpaceUnit } from './adjust';
import { applyPatch, DesignPatchError } from './patch';
import { validateSpec } from './spec';
import { sampleSpec } from './test-fixture';

it('从调整值生成可应用的本地补丁', () => {
  const spec = sampleSpec();
  const next = applyPatch(spec, [
    ...setColor(spec, 'primary', '#ABCDEF'), ...scaleFont(spec, 16), ...setRadius(spec, 10),
    ...setDensity(spec, 'compact'), ...setSpaceUnit(spec, 5), ...setComponentStyle(spec, 'button', 'pill'),
  ]);
  expect(next.tokens).toMatchObject({
    color: { primary: '#abcdef' }, font: { baseSize: 16 }, radius: { sm: 5, md: 10, lg: 15 },
    density: 'compact', space: { unit: 5 },
  });
  expect(next.components.button).toBe('pill');
  expect(validateSpec(next).ok).toBe(true);
  expect(spec.tokens.radius.md).toBe(8);
  expect(() => setColor(spec, 'primary', 'blue')).toThrow(DesignPatchError);
  expect(() => setSpaceUnit(spec, 12)).toThrow(DesignPatchError);
});
