import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { AgentId, RoleAssignment, RunDetail, RunEvent, RunNodeRecord, RunSummary, Workflow } from '@shared/types';

export interface ChatInfo {
  workspace: string;
  leadSessionId?: string;
  /** 已分派的子任务：nodeId -> 记录（含原生会话 ID，用于 continue_task） */
  tasks: Record<string, RunNodeRecord>;
  /** 本对话已确定的分工 */
  roles?: RoleAssignment;
}

interface RunMeta {
  summary: RunSummary;
  workspace: string;
  workflow: Workflow;
  nodes: Record<string, RunNodeRecord>;
  roles?: RoleAssignment;
}

/**
 * 运行历史：平台自己的统一记录，不依赖三家原生记录的保留策略。
 *   runs/<runId>/run.json      摘要、工作流快照、节点 → 原生会话 ID 映射
 *   runs/<runId>/events.jsonl  完整事件流（对话模式与回放的数据源）
 */
export class RunStore extends EventEmitter {
  private metas = new Map<string, RunMeta>();

  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
    for (const id of readdirSync(dir)) {
      const file = join(dir, id, 'run.json');
      if (!existsSync(file)) continue;
      try {
        const meta = JSON.parse(readFileSync(file, 'utf8')) as RunMeta;
        meta.summary.kind ??= 'workflow'; // 兼容旧记录
        meta.summary.workspace ??= meta.workspace;
        // 上次 App 退出时仍在运行的任务
        if (meta.summary.status === 'running') {
          meta.summary.status = 'interrupted';
          this.writeMeta(meta);
        }
        // 中断时仍在运行/待确认的节点：补写“已中断”，避免之后追问时它们又显示为进行中
        this.closeDanglingNodes(id);
        this.metas.set(id, meta);
      } catch {
        // 损坏的记录直接忽略
      }
    }
  }

  private closeDanglingNodes(id: string): void {
    const file = join(this.dir, id, 'events.jsonl');
    if (!existsSync(file)) return;
    const last = new Map<string, string>();
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as RunEvent;
        if (ev.type === 'node-state') last.set(ev.nodeId, ev.state);
      } catch {
        // 跳过损坏的行
      }
    }
    const ts = Date.now();
    const fix = [...last]
      .filter(([, st]) => st === 'running' || st === 'waiting')
      .map(([nodeId]) => JSON.stringify({ type: 'node-state', nodeId, state: 'interrupted', runId: id, ts }) + '\n');
    if (fix.length) appendFileSync(file, fix.join(''));
  }

  list(): RunSummary[] {
    return [...this.metas.values()].map((m) => m.summary).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): RunDetail | null {
    const meta = this.metas.get(id);
    if (!meta) return null;
    const file = join(this.dir, id, 'events.jsonl');
    const events = existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as RunEvent)
      : [];
    return { summary: meta.summary, nodes: meta.nodes, events };
  }

  /** 追问时需要：节点用的是哪个 Agent、原生会话 ID、工作目录 */
  nodeSession(runId: string, nodeId: string): { agent: AgentId; sessionId?: string; workspace: string } | null {
    const meta = this.metas.get(runId);
    const node = meta?.nodes[nodeId];
    if (!meta || !node?.agent) return null;
    return { agent: node.agent, sessionId: node.sessionId, workspace: meta.workspace };
  }

  /** 对话任务的状态：工作区、总负责人会话、已分派子任务 */
  chatInfo(runId: string): ChatInfo | null {
    const meta = this.metas.get(runId);
    if (!meta || meta.summary.kind !== 'chat') return null;
    const tasks: Record<string, RunNodeRecord> = {};
    for (const [id, n] of Object.entries(meta.nodes)) if (id !== 'lead') tasks[id] = n;
    return { workspace: meta.workspace, leadSessionId: meta.nodes.lead?.sessionId, tasks, roles: meta.roles };
  }

  rename(id: string, title: string): void {
    const meta = this.metas.get(id);
    if (!meta) return;
    meta.summary.title = title.trim() || meta.summary.title;
    this.writeMeta(meta);
    this.changed();
  }

  delete(id: string): void {
    if (!this.metas.delete(id)) return;
    rmSync(join(this.dir, id), { recursive: true, force: true });
    this.changed();
  }

  record(ev: RunEvent): void {
    let meta = this.metas.get(ev.runId);
    if (ev.type === 'run-started') {
      meta = {
        summary: {
          id: ev.runId,
          kind: ev.kind,
          title: ev.title,
          workflowName: ev.workflow.name,
          status: 'running',
          startedAt: ev.ts,
          updatedAt: ev.ts,
          agents: [],
          workspace: ev.workflow.workspace,
        },
        workspace: ev.workflow.workspace,
        workflow: ev.workflow,
        nodes: {},
      };
      this.metas.set(ev.runId, meta);
      mkdirSync(join(this.dir, ev.runId), { recursive: true });
    }
    if (!meta) return;
    const m = meta;

    appendFileSync(join(this.dir, ev.runId, 'events.jsonl'), JSON.stringify(ev) + '\n');

    const s = meta.summary;
    s.updatedAt = ev.ts;
    let summaryChanged = ev.type === 'run-started';
    switch (ev.type) {
      case 'node-started':
        // 同一节点可能多次开始（追问 / continue_task），保留已有的会话 ID
        m.nodes[ev.nodeId] = { ...m.nodes[ev.nodeId], title: ev.title, nodeType: ev.nodeType, agent: ev.agent };
        if (ev.agent && !s.agents.includes(ev.agent)) {
          s.agents.push(ev.agent);
          summaryChanged = true;
        }
        break;
      case 'node-state':
        if (m.nodes[ev.nodeId]) m.nodes[ev.nodeId].state = ev.state;
        if (ev.state === 'running' && s.status !== 'running') {
          s.status = 'running';
          summaryChanged = true;
        }
        break;
      case 'node-event': {
        const sid = ev.event.kind === 'session' || ev.event.kind === 'done' ? ev.event.sessionId : undefined;
        if (sid && m.nodes[ev.nodeId]) m.nodes[ev.nodeId].sessionId = sid;
        break;
      }
      case 'roles-assigned':
        m.roles = ev.roles;
        break;
      case 'user-message':
        summaryChanged = true; // 追问会把这条记录顶到列表最前
        break;
      case 'run-finished':
        s.status = ev.ok ? 'done' : ev.error === '已取消' ? 'cancelled' : 'failed';
        summaryChanged = true;
        break;
    }
    this.writeMeta(m);
    if (summaryChanged) this.changed();
  }

  private writeMeta(meta: RunMeta): void {
    mkdirSync(join(this.dir, meta.summary.id), { recursive: true });
    writeFileSync(join(this.dir, meta.summary.id, 'run.json'), JSON.stringify(meta, null, 2));
  }

  private changed(): void {
    this.emit('change', this.list());
  }
}
