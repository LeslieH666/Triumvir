import { createContext, useContext } from 'react';
import { AGENT_LABELS } from '@shared/types';
import type { DesignProject, DesignRoute } from '@shared/design/types';
import type { PickRect } from './previewMessages';

/** 点选的区块：收敛（refine）和批注的目标 */
export interface DesignTarget {
  cardId: string;
  path: string;
  rect?: PickRect;
  /** 是否显示批注浮层 */
  open?: boolean;
}

export interface DesignCtxValue {
  project: DesignProject;
  selectedId: string | null;
  select(id: string | null): void;
  target: DesignTarget | null;
  setTarget(t: DesignTarget | null): void;
}

export const DesignCtx = createContext<DesignCtxValue | null>(null);

export function useDesignCtx(): DesignCtxValue {
  const v = useContext(DesignCtx);
  if (!v) throw new Error('DesignCtx 缺失');
  return v;
}

export const CHANNEL_LABELS = { subscription: '订阅', api: 'API' } as const;

/** 通道徽标文案：「Claude · 订阅 · sonnet」 */
export function routeLabel(r: DesignRoute): string {
  return `${AGENT_LABELS[r.agent]} · ${CHANNEL_LABELS[r.channel]} · ${r.model || '默认模型'}`;
}

export const ORIGIN_LABELS = { diverge: '发散', refine: '收敛', expand: '补页', local: '本地调整', mix: '混搭' } as const;
