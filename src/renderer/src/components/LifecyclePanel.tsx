import { useEffect, useState } from 'react';
import type { LifecycleSettings } from '@shared/types';
import { Section } from '../ui';
import { errText } from './RewindDialog';

const DEFAULTS: LifecycleSettings = { idleDays: 30, archiveDays: 90, purgeAttachmentsOnArchive: false };

/** 校验：天数为正整数，归档天数必须大于闲置天数 */
export function validateLifecycle(s: LifecycleSettings): string | null {
  if (!Number.isInteger(s.idleDays) || s.idleDays < 1) return '请输入至少 1 天的闲置期限（整数）';
  if (!Number.isInteger(s.archiveDays) || s.archiveDays < 1) return '请输入至少 1 天的归档期限（整数）';
  if (s.archiveDays <= s.idleDays) return '归档期限必须长于闲置期限';
  return null;
}

/** 配置页：对话归档何时折叠、何时归档（§6） */
export function LifecyclePanel(): React.JSX.Element {
  const [saved, setSaved] = useState<LifecycleSettings | null>(null);
  const [draft, setDraft] = useState({ idle: '', archive: '' });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void window.hub.lifecycleSettings().then(
      (s) => (setSaved(s), setDraft({ idle: String(s.idleDays), archive: String(s.archiveDays) })),
      () => (setSaved(DEFAULTS), setDraft({ idle: '30', archive: '90' })),
    );
  }, []);

  const save = async (next: LifecycleSettings): Promise<void> => {
    const bad = validateLifecycle(next);
    setError(bad);
    if (bad) return;
    try {
      const s = await window.hub.setLifecycleSettings(next);
      setSaved(s);
      setDraft({ idle: String(s.idleDays), archive: String(s.archiveDays) });
    } catch (e) {
      setError(errText(e));
    }
  };

  if (!saved) return <Section title="对话归档">{null}</Section>;
  const commit = (): void => {
    const next = { ...saved, idleDays: Number(draft.idle), archiveDays: Number(draft.archive) };
    if (next.idleDays !== saved.idleDays || next.archiveDays !== saved.archiveDays) void save(next);
    else setError(null);
  };
  return (
    <Section title="对话归档" className="lifecycle">
      <div className="form-block">
        <label className="form-row">
          <span className="form-label">闲置期限</span>
          <span className="form-control form-number">
            <input
              type="number"
              min={1}
              aria-label="闲置天数"
              value={draft.idle}
              onChange={(e) => setDraft({ ...draft, idle: e.target.value })}
              onBlur={commit}
              onKeyDown={(e) => e.key === 'Enter' && commit()}
            />
            <span className="form-unit">天</span>
          </span>
        </label>
        <div className="form-hint">超过后移至「较早」并汇总共享上下文</div>
      </div>
      <div className="form-block">
        <label className="form-row">
          <span className="form-label">归档期限</span>
          <span className="form-control form-number">
            <input
              type="number"
              min={2}
              aria-label="归档天数"
              value={draft.archive}
              onChange={(e) => setDraft({ ...draft, archive: e.target.value })}
              onBlur={commit}
              onKeyDown={(e) => e.key === 'Enter' && commit()}
            />
            <span className="form-unit">天</span>
          </span>
        </label>
        <div className="form-hint">超过后归档为只读，可恢复后继续对话</div>
      </div>
      <label className="form-check">
        <input
          type="checkbox"
          checked={saved.purgeAttachmentsOnArchive}
          onChange={(e) => void save({ ...saved, purgeAttachmentsOnArchive: e.target.checked })}
        />
        <span>归档时删除已上传的附件</span>
      </label>
      {error && <div className="form-hint form-hint-error">{error}</div>}
      <div className="form-hint">系统在启动后检查闲置和归档状态，每天最多检查一次。</div>
    </Section>
  );
}
