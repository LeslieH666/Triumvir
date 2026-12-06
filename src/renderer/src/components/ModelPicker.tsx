import { useEffect, useRef, useState } from 'react';
import { AGENT_LABELS, ROLE_LABELS, type AgentId, type Role } from '@shared/types';
import { currentEffort, currentModel, modelLabel, refreshModels, setAgentModel, useAgentStore } from '../agentStore';
import { Button, Icon, Menu, MenuLabel } from '../ui';
import { AgentAvatar } from './AgentAvatar';
import { QuotaMeter } from './QuotaMeter';
import { availabilityShort, useAvailability } from '../availabilityStore';

const ORDER: AgentId[] = ['claude', 'codex', 'antigravity'];

/** 输入框底部：显示三家当前模型，点击展开逐个切换 */
export function ModelPicker(): React.JSX.Element {
  const store = useAgentStore();
  const { map } = useAvailability();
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
    <div className="menu-anchor" ref={wrap}>
      <button className="model-picker-btn" title="切换各 Agent 模型并查看剩余额度" onClick={() => setOpen(!open)}>
        {ORDER.map((a) => (
          <span
            key={a}
            className={`model-pill ${availabilityShort(map?.[a]) ? 'is-unavailable' : ''}`}
            title={availabilityShort(map?.[a]) ? `${AGENT_LABELS[a]}：${map?.[a]?.detail ?? availabilityShort(map?.[a])}` : undefined}
          >
            <AgentAvatar agent={a} size="sm" />
            {availabilityShort(map?.[a]) ? `${AGENT_LABELS[a]} ${availabilityShort(map?.[a])}` : modelLabel(store, a)}
            <QuotaMeter agent={a} variant="pill" />
          </span>
        ))}
        <Icon name="chevron" size={12} className="ui-chip-caret" />
      </button>
      {open && (
        <Menu width={460}>
          <MenuLabel
            action={
              <Button variant="link" onClick={() => void refreshModels()}>
                刷新列表
              </Button>
            }
          >
            模型
          </MenuLabel>
          {ORDER.map((a) => (
            <ModelRow key={a} agent={a} />
          ))}
          <div className="model-menu-note">左侧选模型，右侧选思考强度。新的任务和后续消息生效，进行中的任务不受影响。</div>
        </Menu>
      )}
    </div>
  );
}

export function ModelRow({ agent, compact }: { agent: AgentId; compact?: boolean }): React.JSX.Element {
  const store = useAgentStore();
  const options = store.models?.[agent];
  const choice = store.settings[agent] ?? {};
  const value = choice.model ?? '';
  const current = currentModel(store, agent);
  const effort = currentEffort(store, agent);

  const modelSelect = (
    <select
      className="model-select"
      value={value}
      disabled={!options}
      // 换模型时清空思考强度，改用新模型的默认值
      onChange={(e) => void setAgentModel(agent, { model: e.target.value })}
    >
      {!options && <option value={value}>加载中…</option>}
      {options?.map((m) => (
        <option key={m.value} value={m.value}>
          {m.label}
        </option>
      ))}
      {options && value && !current && <option value={value}>{value}</option>}
    </select>
  );
  const effortSelect = current?.efforts?.length ? (
    <select
      className="effort-select"
      title="思考强度"
      value={choice.effort && current.efforts.some((e) => e.value === choice.effort) ? choice.effort : ''}
      onChange={(e) => void setAgentModel(agent, { model: value, effort: e.target.value || undefined })}
    >
      <option value="">
        默认{effort ? `（${current.efforts.find((e) => e.value === effort)?.label ?? effort}）` : ''}
      </option>
      {current.efforts.map((e) => (
        <option key={e.value} value={e.value}>
          {e.label}
        </option>
      ))}
    </select>
  ) : (
    <select className="effort-select" disabled title="该模型不支持调节思考强度">
      <option>—</option>
    </select>
  );

  if (compact) {
    return (
      <div className="model-row compact" title={current?.description}>
        {modelSelect}
        {effortSelect}
      </div>
    );
  }
  return (
    <div className="model-row">
      <AgentAvatar agent={agent} />
      <div className="model-row-text">
        <div>
          {AGENT_LABELS[agent]} {roleText(store, agent) && <span className="muted small">· {roleText(store, agent)}</span>}
        </div>
        <div className="muted small model-row-desc">{current?.description ?? ''}</div>
        <QuotaMeter agent={agent} variant="compact" />
      </div>
      <div className="model-row-selects">
        {modelSelect}
        {effortSelect}
      </div>
    </div>
  );
}

/** 模型列表中的职责说明：手动分工时显示指定的职责；自动分工时职责由系统按任务判定 */
function roleText(store: ReturnType<typeof useAgentStore>, agent: AgentId): string {
  const parts = agent === 'claude' ? ['统筹'] : [];
  if (store.roles.mode === 'manual') {
    for (const r of Object.keys(ROLE_LABELS) as Role[]) if (store.roles.manual[r] === agent) parts.push(ROLE_LABELS[r]);
  }
  return parts.join(' · ');
}
