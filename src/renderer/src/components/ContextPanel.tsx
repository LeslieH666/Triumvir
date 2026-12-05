import { useEffect, useState } from 'react';
import type { ContextEntry } from '@shared/types';

export function ContextPanel(): React.JSX.Element {
  const [entries, setEntries] = useState<ContextEntry[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');

  useEffect(() => {
    void window.hub.contextList().then(setEntries);
    return window.hub.onContextChanged(setEntries);
  }, []);

  const add = async (): Promise<void> => {
    if (!key.trim()) return;
    await window.hub.contextSet(key.trim(), value);
    setKey('');
    setValue('');
  };

  return (
    <section className="panel context">
      <h3>共享上下文</h3>
      <div className="context-list">
        {entries.length === 0 && <div className="muted">空。先添加一条 requirement 描述需求。</div>}
        {entries.map((e) => (
          <div key={e.key} className="context-item">
            <div className="context-head" onClick={() => setOpen(open === e.key ? null : e.key)}>
              <span className="context-key">{e.key}</span>
              <span className="muted small">{e.author}</span>
              <button className="link" onClick={(ev) => (ev.stopPropagation(), window.hub.contextDelete(e.key))}>
                ×
              </button>
            </div>
            {open === e.key && <pre className="context-value">{e.value}</pre>}
          </div>
        ))}
      </div>
      <input placeholder="key（如 requirement）" value={key} onChange={(e) => setKey(e.target.value)} />
      <textarea rows={3} placeholder="内容" value={value} onChange={(e) => setValue(e.target.value)} />
      <button onClick={add}>写入</button>
    </section>
  );
}
