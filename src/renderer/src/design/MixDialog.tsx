import { useMemo, useState } from 'react';
import type { MixPart } from '@shared/design/mix';
import type { DesignProject, Patch } from '@shared/design/types';
import { Button, Dialog } from '../ui';
import { ZeroQuota } from './ZeroQuota';
import { MIX_PARTS, findCandidate, mixCardPatch } from './ops';

interface Props {
  project: DesignProject;
  baseCardId: string;
  onApply(patch: Patch, cardId: string): void;
  onClose(): void;
}

/** 混搭：以当前卡片为底稿，按「配色 / 字体 / 形状 / 组件样式 / 布局」分别选择来源卡片 */
export function MixDialog({ project, baseCardId, onApply, onClose }: Props): React.JSX.Element {
  const base = findCandidate(project, baseCardId);
  const candidates = useMemo(() => project.cards.filter((c) => c.kind === 'candidate'), [project.cards]);
  const [sources, setSources] = useState<Partial<Record<MixPart, string>>>({});
  const picked = Object.values(sources).filter((v) => v && v !== baseCardId).length;
  if (!base) return <Dialog title="混搭" onClose={onClose}>找不到这张底稿卡片</Dialog>;
  return (
    <Dialog
      title="混搭方案"
      width={480}
      onClose={onClose}
      footer={
        <>
          <ZeroQuota />
          <span className="dz-spacer" />
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={!picked}
            onClick={() => {
              const r = mixCardPatch(project, baseCardId, sources);
              onApply(r.patch, r.cardId);
            }}
          >
            生成混搭卡片
          </Button>
        </>
      }
    >
      <p className="muted small dz-mix-intro">
        以「{base.spec.name}」为底稿，将各项替换为其他方案的设计，生成新卡片并连线标明来源。
      </p>
      <div className="dz-mix-rows">
        {MIX_PARTS.map(({ part, label, hint }) => (
          <label key={part} className="dz-mix-row">
            <span className="dz-mix-label">
              {label}
              <span className="muted small">{hint}</span>
            </span>
            <select
              aria-label={label}
              value={sources[part] ?? baseCardId}
              onChange={(e) => setSources({ ...sources, [part]: e.target.value === baseCardId ? undefined : e.target.value })}
            >
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.id === baseCardId ? `保持底稿（${c.spec.name}）` : c.spec.name}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </Dialog>
  );
}
