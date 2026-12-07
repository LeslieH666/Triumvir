import { useEffect, useRef, useState } from 'react';
import { CONTEXT_BUDGET_TOKENS, PROJECT_CONTEXT_BUDGET_TOKENS, contextUsage, estimateTokens, formatTokens } from '@shared/context';
import { Button, Pill, Section, Segmented } from '../ui';
import { AGENT_LABELS, type AgentId, type ContextEntry, type ContextLayer } from '@shared/types';

type Tab = 'chat' | 'project';

const errText = (err: unknown): string =>
  String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * 记录「用户自己在面板里刚执行的一次写入」：执行前登记，收到对应层的第一条变更事件时抵消，
 * 不显示新写入提示；操作失败或没有实际写入时撤销登记。只忽略这一次，不按时间窗口屏蔽成员的写入。
 */
export type OwnWrite = <T>(layer: ContextLayer, fn: () => Promise<T>, wrote?: (r: T) => boolean) => Promise<T>;

type Fresh = Partial<Record<ContextLayer, boolean>>;

/**
 * 共享上下文：对话层（本对话）与项目层（同一工作区的所有对话）。
 * 由 Agent 自动读写；你也可以编辑、删除、提升到项目层、查看并恢复历史版本。
 *
 * 新写入提示：两层都监听。当前层有新写入时标题旁显示小圆点，另一层有新写入时在它的切换项上标点；
 * 切换到该层、或 seen 变化（在区块内点击 / 展开）时清除当前层。
 */
export function ContextPanel({
  runId,
  workspace,
  global,
  seen,
}: {
  /** 当前对话；新对话时为 null */
  runId: string | null;
  workspace: string;
  /** 工作流运行：只显示全局上下文 */
  global?: boolean;
  /** 每次变化表示用户看过了当前层（在区块内点击、展开），清除当前层的小圆点 */
  seen?: number;
}): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('chat');
  const [projectScope, setProjectScope] = useState<string | null>(null);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<Fresh>({});
  const own = useRef<Record<ContextLayer, number>>({ chat: 0, project: 0, global: 0 });

  // 项目层的 scope 总是解析出来：停在对话层时也要监听项目层的写入
  useEffect(() => {
    setProjectScope(null);
    setScopeError(null);
    if (global || !workspace) return;
    let alive = true;
    window.hub
      .projectScope(workspace)
      .then((s) => alive && setProjectScope(s))
      .catch((err: unknown) => alive && setScopeError(errText(err)));
    return () => {
      alive = false;
    };
  }, [workspace, global]);

  const layer: ContextLayer = global ? 'global' : tab;
  const scope = global ? 'global' : tab === 'chat' ? runId : projectScope;

  // 换了对话 / 项目：旧的提示与登记都不再有意义
  useEffect(() => {
    setFresh({});
    own.current = { chat: 0, project: 0, global: 0 };
  }, [runId, workspace, global]);

  useEffect(() => {
    const layerOf = (s: string): ContextLayer | null =>
      global ? (s === 'global' ? 'global' : null) : runId && s === runId ? 'chat' : projectScope && s === projectScope ? 'project' : null;
    return window.hub.onContextChanged((e) => {
      const l = layerOf(e.scope);
      if (!l) return;
      if (own.current[l] > 0) {
        own.current[l]--;
        return;
      }
      setFresh((f) => (f[l] ? f : { ...f, [l]: true }));
    });
  }, [runId, projectScope, global]);

  const clear = (l: ContextLayer): void => setFresh((f) => (f[l] ? { ...f, [l]: false } : f));
  const layerRef = useRef(layer);
  layerRef.current = layer;
  const firstSeen = useRef(true);
  useEffect(() => {
    if (firstSeen.current) return void (firstSeen.current = false);
    clear(layerRef.current);
  }, [seen]);

  const ownWrite: OwnWrite = async (l, fn, wrote) => {
    own.current[l]++;
    let ok = false;
    try {
      const r = await fn();
      ok = wrote ? wrote(r) : true;
      return r;
    } finally {
      if (!ok) own.current[l] = Math.max(0, own.current[l] - 1);
    }
  };

  const dot = (label: string): React.JSX.Element => <span className="context-fresh" role="status" aria-label={label} title={label} />;

  return (
    <Section
      title={
        <span className="context-title">
          共享上下文
          {fresh[layer] && dot('共享上下文有更新')}
        </span>
      }
      action={global ? <span className="context-scope">工作流（全局）</span> : undefined}>
      {!global && (
        <Segmented<Tab>
          stretch
          size="sm"
          value={tab}
          onChange={(t) => (setTab(t), clear(t))}
          options={[
            { value: 'chat', label: <>对话层{tab !== 'chat' && fresh.chat && dot('对话层有更新')}</>, title: '只属于当前对话' },
            { value: 'project', label: <>项目层{tab !== 'project' && fresh.project && dot('项目层有更新')}</>, title: '同一项目的所有对话共享' },
          ]}
        />
      )}
      {scope ? (
        <ContextScopeView key={scope} scope={scope} layer={layer} runId={runId} own={ownWrite} />
      ) : (
        <div className="muted small context-empty">
          {scopeError && tab === 'project'
            ? `打开项目层失败。请检查项目文件夹后重试（${scopeError}）`
            : tab === 'chat'
              ? '开始对话后，这里会显示成员记录的需求、约定和产出。'
              : workspace
                ? '正在加载项目层…'
                : '先选择项目文件夹。'}
        </div>
      )}
    </Section>
  );
}

function ContextScopeView({
  scope,
  layer,
  runId,
  own,
}: {
  scope: string;
  layer: ContextLayer;
  runId: string | null;
  own: OwnWrite;
}): React.JSX.Element {
  const [entries, setEntries] = useState<ContextEntry[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  useEffect(() => {
    let alive = true;
    void window.hub.contextList(scope).then((l) => alive && setEntries(l));
    const off = window.hub.onContextChanged((e) => {
      if (e.scope !== scope) return;
      setEntries(e.list);
    });
    return () => {
      alive = false;
      off();
    };
  }, [scope]);

  const reload = (): void => void window.hub.contextList(scope).then(setEntries);

  const u = contextUsage(entries, layer === 'project' ? PROJECT_CONTEXT_BUDGET_TOKENS : CONTEXT_BUDGET_TOKENS);
  const { budget, ratio } = u;
  const level = ratio >= 1 ? 'over' : ratio >= 0.8 ? 'warn' : 'ok';

  return (
    <>
      <div className="usage">
        <div className="usage-numbers">
          <span>
            约 <b>{formatTokens(u.tokens)}</b> / {formatTokens(budget)} tokens
          </span>
          <span className={`usage-remaining usage-${level}`}>
            {level === 'over' ? '已超过上下文额度' : `剩余约 ${formatTokens(u.remaining)}`}
          </span>
        </div>
        <div className="usage-bar">
          <div className={`usage-fill usage-${level}`} style={{ width: `${Math.min(100, ratio * 100)}%` }} />
        </div>
        <div className="muted small context-usage-foot">
          <span>
            {u.entries} 条 · {layer === 'project' ? '同一项目的所有对话共享' : layer === 'chat' ? '只属于当前对话' : '工作流共用'}
          </span>
          {!adding && (
            <Button variant="link" onClick={() => setAdding(true)}>
              新增
            </Button>
          )}
        </div>
      </div>
      {message && (
        <div className={`context-message context-message-${message.tone}`} onClick={() => setMessage(null)}>
          {message.text}
        </div>
      )}
      {adding && (
        <ContextAddForm
          existing={entries}
          onCancel={() => setAdding(false)}
          onSave={async (key, value) => {
            const r = await own(layer, () => window.hub.contextSet(scope, key, value), (x) => x.ok);
            if (!r.ok) throw new Error('名称已被使用，请换个名称');
            setAdding(false);
            reload();
          }}
        />
      )}
      <div className="context-list">
        {entries.length === 0 && !adding && (
          <div className="muted small">
            {layer === 'project' ? '暂无条目。可新增条目，也可将对话层的约定提升到这里。' : '暂无条目。可新增条目，也可等成员记录。'}
          </div>
        )}
        {entries.map((e) => (
          <ContextEntryRow
            key={e.key}
            entry={e}
            scope={scope}
            layer={layer}
            runId={runId}
            own={own}
            open={open === e.key}
            onToggle={() => setOpen(open === e.key ? null : e.key)}
            onMessage={setMessage}
            onChanged={reload}
          />
        ))}
      </div>
    </>
  );
}

function ContextAddForm({
  existing,
  onSave,
  onCancel,
}: {
  existing: ContextEntry[];
  onSave(key: string, value: string): Promise<void>;
  onCancel(): void;
}): React.JSX.Element {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const k = key.trim();
  const dup = existing.some((e) => e.key === k);
  return (
    <div className="context-item context-edit">
      <input aria-label="条目名" placeholder="条目名，如 api-contract" value={key} onChange={(e) => setKey(e.target.value)} autoFocus />
      <textarea aria-label="内容" rows={4} placeholder="输入约定、决策或摘要" value={value} onChange={(e) => setValue(e.target.value)} />
      {(dup || error) && <div className="context-error small">{dup ? '名称已被使用，请编辑原条目或换个名称' : error}</div>}
      <div className="context-actions">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!k || !value.trim() || dup}
          onClick={() => void onSave(k, value).catch((err: unknown) => setError(errText(err)))}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

type Mode = 'view' | 'edit' | 'history';

function ContextEntryRow({
  entry: e,
  scope,
  layer,
  runId,
  own,
  open,
  onToggle,
  onMessage,
  onChanged,
}: {
  entry: ContextEntry;
  scope: string;
  layer: ContextLayer;
  runId: string | null;
  own: OwnWrite;
  open: boolean;
  onToggle(): void;
  onMessage(m: { tone: 'ok' | 'danger'; text: string }): void;
  onChanged(): void;
}): React.JSX.Element {
  const [mode, setMode] = useState<Mode>('view');
  const [draft, setDraft] = useState(e.value);
  const [conflict, setConflict] = useState<ContextEntry | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      onMessage({ tone: 'danger', text: errText(err) });
    } finally {
      setBusy(false);
    }
  };

  const write = (expected: number): Promise<void> =>
    act(async () => {
      const r = await own(layer, () => window.hub.contextSet(scope, e.key, draft, expected), (x) => x.ok);
      if (r.ok) {
        setConflict(null);
        setMode('view');
        onChanged();
      } else setConflict(r.conflict);
    });

  return (
    <div className={`context-item ${open ? 'is-open' : ''}`}>
      <div className="context-head" onClick={onToggle}>
        <span className="context-key" title={e.key}>
          {e.key}
        </span>
        {e.redacted && (
          <span title="疑似密钥的内容已隐藏">
            <Pill tone="warn">密钥已隐藏</Pill>
          </span>
        )}
        <span className="muted small context-author" title={`${authorLabel(e.author)}${e.taskId ? ` · ${e.taskId}` : ''} · ${when(e.updatedAt)}`}>
          {authorLabel(e.author)}
          {e.taskId && <span className="context-task"> · {e.taskId}</span>}
        </span>
        <span className="muted small context-size">{formatTokens(estimateTokens(e.value))}</span>
      </div>
      {open && mode === 'view' && (
        <>
          <pre className="context-value">{e.value}</pre>
          <div className="context-meta muted small">
            第 {e.version} 版 · {when(e.updatedAt)}
          </div>
          <div className="context-actions">
            <Button size="sm" variant="ghost" icon="pencil" disabled={busy} onClick={() => (setDraft(e.value), setConflict(null), setMode('edit'))}>
              编辑
            </Button>
            {layer === 'chat' && runId && (
              <Button
                size="sm"
                variant="ghost"
                icon="arrowUp"
                disabled={busy}
                title="复制到项目层，供同一项目的其他对话使用"
                onClick={() =>
                  void act(async () => {
                    await own('project', () => window.hub.contextPromote(runId, e.key));
                    onMessage({ tone: 'ok', text: `已将「${e.key}」提升到项目层` });
                  })
                }
              >
                提升到项目层
              </Button>
            )}
            {(e.history?.length ?? 0) > 0 && (
              <Button size="sm" variant="ghost" icon="rotate" disabled={busy} onClick={() => setMode('history')}>
                版本历史（{e.history!.length}）
              </Button>
            )}
            <span className="composer-spacer" />
            {confirmDelete ? (
              <>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await own(layer, () => window.hub.contextDelete(scope, e.key));
                      onChanged();
                    })
                  }
                >
                  确认删除
                </Button>
              </>
            ) : (
              <Button size="sm" variant="ghost" icon="trash" disabled={busy} onClick={() => setConfirmDelete(true)}>
                删除
              </Button>
            )}
          </div>
        </>
      )}
      {open && mode === 'edit' && (
        <div className="context-edit">
          {conflict ? (
            <ContextConflict
              mine={draft}
              current={conflict}
              busy={busy}
              onOverwrite={() => void write(conflict.version)}
              onDiscard={() => (setConflict(null), setMode('view'))}
            />
          ) : (
            <>
              <textarea aria-label={`编辑 ${e.key}`} rows={6} value={draft} onChange={(ev) => setDraft(ev.target.value)} autoFocus />
              <div className="context-actions">
                <Button size="sm" variant="ghost" onClick={() => setMode('view')}>
                  取消
                </Button>
                <Button size="sm" variant="primary" disabled={busy || draft === e.value} onClick={() => void write(e.version)}>
                  保存
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      {open && mode === 'history' && (
        <div className="context-history">
          {e.history?.map((h) => (
            <div key={h.version} className="context-history-item">
              <div className="context-history-head muted small">
                <span>
                  第 {h.version} 版 · {authorLabel(h.author)} · {when(h.updatedAt)}
                </span>
                <Button
                  variant="link"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await own(layer, () => window.hub.contextRestore(scope, e.key, h.version));
                      setMode('view');
                      onMessage({ tone: 'ok', text: `已恢复「${e.key}」的第 ${h.version} 版` });
                      onChanged();
                    })
                  }
                >
                  恢复此版本
                </Button>
              </div>
              <pre className="context-value">{h.value}</pre>
            </div>
          ))}
          <div className="context-actions">
            <Button size="sm" variant="ghost" onClick={() => setMode('view')}>
              返回
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 保存时发现条目已被别人改过：并排显示我的修改与当前内容 */
export function ContextConflict({
  mine,
  current,
  busy,
  onOverwrite,
  onDiscard,
}: {
  mine: string;
  current: ContextEntry;
  busy?: boolean;
  onOverwrite(): void;
  onDiscard(): void;
}): React.JSX.Element {
  return (
    <div className="context-conflict">
      <div className="context-error small">
        {authorLabel(current.author)} 已更新此条目（第 {current.version} 版，{when(current.updatedAt)}）。请选择要保留的内容。
      </div>
      <div className="context-conflict-cols">
        <div>
          <div className="context-conflict-title">我的修改</div>
          <pre className="context-value">{mine}</pre>
        </div>
        <div>
          <div className="context-conflict-title">当前内容</div>
          <pre className="context-value">{current.value}</pre>
        </div>
      </div>
      <div className="context-actions">
        <Button size="sm" variant="ghost" onClick={onDiscard}>
          放弃我的修改
        </Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={onOverwrite}>
          保留我的修改
        </Button>
      </div>
    </div>
  );
}

export function authorLabel(author: string): string {
  if (author === 'user') return '你';
  if (author.startsWith('node:')) return author.slice(5);
  return AGENT_LABELS[author as AgentId] ?? author;
}

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
