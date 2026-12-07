import { useState } from 'react';
import type { Annotation, DesignSpec } from '@shared/design/types';
import { Button, IconButton } from '../ui';
import { ZeroQuota } from './ZeroQuota';
import { blockLabel } from './ops';
import type { PickRect } from './previewMessages';

interface Props {
  spec: DesignSpec;
  path: string;
  rect?: PickRect;
  /** 浮层可用的宽度（卡片宽度），用于把浮层限制在卡片内 */
  bounds: number;
  annotations: Annotation[];
  onAdd(text: string): void;
  onRemove(id: string): void;
  onExtract(): void;
  onClose(): void;
}

const POP_W = 260;

/** 点选区块后的批注浮层：显示该区块已有批注，可添加批注或截取为组件卡片 */
export function AnnotationLayer({ spec, path, rect, bounds, annotations, onAdd, onRemove, onExtract, onClose }: Props): React.JSX.Element {
  const [text, setText] = useState('');
  const left = Math.max(4, Math.min((rect?.x ?? 0) + 4, bounds - POP_W - 4));
  const top = rect ? rect.y + Math.min(rect.h, 120) + 6 : 8;
  const mine = annotations.filter((a) => a.path === path);
  const submit = (): void => {
    if (!text.trim()) return;
    onAdd(text);
    setText('');
  };
  return (
    <>
      {rect && <div className="dz-pick-outline" style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} />}
      <div className="dz-annot nodrag nowheel" style={{ left, top, width: POP_W }} role="dialog" aria-label="批注">
        <div className="dz-annot-head">
          <span className="dz-annot-title" title={path}>
            {blockLabel(spec, path)}
          </span>
          <IconButton size="sm" icon="x" label="关闭批注" onClick={onClose} />
        </div>
        {mine.map((a) => (
          <div key={a.id} className={`dz-annot-item ${a.resolved ? 'is-resolved' : ''}`}>
            <span>{a.text}</span>
            <IconButton size="sm" icon="trash" label="删除批注" onClick={() => onRemove(a.id)} />
          </div>
        ))}
        <textarea
          className="dz-annot-input"
          placeholder="想怎么改？如：数字再大一些，涨跌改成色块"
          value={text}
          rows={2}
          autoFocus
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
            if (e.key === 'Escape') onClose();
          }}
        />
        <div className="dz-annot-actions">
          <Button size="sm" variant="ghost" onClick={onExtract} title="把这个区块单独截成一张组件卡片">
            截取为组件
          </Button>
          <span className="dz-spacer" />
          <ZeroQuota />
          <Button size="sm" variant="primary" disabled={!text.trim()} onClick={submit}>
            添加批注
          </Button>
        </div>
      </div>
    </>
  );
}
