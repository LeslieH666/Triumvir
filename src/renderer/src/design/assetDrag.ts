/**
 * 资产库 → 画布 / 图片卡片 / 图层 的拖放。
 * 拖动期间给 <body> 加 data-dz-asset-drag，CSS 据此关闭预览 iframe 的指针事件，
 * 否则拖放事件会落进沙箱 iframe 的文档里，外层收不到。
 */
import type { AssetRef } from '@shared/design/types';

export const ASSET_MIME = 'application/x-triumvir-asset';

export function startAssetDrag(e: React.DragEvent, asset: AssetRef): void {
  e.dataTransfer.setData(ASSET_MIME, JSON.stringify(asset));
  e.dataTransfer.effectAllowed = 'copy';
  document.body.dataset.dzAssetDrag = '1';
}

export function endAssetDrag(): void {
  delete document.body.dataset.dzAssetDrag;
}

export const hasAssetDrag = (e: React.DragEvent | DragEvent): boolean => !!e.dataTransfer && [...e.dataTransfer.types].includes(ASSET_MIME);

/** 读取并校验拖放的资产；只接受本项目资产库里存在的 ID */
export function readAssetDrag(e: React.DragEvent | DragEvent, known: AssetRef[]): AssetRef | null {
  endAssetDrag();
  let v: unknown;
  try {
    v = JSON.parse(e.dataTransfer?.getData(ASSET_MIME) || 'null');
  } catch {
    return null;
  }
  const id = v && typeof v === 'object' ? (v as { id?: unknown }).id : undefined;
  return typeof id === 'string' ? (known.find((a) => a.id === id) ?? null) : null;
}
