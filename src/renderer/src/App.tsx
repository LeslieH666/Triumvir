import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addEdge,
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
} from '@xyflow/react';
import type { AgentEvent, AgentId, NodeRunState, RunEvent, Workflow, WorkflowNodeData } from '@shared/types';
import { AgentPanel } from './components/AgentPanel';
import { ContextPanel } from './components/ContextPanel';
import { FlowNode, type FlowNodeData } from './components/FlowNode';
import { Inspector } from './components/Inspector';
import { RunLog, type LogLine } from './components/RunLog';

type RFNode = Node<FlowNodeData>;
const nodeTypes = { agent: FlowNode, human: FlowNode };

export function App(): React.JSX.Element {
  const [wf, setWf] = useState<Workflow | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<RFNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [nodeStates, setNodeStates] = useState<Record<string, NodeRunState>>({});
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [saved, setSaved] = useState(true);

  // 载入工作流
  useEffect(() => {
    void window.hub.workflowList().then((list) => {
      const first = list[0];
      setWf(first);
      setNodes(first.nodes.map((n) => ({ id: n.id, type: n.type, position: n.position, data: n.data })));
      setEdges(first.edges.map((e) => ({ ...e })));
    });
  }, [setNodes, setEdges]);

  // 订阅运行事件
  useEffect(
    () =>
      window.hub.onRunEvent((ev: RunEvent) => {
        if (ev.type === 'node-state') setNodeStates((s) => ({ ...s, [ev.nodeId]: ev.state }));
        if (ev.type === 'node-event') setLogs((l) => [...l, { ts: Date.now(), nodeId: ev.nodeId, event: ev.event }]);
        if (ev.type === 'run-finished') {
          setRunId(null);
          setLogs((l) => [
            ...l,
            { ts: Date.now(), nodeId: '', event: statusEvent(ev.ok ? '✅ 运行完成' : `❌ 运行结束：${ev.error}`) },
          ]);
        }
      }),
    [],
  );

  // 把运行状态注入节点数据，供节点渲染
  const viewNodes = useMemo(
    () => nodes.map((n) => ({ ...n, data: { ...n.data, runState: nodeStates[n.id] } })),
    [nodes, nodeStates],
  );

  const currentWorkflow = useCallback(
    (): Workflow | null =>
      wf && {
        ...wf,
        nodes: nodes.map((n) => ({
          id: n.id,
          type: n.type as 'agent' | 'human',
          position: n.position,
          data: stripRunState(n.data),
        })),
        edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      },
    [wf, nodes, edges],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      setEdges((es) => addEdge({ ...c, id: `e-${c.source}-${c.target}` }, es));
      setSaved(false);
    },
    [setEdges],
  );

  const addNode = (type: 'agent' | 'human', agent?: AgentId): void => {
    const id = `${agent ?? type}-${Math.random().toString(36).slice(2, 7)}`;
    const data: WorkflowNodeData =
      type === 'human' ? { title: '人工确认' } : { title: `${agent} 任务`, agent, prompt: '' };
    setNodes((ns) => [...ns, { id, type, position: { x: 120 + ns.length * 30, y: 80 + ns.length * 30 }, data }]);
    setSelectedId(id);
    setSaved(false);
  };

  const updateNodeData = (id: string, patch: Partial<WorkflowNodeData>): void => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)));
    setSaved(false);
  };

  const deleteNode = (id: string): void => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
    setSelectedId(null);
    setSaved(false);
  };

  const save = async (): Promise<void> => {
    const w = currentWorkflow();
    if (w) await window.hub.workflowSave(w);
    setSaved(true);
  };

  const run = async (): Promise<void> => {
    const w = currentWorkflow();
    if (!w) return;
    setNodeStates({});
    setLogs([]);
    try {
      setRunId(await window.hub.workflowRun(w));
    } catch (err) {
      setLogs([{ ts: Date.now(), nodeId: '', event: { kind: 'error', text: String(err) } }]);
    }
  };

  const pickWorkspace = async (): Promise<void> => {
    const dir = await window.hub.pickDirectory();
    if (dir && wf) {
      setWf({ ...wf, workspace: dir });
      setSaved(false);
    }
  };

  const selected = nodes.find((n) => n.id === selectedId) ?? null;
  const waitingNodes = Object.entries(nodeStates)
    .filter(([, s]) => s === 'waiting')
    .map(([id]) => id);

  if (!wf) return <div className="loading">加载中…</div>;

  return (
    <div className="app">
      <header className="toolbar">
        <input
          className="wf-name"
          value={wf.name}
          onChange={(e) => (setWf({ ...wf, name: e.target.value }), setSaved(false))}
        />
        <button className="ghost" onClick={pickWorkspace} title="Agent 在此目录中工作">
          📁 {wf.workspace}
        </button>
        <div className="spacer" />
        <span className="palette-label">添加节点：</span>
        <button onClick={() => addNode('agent', 'claude')}>+ Claude</button>
        <button onClick={() => addNode('agent', 'codex')}>+ Codex</button>
        <button onClick={() => addNode('agent', 'antigravity')}>+ Antigravity</button>
        <button onClick={() => addNode('human')}>+ 人工确认</button>
        <div className="divider" />
        <button onClick={save} disabled={saved}>
          {saved ? '已保存' : '保存'}
        </button>
        {runId ? (
          <button className="danger" onClick={() => window.hub.workflowCancel(runId)}>
            ■ 停止
          </button>
        ) : (
          <button className="primary" onClick={run}>
            ▶ 运行
          </button>
        )}
      </header>

      <aside className="sidebar">
        <AgentPanel />
        <ContextPanel />
      </aside>

      <main className="canvas">
        <ReactFlow
          nodes={viewNodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={(c) => (onNodesChange(c), [...c].some((x) => x.type !== 'select' && x.type !== 'dimensions') && setSaved(false))}
          onEdgesChange={(c) => (onEdgesChange(c), setSaved(false))}
          onConnect={onConnect}
          onNodeClick={(_, n) => setSelectedId(n.id)}
          onPaneClick={() => setSelectedId(null)}
          fitView
        >
          <Background />
          <Controls />
          <MiniMap pannable zoomable />
        </ReactFlow>
      </main>

      <aside className="rightbar">
        {runId &&
          waitingNodes.map((id) => (
            <div key={id} className="approval">
              <div>等待确认：{nodes.find((n) => n.id === id)?.data.title}</div>
              <button className="primary" onClick={() => window.hub.workflowApprove(runId, id, true)}>
                批准
              </button>
              <button className="danger" onClick={() => window.hub.workflowApprove(runId, id, false)}>
                驳回
              </button>
            </div>
          ))}
        {selected ? (
          <Inspector
            node={selected}
            onChange={(p) => updateNodeData(selected.id, p)}
            onDelete={() => deleteNode(selected.id)}
          />
        ) : (
          <div className="hint">点击节点编辑；从节点右侧圆点拖到另一个节点左侧圆点来连线。</div>
        )}
        <RunLog logs={logs} titleOf={(id) => nodes.find((n) => n.id === id)?.data.title ?? id} />
      </aside>
    </div>
  );
}

function stripRunState(d: FlowNodeData): WorkflowNodeData {
  const { runState: _omit, ...rest } = d;
  return rest;
}

function statusEvent(text: string): AgentEvent {
  return { kind: 'status', text };
}
