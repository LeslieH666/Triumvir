import type { DesignSpec } from './types';

export type MixPart = 'color' | 'font' | 'shape' | 'components' | 'layout';

export function mixSpecs(sources: Partial<Record<MixPart, DesignSpec>>, base: DesignSpec): DesignSpec {
  const { color, font, shape, components, layout } = sources;
  const result: DesignSpec = {
    ...base,
    tokens: {
      ...base.tokens,
      ...(color && { color: color.tokens.color, mode: color.tokens.mode }),
      ...(font && { font: font.tokens.font }),
      ...(shape && {
        radius: shape.tokens.radius, shadow: shape.tokens.shadow,
        density: shape.tokens.density, space: shape.tokens.space,
      }),
    },
    components: components?.components ?? base.components,
    pages: layout?.pages ?? base.pages,
  };
  if (layout) {
    if (layout.custom) result.custom = layout.custom;
    else delete result.custom;
  }
  return structuredClone(result);
}
