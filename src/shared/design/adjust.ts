import { DesignPatchError } from './patch';
import { colorSchema } from './spec';
import type { ComponentStyles, DesignSpec, DesignTokens, Patch } from './types';

function bounded(path: string, value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new DesignPatchError(path, `数值须在 ${min}–${max} 之间`);
  }
  return value;
}

export function setColor(spec: DesignSpec, key: keyof DesignTokens['color'], hex: string): Patch {
  const path = `/tokens/color/${key}`;
  if (!Object.hasOwn(spec.tokens.color, key) || !colorSchema.safeParse(hex).success) {
    throw new DesignPatchError(path, '颜色格式应为 #rrggbb');
  }
  return [{ op: 'replace', path, value: hex.toLowerCase() }];
}

export function scaleFont(_spec: DesignSpec, baseSize: number): Patch {
  const path = '/tokens/font/baseSize';
  return [{ op: 'replace', path, value: bounded(path, baseSize, 12, 18) }];
}

export function setRadius(spec: DesignSpec, md: number): Patch {
  const path = '/tokens/radius';
  const old = spec.tokens.radius;
  bounded(path, md, 0, 64);
  const follow = (value: number, fallback: number): number =>
    Math.min(64, Math.round((old.md === 0 ? fallback : value / old.md) * md * 100) / 100);
  return [{ op: 'replace', path, value: { sm: follow(old.sm, 0.5), md, lg: follow(old.lg, 1.5) } }];
}

export function setDensity(_spec: DesignSpec, d: DesignTokens['density']): Patch {
  return [{ op: 'replace', path: '/tokens/density', value: d }];
}

export function setSpaceUnit(_spec: DesignSpec, n: number): Patch {
  const path = '/tokens/space/unit';
  return [{ op: 'replace', path, value: bounded(path, n, 2, 8) }];
}

export function setComponentStyle<K extends keyof ComponentStyles>(_spec: DesignSpec, key: K, v: ComponentStyles[K]): Patch {
  return [{ op: 'replace', path: `/components/${key}`, value: v }];
}
