import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  AGENT_LABELS,
  DEFAULT_ROLES,
  type AgentId,
  type ArtifactReport,
  type ModelChoice,
  type NodeRunState,
  type PermissionMode,
  type Role,
  type RoleAssignment,
  type RoleSettings,
  type RunEvent,
  type RunEventBody,
  type TaskSpec,
  type Workflow,
  type WorkflowNode,
} from '@shared/types';
import { adapters } from '../agents/registry';
import type { RunContext } from '../agents/types';
import type { ContextStore } from '../context/store';
import type { ChatInfo } from '../runs/store';
import type { ProjectRoles } from '../settings';
import { diffSnapshots, snapshot } from './artifacts';
import { createTeamServer, leadSystemPrompt, subtaskPrompt, type RoleSource, type SubtaskResult, type SubtaskSpec } from './lead';
import {
  AGENTS,
  averageScores,
  bestAssignment,
  describeRoles,
  parseScores,
  planPrompt,
  planSection,
  reviewPrompt,
} from './roles';

/** 引擎需要的平台设置（由 SettingsStore 提供） */
export interface EnginePolicy {
  /** 用户为各 Agent 选择的模型 */
  model(agent: AgentId): Promise<ModelChoice>;
  permissionMode(): PermissionMode;
  roles(): RoleSettings;
  projectRoles(workspace: string): ProjectRoles | undefined;
  setProjectRoles(workspace: string, value: ProjectRoles): void;
  /** 对话任务自己的共享上下文 */
  contextFor(runId: string): ContextStore;
  /** 删除临时作用域（只读任务用完即删） */
  dropContext(scope: string): void;
}

interface ActiveRun {
  id: string;
  abort: AbortController;
  approvals: Map<string, (approved: boolean) => void>;
}

/**
 * 工作流执行器：按 DAG 依赖调度节点。
 * - 所有上游完成后节点才会启动；互不依赖的节点并行执行
 * - agent 节点：调用对应适配器，产出写入共享上下文 node:<id>
 * - human 节点：暂停，等待用户在界面上批准/驳回
 * - 任一节点失败：其下游全部跳过，整个运行标记失败
 */
export class WorkflowEngine extends EventEmitter {
  private runs = new Map<string, ActiveRun>();
  /** 对话模式中的追问 / 对话任务的一轮：runId -> 中止控制器 */
  private followUps = new Map<string, AbortController>();
  /** 等待用户决定的权限请求：requestId -> 回调 */
  private permissions = new Map<string, (allow: boolean) => void>();

  constructor(
    private readonly store: ContextStore,
    private readonly getMcpUrl: () => string,
    /** 读取对话任务的最新状态（由运行记录提供，App 重启后仍可续接） */
    private readonly chatLookup: (runId: string) => ChatInfo | null,
    private readonly policy: EnginePolicy,
  ) {
    super();
  }

  // ---------- 对话任务：Claude 总负责人 ----------

  /** 新建对话任务：用户的第一条消息发给总负责人 Claude */
  startChat(workspace: string, text: string): string {
    const runId = randomUUID();
    const oneLine = text.trim().replace(/\s+/g, ' ');
    const title = oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine;
    const workflow: Workflow = {
      id: 'chat',
      name: '对话任务',
      workspace,
      nodes: [{ id: 'lead', type: 'agent', position: { x: 0, y: 0 }, data: { title: '总负责人', agent: 'claude' } }],
      edges: [],
    };
    this.emitEvent(runId, { type: 'run-started', title, workflow, kind: 'chat' });
    this.emitEvent(runId, { type: 'node-started', nodeId: 'lead', title: '总负责人', nodeType: 'agent', agent: 'claude' });
    void this.chatTurn(runId, text);
    return runId;
  }

  /** 在对话任务中继续发消息（续接总负责人的会话） */
  chatSend(runId: string, text: string): void {
    if (this.isBusy(runId)) throw new Error('Claude 还在处理上一条消息，请稍候');
    if (!this.chatLookup(runId)) throw new Error('找不到该对话任务');
    void this.chatTurn(runId, text);
  }

  /** 本轮使用的分工：手动 → 用户指定；自动 → 本对话已定的分工 / 项目之前的评审结果 / 默认分工 */
  private resolveRoles(runId: string, info: ChatInfo): { roles: RoleAssignment; source: RoleSource } {
    const settings = this.policy.roles();
    if (settings.mode === 'manual') {
      const roles = settings.manual;
      if (!info.roles || ROLES.some((r) => info.roles![r] !== roles[r])) {
        this.emitEvent(runId, { type: 'roles-assigned', roles, source: 'manual' });
      }
      return { roles, source: 'manual' };
    }
    if (info.roles) return { roles: info.roles, source: 'default' };
    const project = this.policy.projectRoles(info.workspace);
    if (project) {
      this.emitEvent(runId, {
        type: 'roles-assigned',
        roles: project.roles,
        source: 'project',
        scores: project.scores,
        note: `沿用本项目 ${new Date(project.at).toLocaleDateString('zh-CN')} 的方案评审结果`,
      });
      return { roles: project.roles, source: 'project' };
    }
    this.emitEvent(runId, { type: 'roles-assigned', roles: DEFAULT_ROLES, source: 'default' });
    return { roles: { ...DEFAULT_ROLES }, source: 'default' };
  }

  private async chatTurn(runId: string, text: string): Promise<void> {
    const info = this.chatLookup(runId);
    if (!info) return;
    const abort = new AbortController();
    this.followUps.set(runId, abort);
    this.emitEvent(runId, { type: 'user-message', nodeId: 'lead', text });
    const assigned = this.resolveRoles(runId, info);
    let roles = assigned.roles;
    this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'running' });

    const before = snapshot(info.workspace);
    let report: ArtifactReport | undefined;
    let seq = Object.keys(info.tasks).length;
    const nextId = (): string => `task-${++seq}`;
    const team = createTeamServer({
      delegate: (tasks) =>
        Promise.all(tasks.map((t) => this.runSubtask(runId, nextId(), t, info.workspace, roles, abort.signal))),
      continueTask: async (taskId, message) => {
        const task = this.chatLookup(runId)?.tasks[taskId];
        if (!task?.agent) {
          return { taskId, agent: 'claude', title: taskId, ok: false, output: `找不到任务 ${taskId}` } as SubtaskResult;
        }
        return this.runSubtask(
          runId,
          taskId,
          { agent: task.agent, title: task.title, instructions: message },
          info.workspace,
          roles,
          abort.signal,
          task.sessionId,
        );
      },
      selectRoles:
        assigned.source === 'manual'
          ? undefined
          : async (requirement) => {
              const r = await this.reviewPlans(runId, requirement, info.workspace, nextId, abort.signal);
              if (r.roles) roles = r.roles;
              return r.text;
            },
      reportArtifacts: (r) => (report = r),
    });

    const finishArtifacts = (): void => {
      try {
        const changes = diffSnapshots(info.workspace, before, snapshot(info.workspace));
        if (report || changes.length) this.emitEvent(runId, { type: 'artifacts', workspace: info.workspace, report, changes });
      } catch {
        // 统计变更失败不影响对话
      }
    };

    try {
      await this.streamAgent(
        runId,
        'lead',
        'claude',
        { prompt: text, cwd: info.workspace, resumeSessionId: info.leadSessionId },
        abort.signal,
        {
          claude: {
            systemPromptAppend: leadSystemPrompt(info.workspace, roles, assigned.source, assigned.source !== 'manual'),
            mcpServers: { team },
            skipPreamble: true,
          },
        },
      );
      finishArtifacts();
      this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'done' });
      this.emitEvent(runId, { type: 'run-finished', ok: true });
    } catch (err) {
      const msg = abort.signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err);
      finishArtifacts();
      this.emitEvent(runId, { type: 'node-event', nodeId: 'lead', event: { kind: 'error', text: msg } });
      this.emitEvent(runId, { type: 'node-state', nodeId: 'lead', state: 'failed' });
      this.emitEvent(runId, { type: 'run-finished', ok: false, error: msg });
    } finally {
      this.followUps.delete(runId);
    }
  }

  /**
   * 方案评审：三位成员各写一份方案（只读、并行），再互相盲评（只读、并行），按得分分工。
   * 返回给总负责人的说明文字与新分工（失败时 roles 为空，保持原分工）。
   */
  private async reviewPlans(
    runId: string,
    requirement: string,
    workspace: string,
    nextId: () => string,
    signal: AbortSignal,
  ): Promise<{ text: string; roles?: RoleAssignment }> {
    const runReadOnly = async (agent: AgentId, title: string, prompt: string): Promise<string | null> => {
      const nodeId = nextId();
      this.emitEvent(runId, { type: 'node-started', nodeId, title, nodeType: 'agent', agent, prompt });
      this.emitEvent(runId, { type: 'node-state', nodeId, state: 'running' });
      try {
        const out = await this.streamAgent(runId, nodeId, agent, { prompt, cwd: workspace, readOnly: true }, signal);
        this.emitEvent(runId, { type: 'node-state', nodeId, state: 'done' });
        return out.trim() || null;
      } catch (err) {
        this.emitEvent(runId, {
          type: 'node-event',
          nodeId,
          event: { kind: 'error', text: err instanceof Error ? err.message : String(err) },
        });
        this.emitEvent(runId, { type: 'node-state', nodeId, state: 'failed' });
        return null;
      } finally {
        this.policy.dropContext(readOnlyScope(runId, nodeId));
      }
    };

    // 第一轮：出方案
    const plans = await Promise.all(AGENTS.map((a) => runReadOnly(a, '方案评审 · 出方案', planPrompt(requirement, workspace))));
    const authors = AGENTS.filter((_, i) => plans[i]);
    if (authors.length < 2) {
      return { text: '方案评审未能进行：成功提交方案的成员不足两位，保持当前分工。' };
    }
    // 匿名：随机分配字母，评审者看不出作者
    const letters = ['A', 'B', 'C'];
    const shuffled = [...authors].sort(() => Math.random() - 0.5);
    const labelOf = new Map(shuffled.map((a, i) => [a, letters[i]]));
    const planOf = new Map(authors.map((a) => [a, plans[AGENTS.indexOf(a)]!]));

    // 第二轮：互评（不评自己的方案）
    const received: Partial<Record<AgentId, { frontend: number; backend: number }[]>> = {};
    await Promise.all(
      AGENTS.map(async (reviewer) => {
        const others = shuffled.filter((a) => a !== reviewer);
        if (!others.length) return;
        const list = others.map((a) => ({ label: labelOf.get(a)!, text: planOf.get(a)! }));
        const out = await runReadOnly(reviewer, '方案评审 · 评审', reviewPrompt(requirement, list));
        if (!out) return;
        const scores = parseScores(out, list.map((l) => l.label));
        for (const a of others) {
          const sc = scores[labelOf.get(a)!];
          if (sc) (received[a] ??= []).push(sc);
        }
      }),
    );
    const scores = averageScores(received);
    if (Object.keys(scores).length < 2) {
      return { text: '方案评审未能得出有效评分，保持当前分工。' };
    }
    const roles = bestAssignment(scores);

    // 胜出方案写入共享上下文，由作者按自己的方案实现
    const ctx = this.policy.contextFor(runId);
    for (const role of ['frontend', 'backend'] as const) {
      const plan = planOf.get(roles[role]);
      if (plan) ctx.set(`plan-${role}`, planSection(plan, role), roles[role]);
    }
    this.policy.setProjectRoles(workspace, { roles, scores, at: Date.now() });
    this.emitEvent(runId, { type: 'roles-assigned', roles, source: 'review', scores });

    const table = AGENTS.filter((a) => scores[a])
      .map((a) => `- ${AGENT_LABELS[a]}：前端 ${scores[a]!.frontend} 分，后端 ${scores[a]!.backend} 分（${scores[a]!.reviews} 份评审）`)
      .join('\n');
    return {
      roles,
      text: `方案评审完成。\n\n## 各方案得分（同行盲评平均分）\n${table}\n\n## 新分工\n${describeRoles(roles)}\n\n胜出方案已写入共享上下文 plan-frontend / plan-backend。分派实现任务时请让负责人按对应方案实现，并在分派说明中注明要读取的 key。`,
    };
  }

  /** 执行一个由总负责人分派（或返工）的成员任务；失败不抛错，而是把原因交回给总负责人 */
  private async runSubtask(
    runId: string,
    taskId: string,
    spec: SubtaskSpec,
    workspace: string,
    roles: RoleAssignment,
    signal: AbortSignal,
    resumeSessionId?: string,
  ): Promise<SubtaskResult> {
    this.emitEvent(runId, {
      type: 'node-started',
      nodeId: taskId,
      title: spec.title,
      nodeType: 'agent',
      agent: spec.agent,
      prompt: spec.instructions,
    });
    this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'running' });
    try {
      // 各适配器会自行附加协作说明；返工时只发修改要求
      const prompt = resumeSessionId ? spec.instructions : subtaskPrompt(spec, workspace, roles);
      const output = await this.streamAgent(runId, taskId, spec.agent, { prompt, cwd: workspace, resumeSessionId }, signal);
      this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'done' });
      return { taskId, agent: spec.agent, title: spec.title, ok: true, output };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitEvent(runId, { type: 'node-event', nodeId: taskId, event: { kind: 'error', text: msg } });
      this.emitEvent(runId, { type: 'node-state', nodeId: taskId, state: 'failed' });
      return { taskId, agent: spec.agent, title: spec.title, ok: false, output: `失败：${msg}` };
    }
  }

  // ---------- 权限请求 ----------

  respondPermission(requestId: string, allow: boolean): void {
    this.permissions.get(requestId)?.(allow);
  }

  /**
   * 权限请求：按当前审批模式决定是否需要询问用户（每次请求时读取，中途切换立即生效）。
   * full 全部放行；auto 只询问高风险操作；ask 全部询问；只读任务一律拒绝。
   */
  private permissionHandler(
    runId: string,
    nodeId: string,
    signal: AbortSignal,
    workspace: string,
    readOnly?: boolean,
  ): RunContext['requestPermission'] {
    return (tool, input) => {
      if (readOnly) return Promise.resolve(false);
      const mode = this.policy.permissionMode();
      if (mode === 'full' || (mode === 'auto' && !isRisky(tool, input, workspace))) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const requestId = randomUUID();
        const settle = (allow: boolean): void => {
          if (!this.permissions.delete(requestId)) return;
          this.emitEvent(runId, { type: 'permission-result', requestId, allow });
          resolve(allow);
        };
        this.permissions.set(requestId, settle);
        signal.addEventListener('abort', () => settle(false), { once: true });
        this.emitEvent(runId, { type: 'permission-request', nodeId, requestId, tool, detail: describeTool(tool, input) });
      });
    };
  }

  /** 运行一个 Agent 并把事件推送到指定节点，返回最终产出 */
  private async streamAgent(
    runId: string,
    nodeId: string,
    agent: AgentId,
    task: TaskSpec,
    signal: AbortSignal,
    extra: Partial<RunContext> = {},
  ): Promise<string> {
    let output = '';
    const choice = await this.policy.model(agent);
    const withModel: TaskSpec = { ...task, model: task.model ?? choice.model, effort: task.effort ?? choice.effort };
    for await (const ev of adapters[agent].run(withModel, {
      // 对话任务使用自己的共享上下文（/mcp/<runId>），工作流使用全局的
      // 只读任务（方案评审）用独立的空作用域：看不到对话的共享上下文，也写不进去，保证盲评
      mcpUrl: task.readOnly
        ? `${this.getMcpUrl()}/${readOnlyScope(runId, nodeId)}`
        : this.chatLookup(runId)
          ? `${this.getMcpUrl()}/${runId}`
          : this.getMcpUrl(),
      signal,
      requestPermission: this.permissionHandler(runId, nodeId, signal, task.cwd, task.readOnly),
      permissionMode: this.policy.permissionMode(),
      ...extra,
    })) {
      this.emitEvent(runId, { type: 'node-event', nodeId, event: ev });
      if (ev.kind === 'done') output = ev.output;
    }
    return output;
  }

  start(wf: Workflow): string {
    assertAcyclic(wf);
    const run: ActiveRun = { id: randomUUID(), abort: new AbortController(), approvals: new Map() };
    this.runs.set(run.id, run);
    const req = this.store.get('requirement')?.value.trim().replace(/\s+/g, ' ');
    const title = req ? (req.length > 40 ? req.slice(0, 40) + '…' : req) : wf.name;
    this.emitEvent(run.id, { type: 'run-started', title, workflow: wf, kind: 'workflow' });
    void this.execute(wf, run).finally(() => this.runs.delete(run.id));
    return run.id;
  }

  cancel(runId: string): void {
    this.runs.get(runId)?.abort.abort();
    this.followUps.get(runId)?.abort();
  }

  isBusy(runId: string): boolean {
    return this.runs.has(runId) || this.followUps.has(runId);
  }

  /** 在已有节点会话上继续对话（Claude resume / Codex resumeThread / Antigravity send-message） */
  async followUp(
    runId: string,
    nodeId: string,
    info: { agent: AgentId; sessionId?: string; workspace: string },
    text: string,
  ): Promise<void> {
    if (this.isBusy(runId)) throw new Error('该运行仍在进行中，请等待完成后再追问');
    const abort = new AbortController();
    this.followUps.set(runId, abort);
    this.emitEvent(runId, { type: 'user-message', nodeId, text });
    this.emitEvent(runId, { type: 'node-state', nodeId, state: 'running' });
    try {
      await this.streamAgent(
        runId,
        nodeId,
        info.agent,
        { prompt: text, cwd: info.workspace, resumeSessionId: info.sessionId },
        abort.signal,
      );
      this.emitEvent(runId, { type: 'node-state', nodeId, state: 'done' });
    } catch (err) {
      this.emitEvent(runId, {
        type: 'node-event',
        nodeId,
        event: { kind: 'error', text: err instanceof Error ? err.message : String(err) },
      });
      this.emitEvent(runId, { type: 'node-state', nodeId, state: 'failed' });
    } finally {
      this.followUps.delete(runId);
    }
  }

  approve(runId: string, nodeId: string, approved: boolean): void {
    this.runs.get(runId)?.approvals.get(nodeId)?.(approved);
  }

  private async execute(wf: Workflow, run: ActiveRun): Promise<void> {
    const before = snapshot(wf.workspace);
    const state = new Map<string, NodeRunState>(wf.nodes.map((n) => [n.id, 'pending']));
    const outputs = new Map<string, string>();
    const preds = new Map<string, string[]>(wf.nodes.map((n) => [n.id, []]));
    for (const e of wf.edges) preds.get(e.target)?.push(e.source);

    const setState = (nodeId: string, s: NodeRunState): void => {
      state.set(nodeId, s);
      this.emitEvent(run.id, { type: 'node-state', nodeId, state: s });
    };

    const running = new Map<string, Promise<void>>();
    let failed = false;

    while (true) {
      if (run.abort.signal.aborted) break;
      // 上游失败/跳过 → 跳过
      for (const n of wf.nodes) {
        if (state.get(n.id) !== 'pending') continue;
        const ps = preds.get(n.id)!;
        if (ps.some((p) => state.get(p) === 'failed' || state.get(p) === 'skipped')) setState(n.id, 'skipped');
      }
      const ready = wf.nodes.filter(
        (n) => state.get(n.id) === 'pending' && preds.get(n.id)!.every((p) => state.get(p) === 'done'),
      );
      for (const node of ready) {
        const prompt =
          node.type === 'agent'
            ? this.renderPrompt(node.data.prompt ?? '', node, preds.get(node.id)!, outputs, wf)
            : undefined;
        this.emitEvent(run.id, {
          type: 'node-started',
          nodeId: node.id,
          title: node.data.title,
          nodeType: node.type,
          agent: node.data.agent,
          prompt,
        });
        setState(node.id, node.type === 'human' ? 'waiting' : 'running');
        const p = this.runNode(wf, node, preds.get(node.id)!, outputs, run, prompt ?? '')
          .then((out) => {
            outputs.set(node.id, out);
            setState(node.id, 'done');
          })
          .catch((err: unknown) => {
            failed = true;
            this.emitEvent(run.id, {
              type: 'node-event',
              nodeId: node.id,
              event: { kind: 'error', text: err instanceof Error ? err.message : String(err) },
            });
            setState(node.id, 'failed');
          })
          .finally(() => running.delete(node.id));
        running.set(node.id, p);
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }

    await Promise.allSettled(running.values());
    try {
      const changes = diffSnapshots(wf.workspace, before, snapshot(wf.workspace));
      if (changes.length) this.emitEvent(run.id, { type: 'artifacts', workspace: wf.workspace, changes });
    } catch {
      // 忽略
    }
    const aborted = run.abort.signal.aborted;
    this.emitEvent(run.id, {
      type: 'run-finished',
      ok: !failed && !aborted,
      error: aborted ? '已取消' : failed ? '有节点失败' : undefined,
    });
  }

  private async runNode(
    wf: Workflow,
    node: WorkflowNode,
    predIds: string[],
    outputs: Map<string, string>,
    run: ActiveRun,
    prompt: string,
  ): Promise<string> {
    if (node.type === 'human') {
      const approved = await new Promise<boolean>((resolve, reject) => {
        run.approvals.set(node.id, resolve);
        run.abort.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
      });
      run.approvals.delete(node.id);
      if (!approved) throw new Error('用户驳回');
      return predIds.map((p) => outputs.get(p) ?? '').join('\n\n');
    }

    const agentId = node.data.agent;
    if (!agentId) throw new Error(`节点 ${node.data.title} 未选择 Agent`);

    const output = await this.streamAgent(run.id, node.id, agentId, { prompt, cwd: wf.workspace }, run.abort.signal);
    this.store.set(`node:${node.data.title || node.id}`, output, agentId);
    return output;
  }

  /** 模板变量：{{context.<key>}}、{{nodes.<nodeId>}}；未显式引用的上游产出会自动附在末尾 */
  private renderPrompt(
    tpl: string,
    node: WorkflowNode,
    predIds: string[],
    outputs: Map<string, string>,
    wf: Workflow,
  ): string {
    const referenced = new Set<string>();
    let text = tpl
      .replace(/\{\{\s*context\.([\w:.-]+)\s*\}\}/g, (_, k: string) => this.store.get(k)?.value ?? '')
      .replace(/\{\{\s*nodes\.([\w-]+)\s*\}\}/g, (_, id: string) => {
        referenced.add(id);
        return outputs.get(id) ?? '';
      });
    const auto = predIds.filter((p) => !referenced.has(p) && outputs.get(p));
    if (auto.length) {
      text +=
        '\n\n## 上游节点产出\n' +
        auto
          .map((p) => `### ${wf.nodes.find((n) => n.id === p)?.data.title ?? p}\n${outputs.get(p)}`)
          .join('\n\n');
    }
    return `## 当前任务：${node.data.title}\n${text}`;
  }

  private emitEvent(runId: string, body: RunEventBody): void {
    const ev = { ...body, runId, ts: Date.now() } as RunEvent;
    this.emit('event', ev);
  }
}

const ROLES: Role[] = ['frontend', 'backend', 'review'];

const readOnlyScope = (runId: string, nodeId: string): string => `${runId}-ro-${nodeId}`;

/** 自动审批模式下仍需询问的高风险命令 */
const RISKY_COMMAND =
  /(\brm\s+-[a-z]*[rf]|\bsudo\b|\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)|\bchmod\s+-R|\bchown\b|\bmkfs|\bdd\s+if=|(curl|wget)[^|;&]*\|\s*(ba|z)?sh\b|\bnpm\s+publish|\bshutdown\b|\breboot\b|\bkillall\b|\blaunchctl\b|>\s*\/(etc|usr|bin|System)\/)/i;
const RISKY_WINDOWS_COMMAND =
  /\b(?:Remove-Item|Clear-Content|Format-Volume|Clear-Disk|Stop-Computer|Restart-Computer|taskkill|diskpart)(?:\.exe)?\b|(?:^|[\s;&|])(?:del|erase|rd|rmdir)\s/i;

/** 是否为高风险操作：危险命令，或写入工作区以外的路径 */
export function isRisky(tool: string, input: Record<string, unknown>, workspace: string): boolean {
  const command = typeof input.command === 'string' ? input.command : /command|terminal|shell|run/i.test(tool) ? String(input.file_path ?? '') : '';
  if (command && (RISKY_COMMAND.test(command) || (process.platform === 'win32' && RISKY_WINDOWS_COMMAND.test(command)))) return true;
  const path = typeof input.file_path === 'string' && !command ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : '';
  if (path && isAbsolute(path)) {
    const rel = relative(resolve(workspace), resolve(path));
    if (rel.startsWith('..') || isAbsolute(rel)) return true;
  }
  return false;
}

/** 权限请求在界面上的简短描述 */
function describeTool(tool: string, input: Record<string, unknown>): string {
  if (typeof input.command === 'string') return input.command;
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.url === 'string') return input.url;
  const s = JSON.stringify(input);
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

function assertAcyclic(wf: Workflow): void {
  const indeg = new Map(wf.nodes.map((n) => [n.id, 0]));
  for (const e of wf.edges) indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
  const queue = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift()!;
    seen++;
    for (const e of wf.edges.filter((x) => x.source === id)) {
      const d = indeg.get(e.target)! - 1;
      indeg.set(e.target, d);
      if (d === 0) queue.push(e.target);
    }
  }
  if (seen !== wf.nodes.length) throw new Error('工作流存在循环依赖');
}
