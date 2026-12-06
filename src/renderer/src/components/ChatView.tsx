import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActionCard, Button, Icon, IconButton, Pill } from '../ui';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AgentAvatar } from './AgentAvatar';
import { Composer, type ComposerHandle, type ComposerRestore, type ComposerSendOptions } from './Composer';
import { ModelPicker } from './ModelPicker';
import {
  AGENT_LABELS,
  AVAILABILITY_LABELS,
  DEFAULT_ROLES,
  ROLE_LABELS,
  type AgentId,
  type AvailabilityMap,
  type ChatSendOptions,
  type NodeRunState,
  type Role,
  type RoleAssignment,
  type RoleScores,
  type RunKind,
  type RunLifecycle,
} from '@shared/types';
import { useAgentStore } from '../agentStore';
import { availabilityReason, availabilityShort, expectedLead, isReady, launchAgent, useAvailability } from '../availabilityStore';
import { ArtifactCard } from './ArtifactCard';
import { AttachmentList, attachmentToDraft } from './Attachments';
import { QueuedBubble } from './QueuedBubble';
import { AvailabilityNotice, computeGate, describeIssues } from './AvailabilityNotice';
import {
  failReasonText,
  isMemberTask,
  LEAD_TITLE,
  type ChatDerived,
  type ChatItem as Item,
  type ChatNodeInfo,
  type TaskResultInfo,
} from '../run/deriveChat';
import type { RestoreSignal } from '../run/useRunView';
import { previewRoles } from '../run/previewRoles';
import type { RewindRequest } from './RewindDialog';

export type { ChatNodeInfo } from '../run/deriveChat';

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

interface Props {
  runId: string | null;
  kind: RunKind | null;
  derived: ChatDerived;
  busy: boolean;
  canApprove: boolean;
  /** 新对话使用的工作区；已开始的对话为其工作区 */
  workspace: string;
  recentWorkspaces: string[];
  onWorkspaceChange(dir: string): void;
  onPickWorkspace(): void;
  onStop(): void;
  /** main：主区域居中大号布局；side：右侧栏紧凑布局 */
  layout: 'main' | 'side';
  onApprove(nodeId: string, ok: boolean): void;
  onPermission(requestId: string, allow: boolean): void;
  /** 对话任务 / 新对话：发给统筹；返回 false 表示发送失败 */
  onChatSend(text: string, opts?: ChatSendOptions): Promise<boolean>;
  /** 工作流运行：追问某个节点 */
  onFollowUp(nodeId: string, text: string): void;
  onQueueEdit(id: string, text: string): Promise<unknown>;
  onQueueWithdraw(id: string): Promise<unknown>;
  onTaskCancel(taskId: string): Promise<unknown>;
  /** 实时收到的排队退回（放回输入框） */
  restore?: RestoreSignal | null;
  /** 分页：还有更早的事件；滚动到顶部或点按钮时加载 */
  hasOlder?: boolean;
  loadingOlder?: boolean;
  /** 已加载片段的起始下标（变化时保持滚动位置） */
  startIndex?: number;
  onLoadOlder?(): Promise<number>;
  /** 对话的生命周期：archived 只读、missing 工作区不存在 */
  lifecycle?: RunLifecycle;
  onUnarchive?(): Promise<unknown>;
  onRelocate?(): Promise<unknown>;
  /** 消息悬停菜单：从这里分支 / 编辑并重新开始 / 重试；不传则不显示菜单 */
  onRewind?(req: RewindRequest): void;
  /** 菜单不可用的原因（运行中、已归档等） */
  rewindBlocked?: string | null;
  /** 聊天顶部的提示（如工作区文件不是此分支的状态） */
  topBanner?: React.ReactNode;
  /** 分支起点：显示父对话标题并可打开 */
  runTitle?(id: string): string | undefined;
  onOpenRun?(id: string): void;
  /** 项目评审得出的分工（欢迎语预览用） */
  projectRoles?: { roles: RoleAssignment; scores?: RoleScores } | null;
  /** 运行位置选择（DevicePicker） */
  device?: React.ReactNode;
  /** 运行位置为远程设备时的设备名 */
  remoteLabel?: string;
  /** 运行位置导致不能发送的原因（设备未连接、还没选择远程文件夹等） */
  locationBlocked?: string | null;
}

/** 对话模式：传统聊天界面。对话任务中用户直接与统筹交流；工作流运行则同步展示进度 */
export function ChatView(props: Props): React.JSX.Element {
  const { runId, kind, derived, busy } = props;
  const { nodes, nodeStates, items, queue } = derived;
  const end = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  /** 加载更早事件前记下的滚动高度，加载后据此保持可视位置 */
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const prepended = useRef(false);
  /** 正在编辑的轮（按轮号而不是下标：加载更早的消息后下标会变） */
  const [editing, setEditing] = useState<{ turn: number; text: string } | null>(null);
  const archived = props.lifecycle === 'archived';
  const missing = props.lifecycle === 'missing';
  const isChat = kind === 'chat' || !runId;
  const { map: availability, launching } = useAvailability();
  const { roles } = useAgentStore();
  const [cancelling, setCancelling] = useState<Set<string>>(new Set());

  // 加载更早的事件后：内容加在上方，按高度差恢复滚动位置（不跳到底部）
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a) return;
    anchor.current = null;
    prepended.current = true;
    el.scrollTop = el.scrollHeight - a.height + a.top;
  }, [props.startIndex]);

  useEffect(() => {
    if (prepended.current) {
      prepended.current = false;
      return;
    }
    void end.current?.scrollIntoView?.({ block: 'end' });
  }, [items.length, queue.length]);

  // 切换对话时退出编辑
  useEffect(() => setEditing(null), [runId]);

  const loadOlder = (): void => {
    const el = scroller.current;
    if (!props.onLoadOlder || !props.hasOlder || props.loadingOlder) return;
    anchor.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null;
    void props.onLoadOlder().then((n) => {
      if (!n) anchor.current = null;
    });
  };

  const onScroll = (): void => {
    const el = scroller.current;
    if (el && el.scrollTop < 60) loadOlder();
  };

  const rewind = (it: Extract<Item, { kind: 'user' }>, mode: RewindRequest['mode'], text?: string): void => {
    if (!runId || !it.turn || !props.onRewind) return;
    const ws = derived.workspace ?? props.workspace;
    const attachments = mode === 'branch' ? undefined : (it.attachments ?? []).map((a) => attachmentToDraft(ws, a).draft);
    props.onRewind({
      runId,
      mode,
      turn: it.turn,
      keepTurns: mode === 'branch' ? it.turn : it.turn - 1,
      text: mode === 'branch' ? undefined : (text ?? it.text),
      attachments,
    });
    setEditing(null);
  };

  const followTargets = Object.entries(nodes)
    .filter(([, n]) => n.agent && n.sessionId)
    .map(([id, n]) => ({ id, label: `${AGENT_LABELS[n.agent!]} · ${n.title}` }));

  const running = Object.entries(nodeStates)
    .filter(([, s]) => s === 'running')
    .map(([id]) => id);

  const cancelTask = (id: string): void => {
    setCancelling((s) => new Set(s).add(id));
    void props.onTaskCancel(id).finally(() =>
      setCancelling((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      }),
    );
  };

  const reassign = (nodeId: string, to: AgentId): void => {
    void props.onChatSend(`请把 ${nodeId} 改派给 ${AGENT_LABELS[to]}`, { intent: 'supplement' });
  };

  // ---- 可用性：发送前提示 ----
  const gate = useMemo(() => (isChat ? computeGate(availability, roles) : computeGate(null, roles)), [isChat, availability, roles]);
  const [ackSignature, setAckSignature] = useState('');
  const [launchError, setLaunchError] = useState<string | null>(null);
  // 「这次换成」只作用于这条待发送的消息：随 ChatSendOptions.roleOverride 发送，不改分工设置
  const [overrideFor, setOverrideFor] = useState<string | null>(null);
  const activeOverride = overrideFor && overrideFor === gate.signature ? gate.override : null;
  const overrideRef = useRef<Partial<RoleAssignment> | null>(null);
  overrideRef.current = activeOverride;
  const showIssues = gate.issues.length > 0 && ackSignature !== gate.signature && !activeOverride;
  const launchable = [...new Set(gate.issues.filter((i) => i.avail.canLaunch).map((i) => i.agent))];

  const notice = gate.blocked ? (
    <AvailabilityNotice tone="danger">{gate.blocked}</AvailabilityNotice>
  ) : showIssues ? (
    <AvailabilityNotice
      actions={
        <>
          {launchable.map((a) => (
            <Button
              key={a}
              size="sm"
              variant="primary"
              disabled={launching !== null}
              onClick={() => {
                setLaunchError(null);
                void launchAgent(a).catch((err: unknown) =>
                  setLaunchError(`启动 ${AGENT_LABELS[a]} 失败：${err instanceof Error ? err.message : String(err)}`),
                );
              }}
            >
              {launching === a ? `正在启动 ${AGENT_LABELS[a]}…` : `启动 ${AGENT_LABELS[a]}`}
            </Button>
          ))}
          {gate.swap && (
            <Button
              size="sm"
              title="仅这次发送使用临时分工"
              onClick={() => {
                overrideRef.current = gate.override;
                setOverrideFor(gate.signature);
                composer.current?.submit();
              }}
            >
              这次换成 {gate.swapLabel}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            title="由统筹处理"
            onClick={() => {
              setAckSignature(gate.signature);
              composer.current?.submit();
            }}
          >
            仍然发送
          </Button>
        </>
      }
    >
      {describeIssues(gate.issues)}
      {launchError && <div className="composer-notice-error">{launchError}</div>}
    </AvailabilityNotice>
  ) : activeOverride ? (
    <AvailabilityNotice
      tone="neutral"
      icon="users"
      actions={
        <Button size="sm" variant="ghost" onClick={() => setOverrideFor(null)}>
          撤销
        </Button>
      }
    >
      这条消息将临时改为：
      {(Object.keys(activeOverride) as Role[]).map((r) => `${ROLE_LABELS[r]} → ${AGENT_LABELS[activeOverride[r]!]}`).join('，')}
      （不改你的分工设置）
    </AvailabilityNotice>
  ) : null;

  const restore = useMemo<ComposerRestore | null>(() => {
    const r = props.restore;
    if (!r || r.runId !== runId) return null;
    const ws = derived.workspace ?? props.workspace;
    return {
      id: r.id,
      text: r.items.map((i) => (i.intent === 'correction' ? `【纠正】${i.text}` : i.text)).join('\n\n'),
      drafts: r.items.flatMap((i) => (i.attachments ?? []).map((a) => attachmentToDraft(ws, a))),
      reason: r.reason,
    };
    // 只在新的退回信号到达时重新计算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.restore?.id]);

  const send = (text: string, opts: ComposerSendOptions, target?: string): Promise<boolean> | void => {
    if (!isChat) return void (target && props.onFollowUp(target, text));
    const roleOverride = overrideRef.current ?? undefined;
    const p = props.onChatSend(text, {
      intent: opts.intent,
      attachments: opts.attachments.length ? opts.attachments : undefined,
      roleOverride,
    });
    if (roleOverride) void p.then((ok) => ok && setOverrideFor(null));
    return p;
  };

  const runWorkspace = derived.workspace ?? (runId ? undefined : props.workspace);

  const lifecycleNotice = archived ? (
    <AvailabilityNotice
      tone="neutral"
      icon="archive"
      actions={
        props.onUnarchive && (
          <Button size="sm" variant="primary" onClick={() => void props.onUnarchive?.()}>
            恢复对话
          </Button>
        )
      }
    >
      此对话已归档。恢复后即可继续发送消息。
    </AvailabilityNotice>
  ) : missing ? (
    <AvailabilityNotice
      tone="danger"
      icon="folder"
      actions={
        props.onRelocate && (
          <Button size="sm" variant="primary" onClick={() => void props.onRelocate?.()}>
            重新定位文件夹
          </Button>
        )
      }
    >
      找不到项目文件夹。请重新定位后继续对话。
    </AvailabilityNotice>
  ) : null;
  const readOnly = isChat && !!runId && (archived || missing);

  return (
    <div className={`chat chat-${props.layout}`}>
      {props.topBanner && <div className="chat-top-banner">{props.topBanner}</div>}
      <div className="chat-scroll" ref={scroller} onScroll={props.hasOlder ? onScroll : undefined}>
        {props.hasOlder && (
          <div className="chat-older">
            <Button variant="link" disabled={props.loadingOlder} onClick={loadOlder}>
              {props.loadingOlder ? '正在加载更早的消息…' : '加载更早的消息'}
            </Button>
          </div>
        )}
        {!runId && (
          <div className="chat-empty">
            <div className="chat-empty-logo">
              <AgentAvatar agent="claude" size="lg" />
              <AgentAvatar agent="codex" size="lg" />
              <AgentAvatar agent="antigravity" size="lg" />
            </div>
            <div className="chat-empty-title">你想完成什么？</div>
            <EmptyHint projectRoles={props.projectRoles} />
          </div>
        )}
        {items.map((it, i) => {
          const prev = items[i - 1];
          const node = 'nodeId' in it ? nodes[it.nodeId] : undefined;
          const showHeader =
            (it.kind === 'text' || it.kind === 'tools' || it.kind === 'status' || it.kind === 'error') &&
            !(prev && 'nodeId' in prev && prev.nodeId === it.nodeId && prev.kind !== 'dispatch' && prev.kind !== 'user');
          if (it.kind === 'user' && isChat && it.nodeId === 'lead' && runId) {
            return (
              <UserMessage
                key={i}
                item={it}
                workspace={runWorkspace}
                editing={it.turn !== undefined && editing?.turn === it.turn ? editing.text : null}
                menu={!!props.onRewind && !!it.turn}
                blocked={props.rewindBlocked ?? null}
                onEditStart={() => it.turn && setEditing({ turn: it.turn, text: it.text })}
                onEditChange={(text) => it.turn && setEditing({ turn: it.turn, text })}
                onEditCancel={() => setEditing(null)}
                onEditSubmit={(text) => rewind(it, 'edit', text)}
                onBranch={() => rewind(it, 'branch')}
                onRetry={() => rewind(it, 'retry')}
              />
            );
          }
          if (it.kind === 'branch') {
            const parent = props.runTitle?.(it.parentRunId);
            return (
              <div key={i} className="chat-branch">
                <Icon name="branch" size={13} />
                <span>
                  {it.keepTurns > 0 ? `此分支保留了${parent ? `「${parent}」` : '原对话'}的前 ${it.keepTurns} 轮` : `此分支从${parent ? `「${parent}」` : '原对话'}的开头创建`}
                  {it.filesRestored ? '，创建时已尝试恢复工作区文件' : '，创建时保留了工作区现有文件'}
                </span>
                {parent && props.onOpenRun && (
                  <Button variant="link" onClick={() => props.onOpenRun?.(it.parentRunId)}>
                    查看原对话
                  </Button>
                )}
              </div>
            );
          }
          return (
            <div key={i}>
              {showHeader && node && <AgentHeader node={node} isLead={isChat && it.nodeId === 'lead'} lead={derived.lead} />}
              <ChatItem
                item={it}
                node={node}
                isChat={isChat}
                state={'nodeId' in it ? nodeStates[it.nodeId] : undefined}
                canApprove={props.canApprove}
                busy={busy}
                workspace={runWorkspace}
                availability={availability}
                onApprove={props.onApprove}
                onPermission={props.onPermission}
                onReassign={reassign}
              />
            </div>
          );
        })}
        {running.map((id) => {
          const agent = nodes[id]?.agent ?? 'claude';
          const canCancel = isChat && !!runId && isMemberTask(id);
          return (
            <div key={id} className="typing">
              <AgentAvatar agent={agent} />
              <span>
                {AGENT_LABELS[agent]} · {nodes[id]?.title} {id === 'lead' ? '正在思考' : '正在处理'}
              </span>
              <span className="dots">
                <i />
                <i />
                <i />
              </span>
              {canCancel && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="stop"
                  className="typing-stop"
                  disabled={cancelling.has(id)}
                  title="停止此任务并通知统筹"
                  onClick={() => cancelTask(id)}
                >
                  {cancelling.has(id) ? '正在停止…' : '停止此任务'}
                </Button>
              )}
            </div>
          );
        })}
        {isChat &&
          queue.map((q) => (
            <QueuedBubble key={q.id} item={q} workspace={runWorkspace} onEdit={props.onQueueEdit} onWithdraw={props.onQueueWithdraw} />
          ))}
        <div ref={end} />
      </div>
      <div className="chat-composer-wrap">
        <Composer
          handleRef={composer}
          workspace={props.workspace}
          workspaceLocked={!!runId}
          recentWorkspaces={props.recentWorkspaces}
          onWorkspaceChange={props.onWorkspaceChange}
          onPickWorkspace={props.onPickWorkspace}
          device={props.device}
          remoteLabel={props.remoteLabel}
          busy={busy}
          autoFocus={!runId}
          onStop={props.onStop}
          allowQueue={isChat}
          allowAttachments={isChat}
          disabled={readOnly}
          notice={readOnly ? lifecycleNotice : props.locationBlocked ? null : isChat ? notice : null}
          sendBlockedReason={
            readOnly ? (archived ? '对话已归档，请先恢复' : '项目文件夹不存在，请先重新定位') : (props.locationBlocked ?? (isChat ? gate.blocked : null))
          }
          holdSend={isChat && showIssues && !readOnly}
          restore={restore}
          placeholder={
            isChat
              ? readOnly
                ? archived
                  ? '恢复对话后即可发送消息'
                  : '项目文件夹不存在'
                : runId
                ? `回复 ${AGENT_LABELS[derived.lead]}…`
                : '描述你的需求，例如做一个待办事项应用'
              : followTargets.length
                ? '继续追问某个节点…'
                : '工作流运行后，可以继续追问节点'
          }
          footer={<ModelPicker />}
          targets={isChat ? undefined : followTargets}
          onSend={send}
        />
      </div>
    </div>
  );
}

const ROLE_ORDER: Role[] = ['frontend', 'backend', 'review'];

function EmptyHint({ projectRoles }: { projectRoles?: { roles: RoleAssignment; scores?: RoleScores } | null }): React.JSX.Element {
  const { roles } = useAgentStore();
  const { map } = useAvailability();
  // 按可用性重映射后的分工（与主进程 remapRoles 规则一致）；手动分工不替换，由发送前提示处理
  const base = roles.mode === 'manual' ? roles.manual : (projectRoles?.roles ?? DEFAULT_ROLES);
  const source = roles.mode === 'manual' ? 'manual' : projectRoles ? 'project' : 'default';
  const preview = previewRoles(base, source, map, projectRoles?.scores);
  const r = preview.ok ? preview.roles : base;
  const name = (a: AgentId): React.ReactNode => {
    const why = availabilityShort(map?.[a]);
    return why ? (
      <span className="is-unavailable" title={map?.[a]?.detail}>
        {AGENT_LABELS[a]}（{why}）
      </span>
    ) : (
      AGENT_LABELS[a]
    );
  };
  const down = AGENTS.filter((a) => map && !isReady(map[a]));
  const lead = expectedLead(map);
  if (!lead && map) {
    return (
      <div className="muted chat-empty-sub">
        Claude 和 Codex 都不可用，没有成员能担任统筹，暂时无法开始对话（{availabilityReason(map.claude)}；
        {availabilityReason(map.codex)}）。
      </div>
    );
  }
  return (
    <div className="muted chat-empty-sub">
      {lead === 'codex' ? `${availabilityReason(map!.claude)}，将由 Codex 担任统筹。` : ''}
      你提出需求并做决定。{AGENT_LABELS[lead ?? 'claude']} 负责统筹沟通、分派任务和审核结果。
      {ROLE_ORDER.map((x, i) => (
        <span key={x}>
          {i > 0 && '，'}
          {name(r[x])} 负责{ROLE_LABELS[x]}
        </span>
      ))}
      {roles.mode === 'auto' && !(preview.ok && preview.adjusted) ? '（较大的需求可能先进行方案评审）' : ''}
      {roles.mode === 'auto' && down.length > 0 && (
        <div className="small">
          {down.map((a) => `${AGENT_LABELS[a]}${AVAILABILITY_LABELS[map![a].state]}`).join('、')}，已按可用成员临时调整分工。
        </div>
      )}
    </div>
  );
}

const SOURCE_LABEL = {
  default: '默认分工',
  manual: '手动指定',
  review: '方案评审',
  project: '沿用项目评审',
  fallback: '临时分工',
} as const;

function RolesCard({ item }: { item: Extract<Item, { kind: 'roles' }> }): React.JSX.Element {
  const scores = item.scores;
  const unavailable = item.unavailable ? (Object.keys(item.unavailable) as AgentId[]) : [];
  return (
    <div className={`roles-card ${item.source === 'fallback' ? 'is-fallback' : ''}`}>
      <div className="roles-card-head">
        <Icon name="users" size={14} />
        <span>分工</span>
        {item.source === 'fallback' ? <Pill tone="warn">临时</Pill> : <span className="muted small">· {SOURCE_LABEL[item.source]}</span>}
        {item.source !== 'fallback' && item.note && <span className="muted small">· {item.note}</span>}
      </div>
      {item.source === 'fallback' && (
        <div className="roles-card-note small">
          {item.note ?? '有成员不可用，本轮按可用成员临时调整分工。'}
          {unavailable.length > 0 && (
            <span className="muted">
              {' '}
              （{unavailable.map((a) => `${AGENT_LABELS[a]}${AVAILABILITY_LABELS[item.unavailable![a]!]}`).join('、')}；成员恢复后将重新检查分工）
            </span>
          )}
        </div>
      )}
      <div className="roles-card-body">
        {item.lead && item.lead !== 'claude' && (
          <span className="roles-chip">
            <span className="muted">统筹</span>
            <AgentAvatar agent={item.lead} size="sm" />
            {AGENT_LABELS[item.lead]}
          </span>
        )}
        {ROLE_ORDER.map((r) => {
          const a = item.roles[r];
          const sc = scores?.[a];
          const score = sc && r !== 'review' ? sc[r] : undefined;
          return (
            <span key={r} className="roles-chip">
              <span className="muted">{ROLE_LABELS[r]}</span>
              <AgentAvatar agent={a} size="sm" />
              {AGENT_LABELS[a]}
              {score !== undefined && <span className="roles-score">{score}</span>}
            </span>
          );
        })}
      </div>
      {scores && item.source === 'review' && (
        <div className="roles-card-scores muted small">
          同行盲评平均分（前端 / 后端）：
          {(Object.keys(scores) as AgentId[]).map((a) => `${AGENT_LABELS[a]} ${scores[a]!.frontend} / ${scores[a]!.backend}`).join('，')}
        </div>
      )}
    </div>
  );
}

/** 成员任务结束标记；失败时说明原因，成员不可用或额度用完时提供改派 */
export function TaskEnd({
  state,
  agent,
  title,
  result,
  candidates,
  onReassign,
}: {
  state: 'done' | 'failed' | 'skipped';
  agent?: AgentId;
  title?: string;
  result?: TaskResultInfo;
  /** 可改派的成员 */
  candidates: AgentId[];
  onReassign?(to: AgentId): void;
}): React.JSX.Element {
  const agentName = agent ? AGENT_LABELS[agent] : '';
  const why = state === 'failed' && result && !result.ok ? failReasonText(result) : '';
  const canReassign = state === 'failed' && (result?.reason === 'unavailable' || result?.reason === 'quota') && !!onReassign;
  return (
    <div className={`node-end node-end-${state} ${why ? 'has-reason' : ''}`}>
      <span>
        {state === 'done' ? '✔' : state === 'failed' ? (result?.reason === 'cancelled' ? '■' : '✖') : '⤼'}{' '}
        {agentName ? `${agentName} · ` : ''}
        {title} {state === 'done' ? '完成' : state === 'failed' ? (result?.reason === 'cancelled' ? '已停止' : '失败') : '已跳过'}
        {why && result?.reason !== 'cancelled' && <span className="node-end-reason">：{why}</span>}
      </span>
      {canReassign && candidates.length > 0 && (
        <span className="node-end-actions">
          {candidates.map((a) => (
            <Button key={a} size="sm" variant="soft" icon="arrowRight" title={`向统筹申请改派给 ${AGENT_LABELS[a]}`} onClick={() => onReassign?.(a)}>
              改派给 {AGENT_LABELS[a]}
            </Button>
          ))}
        </span>
      )}
    </div>
  );
}

/**
 * 用户发给统筹的消息：悬停显示「从这里分支 / 编辑并重新开始 / 重试」；
 * 编辑时气泡就地变成文本框，提交后进入回滚确认。
 */
export function UserMessage({
  item,
  workspace,
  editing,
  menu,
  blocked,
  onEditStart,
  onEditChange,
  onEditCancel,
  onEditSubmit,
  onBranch,
  onRetry,
}: {
  item: Extract<Item, { kind: 'user' }>;
  workspace?: string;
  /** 正在编辑时为草稿文本 */
  editing: string | null;
  menu: boolean;
  /** 菜单不可用的原因 */
  blocked: string | null;
  onEditStart(): void;
  onEditChange(text: string): void;
  onEditCancel(): void;
  onEditSubmit(text: string): void;
  onBranch(): void;
  onRetry(): void;
}): React.JSX.Element {
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [editing]);
  if (editing !== null) {
    const ok = !!editing.trim();
    return (
      <div className="msg-row right">
        <div className="bubble-edit">
          <textarea
            ref={ta}
            autoFocus
            aria-label="编辑消息"
            value={editing}
            onChange={(e) => onEditChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onEditCancel();
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ok) onEditSubmit(editing);
            }}
          />
          {item.attachments?.length ? <AttachmentList items={item.attachments} workspace={workspace} /> : null}
          <div className="bubble-edit-foot">
            <span className="muted small">将在第 {item.turn} 轮开始前创建分支</span>
            <Button size="sm" onClick={onEditCancel}>
              取消
            </Button>
            <Button size="sm" variant="primary" disabled={!ok || !!blocked} title={blocked ?? undefined} onClick={() => onEditSubmit(editing)}>
              重新开始
            </Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <>
    <div className="msg-you">你</div>
    <div className="msg-row right has-menu">
      {menu && (
        <div className={`msg-menu ${blocked ? 'is-blocked' : ''}`} title={blocked ?? undefined}>
          {blocked && <span className="msg-menu-why">{blocked}</span>}
          <IconButton size="sm" icon="branch" label="从这里分支" disabled={!!blocked} onClick={onBranch} />
          <IconButton size="sm" icon="pencil" label="编辑并重新开始" disabled={!!blocked} onClick={onEditStart} />
          <IconButton size="sm" icon="rotate" label="重试" disabled={!!blocked} onClick={onRetry} />
        </div>
      )}
      <div className="bubble outgoing user">
        <div className="md user-text">{item.text}</div>
        {item.attachments?.length ? <AttachmentList items={item.attachments} workspace={workspace} /> : null}
      </div>
    </div>
    </>
  );
}

export function AgentHeader({ node, isLead, lead }: { node: ChatNodeInfo; isLead: boolean; lead: AgentId }): React.JSX.Element {
  // 统筹节点缺少 agent（旧事件 / 分页片段）时按本轮统筹显示，不显示「人工」
  const agent = node.agent ?? (isLead ? lead : undefined);
  return (
    <div className="msg-header">
      <AgentAvatar agent={agent} />
      <span className="msg-agent">{agent ? AGENT_LABELS[agent] : '人工'}</span>
      <span className="muted small">{isLead ? LEAD_TITLE : node.title}</span>
    </div>
  );
}

function ChatItem({
  item,
  node,
  isChat,
  state,
  canApprove,
  busy,
  workspace,
  availability,
  onApprove,
  onPermission,
  onReassign,
}: {
  item: Item;
  node?: ChatNodeInfo;
  isChat: boolean;
  state?: NodeRunState;
  canApprove: boolean;
  busy: boolean;
  workspace?: string;
  availability: AvailabilityMap | null;
  onApprove(nodeId: string, ok: boolean): void;
  onPermission(requestId: string, allow: boolean): void;
  onReassign(nodeId: string, to: AgentId): void;
}): React.JSX.Element | null {
  const agentName = node?.agent ? AGENT_LABELS[node.agent] : '';
  switch (item.kind) {
    case 'divider':
      return <div className="chat-divider">{item.text}</div>;
    case 'roles':
      return <RolesCard item={item} />;
    case 'branch':
      // 由 ChatView 直接渲染（需要父对话标题）
      return null;
    case 'artifacts':
      return <ArtifactCard workspace={item.workspace} report={item.report} changes={item.changes} />;
    case 'dispatch':
      // 对话任务：统筹分派给成员；工作流：平台派发给节点
      return isChat ? (
        <div className="delegation">
          <div className="delegation-label">
            <AgentAvatar agent={item.by} size="sm" /> {AGENT_LABELS[item.by]} {item.again ? '要求返工' : '分派任务'} →{' '}
            <b>{agentName}</b> · {node?.title}
          </div>
          <Collapsible text={item.prompt} />
        </div>
      ) : (
        <div className="msg-row right">
          <div className="bubble outgoing">
            <div className="bubble-label">
              派发给 {agentName} · {node?.title}
            </div>
            <Collapsible text={item.prompt} />
          </div>
        </div>
      );
    case 'user':
      return (
        <>
        {isChat && item.nodeId === 'lead' && <div className="msg-you">你</div>}
        <div className="msg-row right">
          <div className="bubble outgoing user">
            {!(isChat && item.nodeId === 'lead') && (
              <div className="bubble-label">
                你 → {agentName} · {node?.title}
              </div>
            )}
            <div className="md user-text">{item.text}</div>
            {item.attachments?.length ? <AttachmentList items={item.attachments} workspace={workspace} /> : null}
          </div>
        </div>
        </>
      );
    case 'notice':
      return <div className={`chat-notice chat-notice-${item.tone}`}>{item.text}</div>;
    case 'human':
      return (
        <ActionCard icon="hand" title={<>等待你确认：{node?.title}</>}>
          {state === 'waiting' && canApprove ? (
            <>
              <Button size="sm" variant="primary" onClick={() => onApprove(item.nodeId, true)}>
                批准并继续
              </Button>
              <Button size="sm" variant="danger" onClick={() => onApprove(item.nodeId, false)}>
                拒绝
              </Button>
            </>
          ) : state === 'done' ? (
            '✓ 已批准'
          ) : state === 'failed' ? (
            '✕ 已拒绝'
          ) : state === 'waiting' ? (
            '未处理（运行已结束）'
          ) : null}
        </ActionCard>
      );
    case 'permission':
      return (
        <ActionCard
          tone="warn"
          icon="shield"
          title={
            <>
              {agentName} 请求执行 <code>{item.tool}</code>
            </>
          }
          detail={item.detail}
        >
          {item.outcome === undefined && busy ? (
            <>
              <Button size="sm" variant="primary" onClick={() => onPermission(item.requestId, true)}>
                允许
              </Button>
              <Button size="sm" variant="danger" onClick={() => onPermission(item.requestId, false)}>
                拒绝
              </Button>
            </>
          ) : item.outcome === 'allow' ? (
            '✓ 已允许'
          ) : item.outcome === 'deny' ? (
            '✕ 已拒绝'
          ) : item.outcome === 'expired' ? (
            <span className="muted" title="请求已过期，可重新发起任务">已失效</span>
          ) : (
            '未处理（运行已结束）'
          )}
        </ActionCard>
      );
    case 'text':
      return (
        <div className="msg-row">
          <div className={`bubble incoming kind-${node?.agent ?? 'claude'}`}>
            <div className="md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown>
            </div>
          </div>
        </div>
      );
    case 'tools':
      return (
        <details className="tools">
          <summary>
            <Icon name="wrench" size={12} /> 使用了 {item.tools.length} 个工具
            <span className="muted"> · {item.tools[item.tools.length - 1].name}</span>
          </summary>
          {item.tools.map((t, i) => (
            <div key={i} className="tool-line">
              <b>{t.name}</b> {t.detail}
            </div>
          ))}
        </details>
      );
    case 'status':
      return <div className="chat-status">{item.text}</div>;
    case 'error':
      return (
        <div className="msg-row">
          <div className="bubble error">
            <Icon name="alert" size={14} /> {item.text}
          </div>
        </div>
      );
    case 'node-end':
      // 对话任务中统筹每轮结束不额外提示
      if (isChat && item.nodeId === 'lead' && item.state === 'done') return null;
      return (
        <TaskEnd
          state={item.state}
          agent={node?.agent}
          title={node?.title}
          result={item.result}
          candidates={AGENTS.filter((a) => a !== node?.agent && isReady(availability?.[a]))}
          onReassign={isChat && isMemberTask(item.nodeId) ? (to) => onReassign(item.nodeId, to) : undefined}
        />
      );
  }
}

function Collapsible({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split('\n').length > 6;
  return (
    <div className={`collapsible ${open || !long ? 'open' : ''}`}>
      <div className="md">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
      </div>
      {long && (
        <Button variant="link" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开全部'}
        </Button>
      )}
    </div>
  );
}
