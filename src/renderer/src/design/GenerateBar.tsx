/**
 * 生成操作坞：选择 Agent 与通道、发散 / 收敛 / 补页、变体数；生成前显示预计消耗，并用徽标标明走哪个通道。
 */
import { useEffect, useMemo, useState } from 'react';
import { AGENT_LABELS, type AgentId } from '@shared/types';
import type { CandidateCard, DesignChannel, DesignEstimate, DesignOp, DesignProject, DesignRoute } from '@shared/design/types';
import { Button, Pill, RoundButton, Segmented, usePersisted } from '../ui';
import { AgentAvatar } from '../components/AgentAvatar';
import { isReady, useLocalAvailability } from '../availabilityStore';
import { designApi } from './api';
import { routeLabel, type DesignTarget } from './context';
import { cancelTask, generate, useDesign } from './designStore';
import { blockLabel } from './ops';

export type GenMode = 'diverge' | 'refine' | 'expand';

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const PROVIDER: Record<AgentId, DesignRoute['provider']> = { claude: 'anthropic', codex: 'openai', antigravity: 'google' };
const isAgents = (v: unknown): v is AgentId[] => Array.isArray(v) && v.every((a) => AGENTS.includes(a));
const isChannel = (v: unknown): v is DesignChannel => v === 'subscription' || v === 'api';

const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

export function estimateText(e: DesignEstimate): string {
  const tokens = `约 ${kTokens(e.inputTokens)} 输入 / ${kTokens(e.outputTokens)} 输出`;
  if (e.route.channel === 'api') return e.costUsd != null ? `${tokens} · 约 $${e.costUsd.toFixed(3)}` : tokens;
  return e.quotaHint ? `${tokens} · ${e.quotaHint}` : tokens;
}

interface Props {
  project: DesignProject;
  /** 当前选中的方案卡片 */
  card?: CandidateCard;
  target: DesignTarget | null;
}

/** 根据界面选择组装生成操作；条件不满足时返回原因 */
export function buildOp(
  mode: GenMode,
  routes: DesignRoute[],
  project: DesignProject,
  card: CandidateCard | undefined,
  target: DesignTarget | null,
  variants: number,
  pageId: string | undefined,
): { op: DesignOp } | { reason: string } {
  if (!routes.length) return { reason: '至少选择一个 Agent' };
  if (mode === 'diverge') {
    if (!project.brief) return { reason: '先整理简报' };
    return { op: { kind: 'diverge', routes } };
  }
  if (!card) return { reason: '先选中一张方案卡片' };
  if (mode === 'refine') {
    const path = target?.cardId === card.id ? target.path : '/pages/0';
    const annotationIds = card.annotations.filter((a) => !a.resolved && (a.path === path || a.path.startsWith(`${path}/`))).map((a) => a.id);
    return { op: { kind: 'refine', parentCardId: card.id, path, annotationIds, variants, routes } };
  }
  if (!pageId) return { reason: '所有简报页面都已生成' };
  return { op: { kind: 'expand', parentCardId: card.id, pageId, route: routes[0] } };
}

export function GenerateBar({ project, card, target }: Props): React.JSX.Element {
  const { map } = useLocalAvailability();
  const { tasks } = useDesign();
  const [mode, setMode] = useState<GenMode>('diverge');
  const [agents, setAgents] = usePersisted<AgentId[]>('design.agents', ['claude', 'codex', 'antigravity'], isAgents);
  const [channel, setChannel] = usePersisted<DesignChannel>('design.channel', 'subscription', isChannel);
  const [variants, setVariants] = useState(3);
  const missingPages = useMemo(
    () => (project.brief?.pages ?? []).filter((p) => card && !card.spec.pages.some((x) => x.id === p.id)),
    [project.brief, card],
  );
  const [pageId, setPageId] = useState<string | undefined>(undefined);
  const expandPage = missingPages.find((p) => p.id === pageId)?.id ?? missingPages[0]?.id;

  const routes: DesignRoute[] = useMemo(
    () => (mode === 'expand' ? agents.slice(0, 1) : agents).map((agent) => ({ agent, channel, provider: PROVIDER[agent] })),
    [agents, channel, mode],
  );
  const built = buildOp(mode, routes, project, card, target, variants, expandPage);
  const opKey = 'op' in built ? JSON.stringify(built.op) : '';

  const [estimates, setEstimates] = useState<{ key: string; list?: DesignEstimate[]; error?: string } | null>(null);
  useEffect(() => {
    if (!opKey) return setEstimates(null);
    let alive = true;
    const t = setTimeout(() => {
      void designApi()
        .estimate(project.id, JSON.parse(opKey) as DesignOp)
        .then((r) => alive && setEstimates(r.ok ? { key: opKey, list: r.value } : { key: opKey, error: r.error.message }))
        .catch(() => undefined);
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [opKey, project.id]);
  const est = estimates?.key === opKey ? estimates : null;

  const running = Object.values(tasks).filter((t) => t.status === 'running');
  const toggle = (a: AgentId): void => {
    if (mode === 'expand') return setAgents([a, ...agents.filter((x) => x !== a)]);
    setAgents(agents.includes(a) ? agents.filter((x) => x !== a) : AGENTS.filter((x) => x === a || agents.includes(x)));
  };
  const selectedAgents = mode === 'expand' ? agents.slice(0, 1) : agents;

  return (
    <div className="dz-gen composer-card">
      <div className="dz-gen-row">
        <Segmented<GenMode>
          size="sm"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'diverge', label: '发散', title: '所选 Agent 各出一个方向' },
            { value: 'refine', label: '收敛', title: '只改选中的区块，出 1–3 个变体' },
            { value: 'expand', label: '补页', title: '按简报补全其他页面' },
          ]}
        />
        <div className="dz-gen-agents" role="group" aria-label="选择 Agent">
          {AGENTS.map((a) => {
            const on = selectedAgents.includes(a);
            const ready = isReady(map?.[a]);
            return (
              <button
                key={a}
                type="button"
                className={`dz-agent ${on ? 'is-on' : ''} ${ready ? '' : 'is-unavailable'}`}
                aria-pressed={on}
                title={ready ? AGENT_LABELS[a] : `${AGENT_LABELS[a]} 当前不可用`}
                onClick={() => toggle(a)}
              >
                <AgentAvatar agent={a} size="sm" />
                {AGENT_LABELS[a]}
              </button>
            );
          })}
        </div>
        <Segmented<DesignChannel>
          size="sm"
          value={channel}
          onChange={setChannel}
          options={[
            { value: 'subscription', label: '订阅', title: '使用各家订阅通道的额度' },
            { value: 'api', label: 'API', title: '使用 API 通道按量付费（暂未开放）' },
          ]}
        />
        {mode === 'refine' && (
          <label className="dz-variants">
            变体
            <select value={variants} aria-label="变体数" onChange={(e) => setVariants(Number(e.target.value))}>
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        )}
        {mode === 'expand' && missingPages.length > 0 && (
          <select className="dz-expand-page" aria-label="目标页面" value={expandPage} onChange={(e) => setPageId(e.target.value)}>
            {missingPages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="dz-gen-row dz-gen-foot">
        <div className="dz-gen-info">
          {'reason' in built ? (
            <span className="muted small">{built.reason}</span>
          ) : (
            <>
              {built.op.kind === 'refine' && card && (
                <span className="dz-gen-target small" title={built.op.path}>
                  修改：{blockLabel(card.spec, built.op.path)}
                  {built.op.annotationIds.length > 0 && ` · ${built.op.annotationIds.length} 条批注`}
                </span>
              )}
              {(est?.list ?? routes.map((route) => ({ route }) as DesignEstimate)).map((e) => (
                <span key={e.route.agent} className="dz-gen-route">
                  <Pill tone={e.route.channel === 'api' ? 'warn' : 'neutral'}>{routeLabel(e.route)}</Pill>
                  {e.inputTokens != null && <span className="muted small">{estimateText(e)}</span>}
                </span>
              ))}
              {est?.error && <span className="dz-gen-error small">{est.error}</span>}
            </>
          )}
        </div>
        {running.length > 0 && (
          <span className="dz-gen-running small">
            生成中…{running.reduce((n, t) => n + t.cards, 0) > 0 && `已出 ${running.reduce((n, t) => n + t.cards, 0)} 张`}
            <Button size="sm" variant="ghost" onClick={() => running.forEach((t) => void cancelTask(t.taskId))}>
              停止
            </Button>
          </span>
        )}
        <RoundButton
          icon="arrowUp"
          label={'op' in built ? '开始生成' : built.reason}
          disabled={!('op' in built)}
          onClick={() => 'op' in built && void generate(built.op)}
        />
      </div>
    </div>
  );
}
