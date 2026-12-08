/**
 * 图层面板（选中图片卡片时显示在右侧）：图层列表从顶到底排列；
 * 位置、尺寸、不透明度、混合模式、文字内容、顺序都在本地生成补丁，不调用 Agent、不消耗额度。
 * 单图层「重做」与「局部重绘」是生成入口：切换底部操作坞到对应模式，由用户在那里确认后发起。
 */
import { useEffect, useState } from 'react';
import type { AssetRef, ImageBlendMode, ImageCard, ImageLayer } from '@shared/design/types';
import { Button, IconButton, Section, Segmented } from '../ui';
import { hasAssetDrag, readAssetDrag } from './assetDrag';
import type { ImageTarget } from './context';
import { BLEND_LABELS, LAYER_KIND_LABELS, layerLabel, type LayerChanges } from './imageOps';
import type { ImageTool } from './previewMessages';
import { ZeroQuota } from './ZeroQuota';

interface Props {
  card: ImageCard;
  target: ImageTarget | null;
  tool: ImageTool;
  onTool(t: ImageTool): void;
  onSelectLayer(layerId: string | null): void;
  /** 修改图层字段；mergeKey 相同的连续调整合并为一步撤销 */
  onChange(layerId: string, changes: LayerChanges, label: string, mergeKey?: string): void;
  onMove(layerId: string, dir: 'up' | 'down'): void;
  onRemove(layerId: string): void;
  onReplaceAsset(layerId: string, asset: AssetRef): void;
  onRedo(layerId: string): void;
  onInpaint(layerId: string): void;
  knownAssets(): AssetRef[];
  onError?(message: string): void;
}

/** 失焦或回车时才提交的数字输入（拖动中间值不产生补丁） */
/** 显示与输入都最多保留一位小数（后端可能写入 46.5454… 这类值） */
export const fmtNum = (v: number): string => String(Math.round(v * 10) / 10);

function NumberField({ label, value, min, onCommit }: { label: string; value: number; min?: number; onCommit(v: number): void }): React.JSX.Element {
  const [draft, setDraft] = useState(fmtNum(value));
  useEffect(() => setDraft(fmtNum(value)), [value]);
  const commitDraft = (): void => {
    const v = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(v) || (min !== undefined && v < min)) return setDraft(fmtNum(value));
    // 只在用户确实改了显示值时提交，单纯失焦不会把 46.5454… 改写成 46.5
    if (draft.trim() !== fmtNum(value)) onCommit(Math.round(v * 10) / 10);
  };
  return (
    <label className="dz-num">
      <span>{label}</span>
      <input
        type="number"
        aria-label={label}
        value={draft}
        min={min}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitDraft}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

const BLENDS = Object.keys(BLEND_LABELS) as ImageBlendMode[];

function LayerProps({ layer, props }: { layer: ImageLayer; props: Props }): React.JSX.Element {
  const set = (changes: LayerChanges, label: string, mergeKey?: string): void => props.onChange(layer.id, changes, label, mergeKey);
  const [text, setText] = useState(layer.kind === 'text' ? layer.text : '');
  useEffect(() => setText(layer.kind === 'text' ? layer.text : ''), [layer]);
  return (
    <div className="dz-layer-props">
      <div className="dz-num-grid">
        <NumberField label="X" value={layer.x} onCommit={(v) => set({ x: v }, '移动图层')} />
        <NumberField label="Y" value={layer.y} onCommit={(v) => set({ y: v }, '移动图层')} />
        <NumberField label="宽" value={layer.width} min={1} onCommit={(v) => set({ width: v }, '调整图层尺寸')} />
        <NumberField label="高" value={layer.height} min={1} onCommit={(v) => set({ height: v }, '调整图层尺寸')} />
      </div>
      <label className="dz-slider">
        <span className="dz-slider-label">不透明度</span>
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(layer.opacity * 100)}
          aria-label="不透明度"
          onChange={(e) => set({ opacity: Number(e.target.value) / 100 }, '调整不透明度', `opacity:${layer.id}`)}
        />
        <span className="dz-slider-value">{Math.round(layer.opacity * 100)}%</span>
      </label>
      <label className="dz-row">
        <span className="dz-slider-label">混合模式</span>
        <select aria-label="混合模式" value={layer.blendMode} onChange={(e) => set({ blendMode: e.target.value as ImageBlendMode }, '修改混合模式')}>
          {BLENDS.map((b) => (
            <option key={b} value={b}>
              {BLEND_LABELS[b]}
            </option>
          ))}
        </select>
      </label>
      {layer.kind === 'text' && (
        <>
          <label className="dz-field">
            <span className="dz-slider-label">文字内容</span>
            <textarea
              aria-label="文字内容"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onBlur={() => text !== layer.text && set({ text }, '修改文字')}
            />
          </label>
          <div className="dz-num-grid">
            <NumberField label="字号" value={layer.fontSize} min={1} onCommit={(v) => set({ fontSize: v }, '调整字号')} />
            <label className="dz-num">
              <span>颜色</span>
              <input type="color" aria-label="文字颜色" value={layer.color} onChange={(e) => set({ color: e.target.value }, '修改文字颜色', `color:${layer.id}`)} />
            </label>
          </div>
        </>
      )}
      {layer.kind === 'ai' && (
        <p className="muted small dz-layer-prompt" title={layer.prompt}>
          提示词：{layer.prompt || '（空）'}
        </p>
      )}
      {(layer.kind === 'image' || layer.kind === 'ai') && <p className="muted small">从资产库拖一张图片到图层上即可替换。</p>}
    </div>
  );
}

export function LayerPanel(props: Props): React.JSX.Element {
  const { card, target, tool, onTool, onSelectLayer } = props;
  const layers = card.composition.layers;
  const selectedId = target?.cardId === card.id ? target.layerId : null;
  const selected = layers.find((l) => l.id === selectedId);
  const [over, setOver] = useState<string | null>(null);

  const dropOn = (e: React.DragEvent, layer: ImageLayer): void => {
    setOver(null);
    if (!hasAssetDrag(e)) return;
    e.preventDefault();
    const asset = readAssetDrag(e, props.knownAssets());
    if (!asset) return props.onError?.('只能拖入本项目资产库里的图片');
    if (layer.kind !== 'image' && layer.kind !== 'ai') return props.onError?.('只能替换素材图层或 AI 图层的图片');
    props.onReplaceAsset(layer.id, asset);
  };

  return (
    <div className="dz-layers">
      <div className="dz-inspector-note">
        <span className="muted small">
          {card.composition.width}×{card.composition.height} · 本地调整，不调用 Agent
        </span>
        <ZeroQuota />
      </div>
      <div className="dz-row">
        <span className="dz-slider-label">预览工具</span>
        <Segmented<ImageTool>
          size="sm"
          value={tool === 'none' ? 'pick' : tool}
          onChange={onTool}
          options={[
            { value: 'pick', label: '点选图层', title: '在预览上点击选中图层' },
            { value: 'region', label: '框选区域', title: '在选中图层内拖出局部重绘的区域' },
          ]}
        />
      </div>
      <Section title={`图层（${layers.length}）`}>
        {layers.length === 0 ? (
          <div className="muted small">没有图层</div>
        ) : (
          <ul className="dz-layer-list" role="listbox" aria-label="图层">
            {[...layers].reverse().map((l) => {
              const i = layers.indexOf(l);
              return (
                <li
                  key={l.id}
                  role="option"
                  aria-selected={l.id === selectedId}
                  className={`dz-layer ${l.id === selectedId ? 'is-selected' : ''} ${over === l.id ? 'is-drop' : ''}`}
                  onClick={() => onSelectLayer(l.id)}
                  onDragOver={(e) => {
                    if (!hasAssetDrag(e)) return;
                    e.preventDefault();
                    setOver(l.id);
                  }}
                  onDragLeave={() => setOver((o) => (o === l.id ? null : o))}
                  onDrop={(e) => dropOn(e, l)}
                >
                  <span className={`dz-layer-kind is-${l.kind}`}>{LAYER_KIND_LABELS[l.kind]}</span>
                  <span className="dz-layer-name">{layerLabel(l)}</span>
                  {l.opacity < 1 && <span className="muted small">{Math.round(l.opacity * 100)}%</span>}
                  <span className="dz-layer-ops">
                    <IconButton size="sm" icon="chevron" label="上移" className="dz-up" disabled={i === layers.length - 1} onClick={(e) => (e.stopPropagation(), props.onMove(l.id, 'up'))} />
                    <IconButton size="sm" icon="chevron" label="下移" disabled={i === 0} onClick={(e) => (e.stopPropagation(), props.onMove(l.id, 'down'))} />
                    <IconButton size="sm" icon="trash" label="删除图层" onClick={(e) => (e.stopPropagation(), props.onRemove(l.id))} />
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      {selected && (
        <Section title={`${LAYER_KIND_LABELS[selected.kind]} · ${layerLabel(selected)}`}>
          <LayerProps layer={selected} props={props} />
          <div className="dz-panel-actions">
            <Button size="sm" variant="soft" title="只重新生成这一个图层，其他图层保持不变（消耗额度，生成前会显示预估）" onClick={() => props.onRedo(selected.id)}>
              重做此图层…
            </Button>
            <Button
              size="sm"
              variant="soft"
              title="在预览上框选区域，只重绘这块（消耗额度，生成前会显示预估）"
              onClick={() => props.onInpaint(selected.id)}
            >
              局部重绘…
            </Button>
          </div>
          {target?.region && (
            <div className="muted small">
              重绘区域：{target.region.x},{target.region.y} · {target.region.width}×{target.region.height}
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
