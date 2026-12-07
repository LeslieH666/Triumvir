/**
 * 简报：没有简报时输入一段需求，由 Agent 整理成结构化简报并生成模拟数据；
 * 已有简报时可直接修改（本地补丁，不调用 Agent）。
 */
import { useEffect, useState } from 'react';
import type { DesignBrief, DesignProject } from '@shared/design/types';
import { Button, Field, IconButton } from '../ui';
import { commit, generate, useDesign } from './designStore';
import { newId } from './ops';

const list = (s: string): string[] => s.split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean);

export function BriefPanel({ project }: { project: DesignProject }): React.JSX.Element {
  const { tasks } = useDesign();
  const briefing = Object.values(tasks).some((t) => t.kind === 'brief' && t.status === 'running');
  const [raw, setRaw] = useState(project.brief?.rawInput ?? '');
  const [editing, setEditing] = useState(false);
  const brief = project.brief;

  useEffect(() => setRaw(project.brief?.rawInput ?? ''), [project.id, project.brief?.rawInput]);

  const update = (patch: Partial<DesignBrief>, label = '修改简报'): void => {
    if (!brief) return;
    commit([{ op: 'replace', path: '/brief', value: { ...brief, ...patch } }], label, { mergeKey: `brief:${Object.keys(patch).join(',')}` });
  };

  if (!brief || editing) {
    return (
      <div className="dz-brief">
        <Field label="需求" hint="说明目标用户、需要哪些页面和气质要求；Agent 会整理成简报，并生成一份共用的模拟数据。">
          <textarea
            rows={6}
            value={raw}
            placeholder="例：给个人投资者用的金融投资 App 桌面端，包含资产总览、行情、交易三页；专业、可信，信息密度高，避免花哨。"
            onChange={(e) => setRaw(e.target.value)}
          />
        </Field>
        <div className="dz-brief-actions">
          {brief && (
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              取消
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={!raw.trim() || briefing}
            onClick={() => void generate({ kind: 'brief', text: raw.trim() }).then((id) => id && setEditing(false))}
          >
            {briefing ? '整理中…' : brief ? '重新整理' : '整理简报'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="dz-brief">
      <Field label="概述">
        <textarea rows={3} value={brief.summary} onChange={(e) => update({ summary: e.target.value })} />
      </Field>
      <Field label="目标用户">
        <input value={brief.audience} onChange={(e) => update({ audience: e.target.value })} />
      </Field>
      <Field label="气质关键词" hint="用逗号分隔">
        <input defaultValue={brief.keywords.join('，')} key={`k-${brief.keywords.join()}`} onBlur={(e) => update({ keywords: list(e.target.value) })} />
      </Field>
      <Field label="尽量避开" hint="用逗号分隔">
        <input defaultValue={brief.avoid.join('，')} key={`a-${brief.avoid.join()}`} onBlur={(e) => update({ avoid: list(e.target.value) })} />
      </Field>
      <div className="ui-field">
        <span className="ui-field-label">页面</span>
        {brief.pages.map((p, i) => (
          <div key={p.id} className="dz-brief-page">
            <input
              aria-label="页面名称"
              value={p.name}
              onChange={(e) => update({ pages: brief.pages.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
            />
            <input
              aria-label="页面用途"
              className="dz-brief-purpose"
              value={p.purpose}
              placeholder="用途"
              onChange={(e) => update({ pages: brief.pages.map((x, j) => (j === i ? { ...x, purpose: e.target.value } : x)) })}
            />
            <IconButton size="sm" icon="trash" label="删除页面" onClick={() => update({ pages: brief.pages.filter((_, j) => j !== i) }, '删除页面')} />
          </div>
        ))}
        <Button size="sm" variant="ghost" icon="plus" onClick={() => update({ pages: [...brief.pages, { id: newId('page'), name: '新页面', purpose: '' }] }, '添加页面')}>
          添加页面
        </Button>
      </div>
      <div className="dz-brief-actions">
        <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
          按原话重新整理
        </Button>
      </div>
    </div>
  );
}
