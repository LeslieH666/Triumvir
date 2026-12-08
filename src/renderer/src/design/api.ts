import type { DesignApi } from '@shared/design/types';

export const IMAGE_API_CONFIG_CHANGED = 'design:api-config-changed';

/**
 * window.hub.design（由 preload 挂载）。通过函数取值而不是模块加载时缓存：
 * 测试里会在用例之间替换 window.hub。
 */
export function designApi(): DesignApi {
  const api = (window.hub as unknown as { design?: DesignApi }).design;
  if (!api) throw new Error('设计功能尚未就绪，请稍后重试');
  return api;
}
