import { useEffect, useRef, useState } from 'react';
import { AGENT_LABELS, type AgentId } from '@shared/types';
import { modelLabel, refreshModels, setAgentModel, useAgentStore } from '../agentStore';
import { AgentAvatar } from './AgentAvatar';

const ORDER: AgentId[] = ['claude', 'codex', 'antigravity'];
const ROLE: Record<AgentId, string> = { claude: '总负责人', codex: '后端', antigravity: '文案与前端' };

/** 输入框底部：显示三家当前模型，点击展开逐个切换 */
export function ModelPicker(): React.JSX.Element {
  const store = useAgentStore();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <div className="model-picker" ref={wrap}>
      <button className="model-picker-btn" title="切换各 Agent 的模型" onClick={() => setOpen(!open)}>
        {ORDER.map((a) => (
          <span key={a} className="model-pill">
            <AgentAvatar agent={a} size="sm" />
            {modelLabel(store, a)}
          </span>
        ))}
        <span className="chip-caret">⌄</span>
      </button>
      {open && (
        <div className="model-menu">
          <div className="model-menu-head">
            <span>模型</span>
            <button className="link" onClick={() => void refreshModels()}>
              刷新列表
            </button>
          </div>
          {ORDER.map((a) => (
            <ModelRow key={a} agent={a} />
          ))}
          <div className="muted small model-menu-note">新的任务和后续消息使用所选模型；进行中的任务不受影响。</div>
        </div>
      )}
    </div>
  );
}

export function ModelRow({ agent, compact }: { agent: AgentId; compact?: boolean }): React.JSX.Element {
  const store = useAgentStore();
  const options = store.models?.[agent];
  const value = store.settings[agent] ?? '';
  const current = options?.find((m) => m.value === value);
  const select = (
    <select value={value} disabled={!options} onChange={(e) => void setAgentModel(agent, e.target.value)}>
      {!options && <option value={value}>加载中…</option>}
      {options?.map((m) => (
        <option key={m.value} value={m.value}>
          {m.label}
        </option>
      ))}
      {options && value && !current && <option value={value}>{value}</option>}
    </select>
  );
  if (compact) {
    return (
      <label className="model-row compact" title={current?.description}>
        <span className="muted small">模型</span>
        {select}
      </label>
    );
  }
  return (
    <div className="model-row">
      <AgentAvatar agent={agent} />
      <div className="model-row-text">
        <div>
          {AGENT_LABELS[agent]} <span className="muted small">· {ROLE[agent]}</span>
        </div>
        <div className="muted small model-row-desc">{current?.description ?? ''}</div>
      </div>
      {select}
    </div>
  );
}
