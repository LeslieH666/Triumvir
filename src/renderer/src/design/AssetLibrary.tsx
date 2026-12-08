/**
 * 资产库：列出本项目生成过和导入的图片（listAssets），拖到画布生成参考图卡片，
 * 拖到图片卡片上新增素材图层，拖到图层面板里的图层上替换图片。复用资产不调用 Agent。
 */
import { memo } from 'react';
import type { AssetRef } from '@shared/design/types';
import { IconButton, Section } from '../ui';
import { baseName } from '../platform';
import { endAssetDrag, startAssetDrag } from './assetDrag';
import { useAssetUrl } from './assets';
import { loadLibrary, useDesign } from './designStore';

const Thumb = memo(function Thumb({ projectId, asset, rev }: { projectId: string; asset: AssetRef; rev: number }): React.JSX.Element {
  const url = useAssetUrl(projectId, asset.id, rev);
  const name = baseName(asset.file);
  return (
    <div
      className="dz-asset"
      draggable
      role="listitem"
      title={`${name}（拖到画布、图片卡片或图层上）`}
      aria-label={name}
      onDragStart={(e) => startAssetDrag(e, asset)}
      onDragEnd={endAssetDrag}
    >
      {url ? <img src={url} alt={name} draggable={false} /> : <span className="muted small">…</span>}
    </div>
  );
});

export function AssetLibrary(): React.JSX.Element | null {
  const { project, library } = useDesign();
  if (!project) return null;
  const images = (library ?? project.assets).filter((a) => a.mime.startsWith('image/'));
  return (
    <Section
      title={`资产库（${images.length}）`}
      className="dz-assets-section"
      action={<IconButton size="sm" icon="rotate" label="刷新资产库" onClick={() => void loadLibrary()} />}
    >
      {images.length === 0 ? (
        <div className="muted small">生成的图片和拖入画布的参考图会出现在这里，可以拖到画布或图层上复用。</div>
      ) : (
        <div className="dz-asset-grid" role="list" aria-label="资产库">
          {images.map((a) => (
            <Thumb key={a.id} projectId={project.id} asset={a} rev={project.rev} />
          ))}
        </div>
      )}
    </Section>
  );
}
