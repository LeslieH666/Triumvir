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

/** 测试用：清空资产 URL 缓存 */
export function clearAssetCache(): void {
  cache.clear();
}

/**
 * 一组资产的 URL（图片构图传给沙箱运行时用）。返回值只在内容变化时换引用，
 * 避免每次渲染都向 iframe 重发 data URL。未取到的资产不出现在结果里（运行时画占位）。
 */
export function useAssetUrls(projectId: string, ids: string[], rev: number): Record<string, string> {
  const key = [...new Set(ids)].sort().join('|');
  const pick = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const id of key ? key.split('|') : []) {
      const u = cache.get(`${projectId}/${id}`);
      if (u) out[id] = u;
    }
    return out;
  };
  const [urls, setUrls] = useState<Record<string, string>>(pick);
  useEffect(() => {
    let alive = true;
    const ids = key ? key.split('|') : [];
    const missing = ids.filter((id) => !cache.has(`${projectId}/${id}`));
    setUrls((prev) => {
      const next = pick();
      return sameUrls(prev, next) ? prev : next;
    });
    if (!missing.length) return;
    void Promise.all(
      missing.map((id) =>
        designApi()
          .assetUrl(projectId, id)
          .then((r) => r.ok && cache.set(`${projectId}/${id}`, r.value))
          .catch(() => undefined),
      ),
    ).then(() => {
      if (alive) setUrls((prev) => {
        const next = pick();
        return sameUrls(prev, next) ? prev : next;
      });
    });
    return () => {
      alive = false;
    };
    // pick 只依赖 key 和 projectId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, projectId, rev]);
  return urls;
}

function sameUrls(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}
