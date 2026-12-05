import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { NodeRunState, RunEvent, Workflow, WorkflowNode } from '@shared/types';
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
    this.emitEvent({ type: 'run-started', runId: run.id, workflowId: wf.id });
    void this.execute(wf, run).finally(() => this.runs.delete(run.id));
    return run.id;
  }

  cancel(runId: string): void {
    this.runs.get(runId)?.abort.abort();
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
      this.emitEvent({ type: 'node-state', runId: run.id, nodeId, state: s });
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
        setState(node.id, node.type === 'human' ? 'waiting' : 'running');
        const p = this.runNode(wf, node, preds.get(node.id)!, outputs, run)
          .then((out) => {
            outputs.set(node.id, out);
            setState(node.id, 'done');
          })
          .catch((err: unknown) => {
            failed = true;
            this.emitEvent({
              type: 'node-event',
              runId: run.id,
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
    this.emitEvent({
      type: 'run-finished',
      runId: run.id,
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
    const prompt = this.renderPrompt(node.data.prompt ?? '', node, predIds, outputs, wf);

    let output = '';
    for await (const ev of adapters[agentId].run(
      { prompt, cwd: wf.workspace },
      { mcpUrl: this.getMcpUrl(), signal: run.abort.signal },
    )) {
      this.emitEvent({ type: 'node-event', runId: run.id, nodeId: node.id, event: ev });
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

  private emitEvent(ev: RunEvent): void {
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
