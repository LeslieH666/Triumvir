import type { ApplyBrandPatch, Patch } from './types';

export const applyBrandPatch: ApplyBrandPatch = (brand, target) => {
  const patch: Patch = [];
  const colors = Object.keys(brand.spec.palette) as (keyof typeof brand.spec.palette)[];
  if (colors.some((key) => brand.spec.palette[key] !== target.spec.tokens.color[key])) {
    patch.push({ op: 'replace', path: '/tokens/color', value: { ...brand.spec.palette } });
  }
  for (const key of Object.keys(brand.spec.fonts) as (keyof typeof brand.spec.fonts)[]) {
    const value = brand.spec.fonts[key];
    if (value !== target.spec.tokens.font[key]) patch.push({ op: 'replace', path: `/tokens/font/${key}`, value });
  }
  return patch;
};
