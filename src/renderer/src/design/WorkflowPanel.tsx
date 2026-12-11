import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_LABELS, type AgentId } from '@shared/types';
import type {
  DesignProject, DesignRoute, SaveWorkflowPreset, WorkflowEstimate,
  WorkflowInputValue, WorkflowPreset, WorkflowRequest, WorkflowRun, WorkflowRunCommand, WorkflowStep,
} from '@shared/design/types';
import { Button, Dialog, Field, IconButton, Pill } from '../ui';
import { designApi } from './api';
import { routeLabel } from './context';
import { flush, getDesignState, onProgress, useDesign } from './designStore';
import { estimateText } from './GenerateBar';
import { newId } from './ops';
import { PriceConfirmDialog, quoteProblem, usd } from './PriceConfirm';

const STATUS: Record<WorkflowRun['status'], string> = {
  running: '运行中', paused: '已暂停', 'awaiting-payment': '等待付费确认',
  completed: '已完成', cancelled: '已取消', failed: '运行失败',
};
const active = (run?: WorkflowRun | null): boolean =>
  run?.status === 'running' || run?.status === 'paused' || run?.status === 'awaiting-payment';
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

type Definition = Extract<SaveWorkflowPreset['source'], { kind: 'definition' }>['definition'];
type DraftStep = Omit<WorkflowStep, 'operation'> & { operation: string };
interface Draft {
  preset?: WorkflowPreset;
  name: string;
  inputs: Definition['inputs'];
  steps: DraftStep[];
}

const stepDraft = (step: WorkflowStep): DraftStep => ({ ...step, operation: JSON.stringify(step.operation, null, 2) });

function definition(draft: Draft): Definition {
  const name = draft.name.trim();
  if (!name || !draft.steps.length) throw new Error('请输入预设名称并添加至少一个步骤');
  const inputs = draft.inputs.map(({ key, label }) => ({ key: key.trim(), label: label.trim() }));
  if (inputs.some(({ key, label }) => !key || !label) || new Set(inputs.map(({ key }) => key)).size !== inputs.length) {
    throw new Error('每个参数都需要填写唯一的键名和显示名称');
  }
  const steps = draft.steps.map((step, index): WorkflowStep => {
    let operation: WorkflowStep['operation'];
    try {
      operation = JSON.parse(step.operation);
    } catch {
      throw new Error(`第 ${index + 1} 步的操作参数不是有效 JSON`);
    }
    if (!operation || typeof operation.kind !== 'string' || !step.label.trim()) throw new Error(`请填写第 ${index + 1} 步的名称和操作类型`);
    return { ...step, label: step.label.trim(), operation };
  });
  return { name, inputs, steps };
}

function WorkflowEditor({ draft, onChange }: { draft: Draft; onChange(value: Draft): void }): React.JSX.Element {
  const updateStep = (id: string, edits: Partial<DraftStep>): void =>
    onChange({ ...draft, steps: draft.steps.map((step) => step.id === id ? { ...step, ...edits } : step) });
  const move = (index: number, direction: -1 | 1): void => {
    const steps = [...draft.steps];
    const target = index + direction;
    [steps[index], steps[target]] = [steps[target], steps[index]];
    onChange({ ...draft, steps });
  };
  return (
    <div className="dz-workflow-editor">
      <Field label="预设名称"><input value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} /></Field>
      {draft.inputs.map((input, i) => <div key={i} className="dz-workflow-row">
        <input aria-label={`参数 ${i + 1} 的键`} placeholder="参数键名（如 brief）" value={input.key} onChange={(e) => onChange({
          ...draft, inputs: draft.inputs.map((item, index) => index === i ? { ...item, key: e.target.value } : item),
        })} />
        <input aria-label={`参数 ${i + 1} 的名称`} placeholder="显示名称（如 设计需求）" value={input.label} onChange={(e) => onChange({
          ...draft, inputs: draft.inputs.map((item, index) => index === i ? { ...item, label: e.target.value } : item),
        })} />
        <IconButton size="sm" icon="trash" label={`删除参数 ${i + 1}`} onClick={() => onChange({ ...draft, inputs: draft.inputs.filter((_, index) => index !== i) })} />
      </div>)}
      <Button size="sm" variant="ghost" onClick={() => onChange({ ...draft, inputs: [...draft.inputs, { key: '', label: '' }] })}>添加参数</Button>
      {draft.steps.map((step, index) => (
        <fieldset className="dz-workflow-step-editor" key={step.id}>
          <legend>第 {index + 1} 步</legend>
          <Field label="步骤名称"><input value={step.label} onChange={(e) => updateStep(step.id, { label: e.target.value })} /></Field>
          <Field label="操作参数（JSON）" hint={'用 {"ref":"input","key":"参数键"} 引用参数，用 {"ref":"step","stepId":"步骤 ID","output":"first-card"} 引用前序产物。'}>
            <textarea spellCheck={false} rows={4} className="dz-workflow-json" value={step.operation} onChange={(e) => updateStep(step.id, { operation: e.target.value })} />
          </Field>
          <div className="dz-workflow-row">
            <label className="small"><input type="checkbox" checked={step.pauseBefore ?? false} onChange={(e) => updateStep(step.id, { pauseBefore: e.target.checked })} /> 等我确认</label>
            <span className="muted small">ID {step.id}</span>
            <Button size="sm" variant="ghost" disabled={index === 0} onClick={() => move(index, -1)}>上移</Button>
            <Button size="sm" variant="ghost" disabled={index === draft.steps.length - 1} onClick={() => move(index, 1)}>下移</Button>
            <IconButton size="sm" icon="trash" label={`删除第 ${index + 1} 步`} onClick={() => onChange({ ...draft, steps: draft.steps.filter((item) => item.id !== step.id) })} />
          </div>
        </fieldset>
      ))}
      <Button size="sm" variant="ghost" onClick={() => onChange({ ...draft, steps: [...draft.steps,
        stepDraft({ id: newId('step'), label: '整理简报', operation: { kind: 'brief', text: '' } }),
      ] })}>添加步骤</Button>
    </div>
  );
}

const JSON_FIELDS = new Set(['routes', 'route', 'directions', 'size', 'format', 'region', 'variants', 'cardIds', 'pageIds', 'annotationIds', 'referenceAssetIds']);

function inputField(preset: WorkflowPreset, key: string): string {
  const referencesKey = (value: unknown): boolean => !!value && typeof value === 'object'
    && 'ref' in value && value.ref === 'input' && 'key' in value && value.key === key;
  for (const { operation } of preset.steps) {
    for (const [field, value] of Object.entries(operation)) {
      if (referencesKey(value)) return field;
      if (field === 'cardIds' && Array.isArray(value) && value.some(referencesKey)) return 'cardId';
    }
  }
  return '';
}

const AGENT_ROUTES: Record<AgentId, DesignRoute> = {
  claude: { agent: 'claude', provider: 'anthropic', channel: 'subscription' },
  codex: { agent: 'codex', provider: 'openai', channel: 'subscription' },
  antigravity: { agent: 'antigravity', provider: 'google', channel: 'subscription' },
};
const AGENTS = Object.keys(AGENT_ROUTES) as AgentId[];
const BUILTIN_SIZES = [{ width: 1024, height: 1024 }, { width: 1536, height: 1024 }, { width: 1024, height: 1536 }];

function WorkflowParameter({ preset, project, input, value, busy, onChange }: {
  preset: WorkflowPreset; project: DesignProject; input: WorkflowPreset['inputs'][number];
  value: string; busy: boolean; onChange(value: string): void;
}): React.JSX.Element {
  const field = inputField(preset, input.key);
  if (preset.kind === 'builtin' && (field === 'routes' || field === 'directions')) {
    const selected = value ? JSON.parse(value) as (DesignRoute | { route: DesignRoute })[] : [];
    const agents = selected.map((item) => 'route' in item ? item.route.agent : item.agent);
    const selectedChannel = selected.find((item) => !('route' in item)) as DesignRoute | undefined;
    const channel = selectedChannel?.channel ?? 'subscription';
    const single = input.key === 'refiner';
    const write = (ids: AgentId[], routeChannel: DesignRoute['channel']): void => onChange(JSON.stringify(ids.map((id) => {
      const route = { ...AGENT_ROUTES[id], channel: routeChannel };
      return field === 'directions' ? { route, mode: 'svg-only' } : route;
    })));
    return <fieldset className="dz-review-targets">
      <legend>{input.label}</legend>
      <div className="dz-workflow-row">
        {AGENTS.map((id) => <label key={id} className="small">
          <input type={single ? 'radio' : 'checkbox'} name={single ? input.key : undefined} disabled={busy} checked={agents.includes(id)}
            onChange={(e) => write(single ? [id] : e.target.checked ? [...agents, id] : agents.filter((agent) => agent !== id), channel)} />
          {AGENT_LABELS[id]}
        </label>)}
      </div>
      {preset.id === 'quick-ui' ? <Field label="通道类型">
        <select disabled={busy || agents.length === 0} value={channel} onChange={(e) => write(agents, e.target.value as DesignRoute['channel'])}>
          <option value="subscription">订阅</option><option value="api">按量付费 API</option>
        </select>
      </Field> : <span className="muted small">订阅</span>}
    </fieldset>;
  }
  if (preset.kind === 'builtin' && field === 'size') return <Field label={input.label}>
    <select value={value} disabled={busy} onChange={(e) => onChange(e.target.value)}>
      <option value="">选择尺寸</option>
      {BUILTIN_SIZES.map((size) => <option key={size.width + 'x' + size.height} value={JSON.stringify(size)}>{size.width} × {size.height}</option>)}
    </select>
  </Field>;
  if (field === 'cardId' || field === 'parentCardId') return <Field label={input.label}>
    <select value={value} disabled={busy} onChange={(e) => onChange(e.target.value)}>
      <option value="">选择项目卡片</option>
      {project.cards.filter((card) => 'spec' in card || 'name' in card).map((card) =>
        <option key={card.id} value={card.id}>{'spec' in card ? card.spec.name : card.name}</option>)}
    </select>
  </Field>;
  return <Field label={input.label} hint={JSON_FIELDS.has(field) ? '输入 JSON' : undefined}>
    <input value={value} disabled={busy} onChange={(e) => onChange(e.target.value)} />
  </Field>;
}

function inputValues(preset: WorkflowPreset, values: Record<string, string>): WorkflowRequest['inputs'] {
  return Object.fromEntries(preset.inputs.map(({ key, label }) => {
    const value = values[key]?.trim();
    if (!value) throw new Error(`请填写参数「${label}」`);
    if (!JSON_FIELDS.has(inputField(preset, key))) return [key, value];
    try {
      const parsed = JSON.parse(value) as WorkflowInputValue;
      if (preset.kind === 'builtin' && Array.isArray(parsed) && !parsed.length) throw new Error('缺少生成通道');
      return [key, parsed];
    } catch {
      throw new Error(`参数「${label}」需要有效 JSON`);
    }
  }));
}

function showRun(run: WorkflowRun, previous?: WorkflowRun): void {
  if (getDesignState().workflowRuns[run.projectId] !== previous) return;
  onProgress({ type: 'workflow-progress', taskId: run.runId, projectId: run.projectId, run });
}

export function WorkflowControl({ project }: { project: DesignProject }): React.JSX.Element {
  const { workflowRuns, tasks, dirty } = useDesign();
  const run = workflowRuns[project.id];
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<WorkflowPreset[]>([]);
  const [presetId, setPresetId] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [historyName, setHistoryName] = useState<string | null>(null);
  const [quoted, setQuoted] = useState<{ request: WorkflowRequest; estimate: WorkflowEstimate } | null>(null);
  const [runDefinition, setRunDefinition] = useState<{ runId: string; preset: WorkflowPreset } | null>(null);
  const [paymentQuote, setPaymentQuote] = useState<WorkflowRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [pauseRequested, setPauseRequested] = useState<string | null>(null);
  const [error, setError] = useState('');
  const preset = presets.find((item) => item.id === presetId);
  const runPreset = runDefinition?.runId === run?.runId ? runDefinition?.preset
    : presets.find((item) => item.kind === 'builtin' && item.id === run?.presetId);
  const activeRun = active(run);
  const payment = run?.status === 'awaiting-payment' ? run : null;
  const paymentProblem = payment ? quoteProblem(payment.estimates) : null;
  const currentEstimate = !dirty && quoted?.estimate.projectRev === project.rev ? quoted : null;
  const hasApi = currentEstimate?.estimate.steps.some((step) => step.estimates.some((item) => item.route.channel === 'api'));
  const history = Object.values(tasks).flatMap((task) =>
    task.projectId === project.id && task.status === 'done' && task.operation
      ? [{ operation: task.operation, cardIds: task.cardIds ?? [] }] : []).slice(-32);

  useEffect(() => {
    const api = designApi();
    if (!api.getWorkflowRun) return;
    const previous = getDesignState().workflowRuns[project.id];
    let alive = true;
    void api.getWorkflowRun(project.id).then((r) => {
      if (alive && r.ok && r.value) showRun(r.value, previous);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [project.id]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      try {
        const result = await designApi().listWorkflowPresets();
        if (!alive) return;
        if (result.ok) {
          setPresets(result.value);
          setPresetId((id) => result.value.some((item) => item.id === id) ? id : result.value[0]?.id ?? '');
        } else setError(result.error.message);
      } catch (err) {
        if (alive) setError(errorMessage(err));
      }
    })();
    return () => { alive = false; };
  }, [open]);

  const action = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const choose = (id: string): void => {
    setPresetId(id);
    setValues({});
    setQuoted(null);
    setError('');
  };

  const change = async (command: WorkflowRunCommand): Promise<void> => {
    if (!run) return;
    if (command.kind === 'resume' || command.kind === 'confirm-payment') await flush();
    const current = getDesignState();
    if (current.project?.id !== project.id || current.opening || current.workflowRuns[project.id] !== run) return;
    const result = await designApi().controlWorkflow(run.runId, command);
    if (!result.ok) {
      if (command.kind === 'confirm-payment' && result.error.retryable) {
        const latest = await designApi().getWorkflowRun(project.id);
        if (latest.ok && latest.value) showRun(latest.value, run);
      }
      throw new Error(result.error.message);
    }
    showRun(result.value, run);
    if (command.kind === 'pause') setPauseRequested(run.runId);
    if (command.kind === 'resume') setPauseRequested(null);
  };

  const estimate = async (): Promise<void> => {
    if (!preset) return;
    setQuoted(null);
    const request: WorkflowRequest = {
      projectId: project.id,
      presetId: preset.id,
      ...(preset.kind === 'custom' ? { presetRev: preset.rev } : {}),
      inputs: inputValues(preset, values),
    };
    await flush();
    if (getDesignState().project?.id !== project.id || getDesignState().opening) return;
    const result = await designApi().estimateWorkflow(request);
    if (!result.ok) throw new Error(result.error.message);
    setQuoted({ request, estimate: result.value });
  };

  const start = async (): Promise<void> => {
    if (!currentEstimate) return;
    await flush();
    const current = getDesignState();
    if (current.project?.id !== project.id || current.opening || current.project.rev !== currentEstimate.estimate.projectRev) {
      setQuoted(null);
      throw new Error('项目内容已变更，请重新预估');
    }
    const previous = current.workflowRuns[project.id];
    const result = await designApi().startWorkflow(currentEstimate.request, currentEstimate.estimate.projectRev);
    if (!result.ok) throw new Error(result.error.message);
    setQuoted(null);
    setPauseRequested(null);
    if (preset) setRunDefinition({ runId: result.value.runId, preset });
    showRun(result.value, previous);
  };

  const savePreset = async (): Promise<void> => {
    const original = draft?.preset;
    const target: SaveWorkflowPreset['target'] = original?.kind === 'custom'
      ? { kind: 'existing', id: original.id, baseRev: original.rev } : { kind: 'new' };
    const source = draft ? { kind: 'definition' as const, definition: definition(draft) }
      : { kind: 'history' as const, name: historyName?.trim() ?? '', entries: history };
    if (source.kind === 'history' && (!source.name || !source.entries.length)) throw new Error('请输入预设名称，并先完成至少一次设计操作');
    const result = await designApi().saveWorkflowPreset({ target, source });
    if (!result.ok) throw new Error(result.error.message);
    setPresets((list) => [...list.filter((item) => item.id !== result.value.id), result.value]);
    choose(result.value.id);
    setDraft(null);
    setHistoryName(null);
  };

  const remove = async (): Promise<void> => {
    if (preset?.kind !== 'custom' || !window.confirm(`确定删除流程预设「${preset.name}」吗？删除后无法恢复。`)) return;
    const result = await designApi().removeWorkflowPreset(preset.id, preset.rev);
    if (!result.ok) throw new Error(result.error.message);
    const rest = presets.filter((item) => item.id !== preset.id);
    setPresets(rest);
    choose(rest[0]?.id ?? '');
  };

  const close = (): void => {
    if (busy) return;
    setOpen(false);
    setDraft(null);
    setHistoryName(null);
    setPaymentQuote(null);
    setQuoted(null);
    setError('');
  };

  return (
    <>
      <Button size="sm" variant={activeRun ? 'soft' : 'ghost'} onClick={() => { setError(''); setOpen(true); }}>
        {activeRun ? `流程 · ${STATUS[run.status]}` : '流程预设'}
      </Button>
      {open && (!paymentQuote || paymentQuote !== payment) && createPortal(
        <Dialog title={draft ? '编辑流程预设' : historyName !== null ? '从操作历史存为预设' : '流程预设'} width={620} onClose={close}
          footer={(draft || historyName !== null) ? <>
            <Button variant="ghost" disabled={busy} onClick={() => { setDraft(null); setHistoryName(null); setError(''); }}>返回</Button>
            <Button variant="primary" disabled={busy} onClick={() => void action(savePreset)}>保存预设</Button>
          </> : undefined}>
          {error && <p role="alert" className="dz-gen-error small">{error}</p>}
          {draft ? <WorkflowEditor draft={draft} onChange={setDraft} /> : historyName !== null ? <>
            <Field label="预设名称"><input value={historyName} onChange={(e) => setHistoryName(e.target.value)} /></Field>
            <p className="muted small">将保存本次会话已完成的 {history.length} 步操作为流程预设</p>
          </> : <>
            {run && <section className="dz-workflow-run" aria-label="流程运行进度">
              <div className="dz-workflow-row">
                <Pill tone={run.status === 'failed' ? 'warn' : 'accent'}>{STATUS[run.status]}</Pill>
                <span>{runPreset?.name ?? run.presetId}</span>
                <span className="muted small">{run.completedStepIds.length}/{run.totalSteps} 步完成</span>
              </div>
              <progress aria-label="步骤进度" max={Math.max(1, run.totalSteps)} value={run.completedStepIds.length} />
              {runPreset && <ol className="dz-p4-estimates">
                {runPreset.steps.map((step) => <li className="small" key={step.id} aria-current={run.stepId === step.id ? 'step' : undefined}>
                  {step.label} · {run.completedStepIds.includes(step.id) ? '已完成' : run.stepId === step.id ? STATUS[run.status] : '待运行'}
                </li>)}
              </ol>}
              {!runPreset && run.stepId && <p className="muted small">当前步骤：{run.stepId}</p>}
              {run.status === 'failed' && <p role="alert">{run.error.message}</p>}
              {run.status === 'paused' && run.reason === 'checkpoint' && <p className="small">已到确认点，确认当前结果后点击「继续」运行下一步。</p>}
              {paymentProblem && <p role="alert" className="small">{paymentProblem}</p>}
              <div className="dz-workflow-row">
                {run.status === 'running' && <Button size="sm" variant="soft" disabled={busy || pauseRequested === run.runId}
                  onClick={() => void action(() => change({ kind: 'pause' }))}>{pauseRequested === run.runId ? '本步完成后暂停' : '暂停'}</Button>}
                {run.status === 'paused' && <Button size="sm" variant="primary" disabled={busy} onClick={() => void action(() => change({ kind: 'resume' }))}>继续</Button>}
                {payment && <Button size="sm" variant="primary" disabled={busy || !!paymentProblem || !payment.estimates.some((entry) => entry.route.channel === 'api')}
                  onClick={() => setPaymentQuote(payment)}>查看报价并确认</Button>}
                {activeRun && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void action(() => change({ kind: 'cancel' }))}>取消运行</Button>}
              </div>
            </section>}
            <Field label="选择流程预设"><select value={preset?.id ?? ''} onChange={(e) => choose(e.target.value)} disabled={busy}>
              {!presets.length && <option value="">暂无预设</option>}
              {presets.map((item) => <option key={item.id} value={item.id}>{item.name}{item.kind === 'builtin' ? ' · 内置' : ''}</option>)}
            </select></Field>
            <div className="dz-workflow-row">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft({ name: '', inputs: [], steps: [] })}>新建预设</Button>
              <Button size="sm" variant="ghost" disabled={busy || !preset} onClick={() => preset && setDraft({
                preset, name: preset.kind === 'builtin' ? `${preset.name} 副本` : preset.name, inputs: preset.inputs, steps: preset.steps.map(stepDraft),
              })}>{preset?.kind === 'builtin' ? '复制并编辑' : '编辑预设'}</Button>
              {preset?.kind === 'custom' && <Button size="sm" variant="ghost" disabled={busy || (activeRun && run.presetId === preset.id)}
                onClick={() => void action(remove)}>删除预设</Button>}
              <Button size="sm" variant="ghost" disabled={busy || !history.length} onClick={() => setHistoryName('')}>存为预设</Button>
            </div>
            {preset?.inputs.map((input) => <WorkflowParameter
              key={input.key} preset={preset} project={project} input={input} busy={busy} value={values[input.key] ?? ''}
              onChange={(value) => { setValues({ ...values, [input.key]: value }); setQuoted(null); }} />)}
            {preset && <ol className="dz-p4-estimates">
              {preset.steps.map((step) => {
                const entry = currentEstimate?.estimate.steps.find((item) => item.stepId === step.id);
                return <li key={step.id} className="small">
                  {step.label}{step.pauseBefore && ' · 等我确认'}{entry?.approximate && ' · 近似预估'}
                  {entry?.estimates.map((item, i) => <div key={i} className="muted">{routeLabel(item.route)} · {estimateText(item)}</div>)}
                </li>;
              })}
            </ol>}
            {currentEstimate && <p className="small">
              合计约 {currentEstimate.estimate.inputTokens} 输入 / {currentEstimate.estimate.outputTokens} 输出 token
              {hasApi && (currentEstimate.estimate.costUsd ? ` · API ${usd(currentEstimate.estimate.costUsd.min)}–${usd(currentEstimate.estimate.costUsd.max)}` : ' · 费用将在执行到付费步骤前单独报价')}
            </p>}
            {quoted && !currentEstimate && <p className="muted small">项目内容已变更，请重新预估。</p>}
            <div className="dz-workflow-row">
              <Button size="sm" variant="soft" disabled={busy || !preset || activeRun} onClick={() => void action(estimate)}>预估整条流程</Button>
              {currentEstimate && <Button size="sm" variant="primary" disabled={busy || activeRun} onClick={() => void action(start)}>开始流程</Button>}
            </div>
          </>}
        </Dialog>, document.body)}
      {open && payment && paymentQuote === payment && createPortal(
        <PriceConfirmDialog list={payment.estimates} busy={busy} onCancel={() => setPaymentQuote(null)} onConfirm={() => {
          const confirmation = payment.estimates.find((entry) => entry.route.channel === 'api')?.confirmation;
          if (!confirmation || quoteProblem(payment.estimates)) return;
          setPaymentQuote(null);
          void action(() => change({ kind: 'confirm-payment', stepId: payment.stepId, token: confirmation.token }));
        }} />, document.body)}
    </>
  );
}
