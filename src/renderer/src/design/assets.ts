import { useEffect, useState } from 'react';
import { designApi } from './api';

/** 资产 URL 缓存（data: URL 较大，按 项目/资产 缓存，避免每次缩放都重新读取） */
const cache = new Map<string, string>();

export function useAssetUrl(projectId: string, assetId: string | undefined, rev: number): string | null {
  const key = assetId ? `${projectId}/${assetId}` : '';
  const [url, setUrl] = useState<string | null>(() => (key ? (cache.get(key) ?? null) : null));
  useEffect(() => {
    if (!key || cache.has(key)) return setUrl(key ? (cache.get(key) ?? null) : null);
    let alive = true;
    // 资产刚导入时项目可能还没保存，rev 变化后会再试一次
    void designApi()
      .assetUrl(projectId, assetId!)
      .then((r) => {
        if (!r.ok || !alive) return;
        cache.set(key, r.value);
        setUrl(r.value);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [key, projectId, assetId, rev]);
  return url;
}
