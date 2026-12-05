import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AgentId, NodeRunState, RunEvent, RunEventBody, Workflow, WorkflowNode } from '@shared/types';
import { adapters } from '../agents/registry';
import type { ContextStore } from '../context/store';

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
  /** 对话模式中的追问：runId -> 中止控制器 */
  private followUps = new Map<string, AbortController>();

  constructor(
    private readonly store: ContextStore,
    private readonly getMcpUrl: () => string,
  ) {
    super();
  }

  start(wf: Workflow): string {
    assertAcyclic(wf);
    const run: ActiveRun = { id: randomUUID(), abort: new AbortController(), approvals: new Map() };
    this.runs.set(run.id, run);
    const req = this.store.get('requirement')?.value.trim().replace(/\s+/g, ' ');
    const title = req ? (req.length > 40 ? req.slice(0, 40) + '…' : req) : wf.name;
    this.emitEvent(run.id, { type: 'run-started', title, workflow: wf });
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
      for await (const ev of adapters[info.agent].run(
        { prompt: text, cwd: info.workspace, resumeSessionId: info.sessionId },
        { mcpUrl: this.getMcpUrl(), signal: abort.signal },
      )) {
        this.emitEvent(runId, { type: 'node-event', nodeId, event: ev });
      }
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

    let output = '';
    for await (const ev of adapters[agentId].run(
      { prompt, cwd: wf.workspace },
      { mcpUrl: this.getMcpUrl(), signal: run.abort.signal },
    )) {
      this.emitEvent(run.id, { type: 'node-event', nodeId: node.id, event: ev });
      if (ev.kind === 'done') output = ev.output;
    }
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
