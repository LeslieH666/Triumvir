/**
 * 设计画布：复用 @xyflow/react（平移、缩放、拖动、连线、分组），与工作流画布完全隔离——
 * 独立的节点类型、独立的 ReactFlowProvider，不共享任何状态。
 *
 * 坐标约定：项目里卡片的 x / y 一律是画布绝对坐标；放进分组的卡片在 xyflow 里用 parentId，
 * 显示时换算为相对分组的坐标，拖动结束后再换回绝对坐标提交。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeTypes,
} from '@xyflow/react';
import type { DesignCard, DesignProject, Patch } from '@shared/design/types';
import { useDesignCtx } from './context';
import { commit, flush, knownAssets, loadLibrary, setDesignError } from './designStore';
import { hasAssetDrag, readAssetDrag } from './assetDrag';
import { ImageCardNode } from './cards/ImageCard';
import { VideoCardNode } from './cards/VideoCard';
import { designApi } from './api';
import { addReferencePatch, cardHeight, cardWidth, moveCardPatch } from './ops';
import { CandidateCardNode } from './cards/CandidateCard';
import { RefImageCardNode } from './cards/RefImageCard';
import { ComponentCardNode } from './cards/ComponentCard';
import { SlidesCardNode, BrandCardNode } from './cards/P4Cards';
import { GroupNode } from './cards/GroupNode';

const nodeTypes: NodeTypes = {
  candidate: CandidateCardNode,
  reference: RefImageCardNode,
  component: ComponentCardNode,
  group: GroupNode,
  image: ImageCardNode,
  video: VideoCardNode,
  slides: SlidesCardNode,
  brand: BrandCardNode,
} as NodeTypes;

type CardNode = Node<{ card: DesignCard }>;

/** 适应视图：单张卡片也不放大超过 100%，四周留出空间（底部有生成操作坞） */
export const FIT_VIEW = { padding: 0.18, maxZoom: 1 } as const;

const IMAGE = /^image\/(png|jpe?g|gif|webp)$/;

export function buildNodes(p: DesignProject, selectedId: string | null): CardNode[] {
  const groups = new Map(p.cards.filter((c) => c.kind === 'group').map((g) => [g.id, g]));
  // 分组必须排在成员之前
  const ordered = [...p.cards].sort((a, b) => Number(b.kind === 'group') - Number(a.kind === 'group'));
  return ordered.map((card) => {
    const parent = card.kind !== 'group' && card.groupId ? groups.get(card.groupId) : undefined;
    const node: CardNode = {
      id: card.id,
      type: card.kind,
      position: parent ? { x: card.x - parent.x, y: card.y - parent.y } : { x: card.x, y: card.y },
      data: { card },
      selected: card.id === selectedId,
      dragHandle: '.dz-card-head',
      ...(parent ? { parentId: parent.id } : {}),
    };
    if (card.kind === 'group') {
      node.style = { width: cardWidth(card), height: cardHeight(card) };
      node.zIndex = -1;
    }
    return node;
  });
}

export function buildEdges(p: DesignProject): Edge[] {
  return p.edges.map((e) => ({
    id: e.id,
    source: e.from,
    target: e.to,
    label: e.label,
    type: 'smoothstep',
    className: 'dz-edge',
    labelBgPadding: [6, 3] as [number, number],
    labelBgBorderRadius: 4,
  }));
}

/** 卡片中心落在哪个分组里（不含自己） */
function containingGroup(p: DesignProject, cardId: string, x: number, y: number, w: number, h: number): string | null {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const g = p.cards.find((c) => c.kind === 'group' && c.id !== cardId && cx >= c.x && cx <= c.x + cardWidth(c) && cy >= c.y && cy <= c.y + cardHeight(c));
  return g?.id ?? null;
}

function Inner(): React.JSX.Element {
  const { project, selectedId, select, setTarget } = useDesignCtx();
  const [nodes, setNodes, onNodesChange] = useNodesState<CardNode>([]);
  const edges = useMemo(() => buildEdges(project), [project]);
  const rf = useReactFlow();
  const projectRef = useRef(project);
  projectRef.current = project;

  // 项目变化（本地补丁、生成结果、撤销）后重建节点
  useEffect(() => setNodes(buildNodes(project, selectedId)), [project, selectedId, setNodes]);

  // 空画布出现第一批卡片（首次生成、拖入参考图）时自动适配视口；切换项目时重新计数
  const cardCount = project.cards.length;
  const prevCount = useRef<{ id: string; n: number }>({ id: project.id, n: cardCount });
  useEffect(() => {
    const prev = prevCount.current;
    prevCount.current = { id: project.id, n: cardCount };
    if (prev.id !== project.id || prev.n > 0 || cardCount === 0) return;
    // 等 xyflow 量出新节点尺寸后再适配
    const t = setTimeout(() => void rf.fitView({ ...FIT_VIEW, duration: 200 }), 60);
    return () => clearTimeout(t);
  }, [cardCount, project.id, rf]);

  const onDragStop = useCallback((_: unknown, _node: CardNode, dragged: CardNode[]) => {
    const p = projectRef.current;
    const patch: Patch = [];
    for (const n of dragged) {
      const card = p.cards.find((c) => c.id === n.id);
      if (!card) continue;
      const abs = rf.getInternalNode(n.id)?.internals.positionAbsolute ?? n.position;
      if (card.kind === 'group') {
        // 分组移动：成员一起平移（成员在项目里存的是绝对坐标）
        const dx = abs.x - card.x;
        const dy = abs.y - card.y;
        patch.push(...moveCardPatch(p, card.id, abs.x, abs.y));
        p.cards.forEach((c) => c.groupId === card.id && !dragged.some((d) => d.id === c.id) && patch.push(...moveCardPatch(p, c.id, c.x + dx, c.y + dy)));
      } else {
        const g = containingGroup(p, card.id, abs.x, abs.y, cardWidth(card), cardHeight(card));
        patch.push(...moveCardPatch(p, card.id, abs.x, abs.y, g));
      }
    }
    if (patch.length) commit(patch, '移动卡片');
  }, [rf]);

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      const at = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      // 资产库拖到空白处：复用资产生成参考图卡片（不重新导入）
      if (hasAssetDrag(e)) {
        e.preventDefault();
        const asset = readAssetDrag(e, knownAssets());
        if (!asset) return setDesignError('只能拖入本项目资产库里的图片');
        commit(addReferencePatch(projectRef.current, asset, at.x, at.y).patch, '添加参考图');
        return;
      }
      const files = [...e.dataTransfer.files].filter((f) => IMAGE.test(f.type));
      if (!files.length) return;
      e.preventDefault();
      for (const [i, f] of files.entries()) {
        const path = window.hub.pathForFile(f);
        if (!path) continue;
        const r = await designApi().importAsset(projectRef.current.id, path);
        if (!r.ok) {
          setDesignError(r.error.message);
          continue;
        }
        const { patch } = addReferencePatch(projectRef.current, r.value, at.x + i * 30, at.y + i * 30);
        commit(patch, '添加参考图');
      }
      // 资产要先写进项目，assetUrl 才能读到
      await flush();
      void loadLibrary();
    },
    [rf],
  );

  return (
    <div
      className="dz-flow"
      onDragOver={(e) => {
        if (hasAssetDrag(e) || [...e.dataTransfer.items].some((i) => i.kind === 'file')) e.preventDefault();
      }}
      onDrop={(e) => void onDrop(e)}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={onDragStop}
        onNodeClick={(_, n) => select(n.id)}
        onPaneClick={() => {
          select(null);
          setTarget(null);
        }}
        nodesConnectable={false}
        deleteKeyCode={null}
        onlyRenderVisibleElements
        minZoom={0.1}
        maxZoom={2}
        fitView
        fitViewOptions={FIT_VIEW}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={24} size={1.2} />
        <Controls position="bottom-left" showInteractive={false} fitViewOptions={FIT_VIEW} />
        {project.cards.length > 0 && (
          <MiniMap position="top-right" pannable zoomable style={{ width: 160, height: 100 }} nodeBorderRadius={6} />
        )}
      </ReactFlow>
      {project.cards.length === 0 && (
        <div className="dz-empty">
          <div className="dz-empty-title">画布还是空的</div>
          <div className="muted small">界面设计请先在左侧整理简报再「发散」；图片、视频、幻灯片和品牌可在底部选择媒介并输入需求，也可拖入参考图。</div>
        </div>
      )}
    </div>
  );
}

/** 独立的 Provider：与工作流画布互不影响 */
export function DesignCanvas(): React.JSX.Element {
  return (
    <ReactFlowProvider>
      <Inner />
    </ReactFlowProvider>
  );
}
