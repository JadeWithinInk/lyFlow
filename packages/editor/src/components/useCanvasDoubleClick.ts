import type { Edge, ReactFlowInstance } from '@lyflow/react-flow';
import { useCallback, type RefObject } from 'react';

import { levelView } from '../lib/canvasLevel';
import { viewportMs } from '../lib/motion';
import { peekSourceOf } from '../lib/peekSource';
import { defaultViewFor } from '../lib/viewRule';
import { FIT_VIEW_OPTIONS } from '../lib/viewportHandle';
import { useGraphStore } from '../store/graph';
import { clampPeekScreen, findWindowForEdge, usePeekStore, PEEK_DEFAULT_SIZE } from '../store/peek';
import { useUiStore } from '../store/ui';
import { subgraphIdOf } from '../types/graph';

/** 插入用的透传算子。它是普通算子不是特殊节点类型（E5）。 */
const REROUTE_OP = 'util.reroute';

const PEEK_FLASH_MS = 200;

function flashPeek(root: HTMLElement | null, id: string): void {
  const el = root?.querySelector(`[data-peek-id="${id}"]`);
  if (!el) return;
  el.classList.add('lyflow-is-flash');
  setTimeout(() => el.classList.remove('lyflow-is-flash'), PEEK_FLASH_MS);
}

export function useCanvasDoubleClick({
  wrapper,
  screenToFlowPosition,
  fitView,
  motionOn,
}: {
  wrapper: RefObject<HTMLDivElement | null>;
  screenToFlowPosition: ReactFlowInstance['screenToFlowPosition'];
  fitView: ReactFlowInstance['fitView'];
  motionOn: boolean;
}) {
  // -- 双击：空白处开搜索面板，连线中点插一个 reroute，子图节点进去 ----------
  const onDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.classList.contains('react-flow__pane')) return;
      if (useGraphStore.getState().topologyLocked) return;
      useUiStore.getState().openSearch({
        screen: { x: e.clientX, y: e.clientY },
        flow: screenToFlowPosition({ x: e.clientX, y: e.clientY }),
      });
    },
    [screenToFlowPosition],
  );

  const enterSubgraph = useCallback(
    (nodeId: string) => {
      const current = levelView();
      const node = current.nodes.find((n) => n.id === nodeId);
      const subgraphId = node ? subgraphIdOf(node.op) : null;
      if (!subgraphId) return false;
      useUiStore.getState().enterSubgraph({ nodeId, subgraphId });
      setTimeout(() => void fitView({ ...FIT_VIEW_OPTIONS, duration: viewportMs(motionOn) }), 60);
      return true;
      // fitView 的引用是稳定的（useReactFlow 返回的都是），列进依赖只是为了 lint
    },
    [fitView, motionOn],
  );

  const onNodeDoubleClick = useCallback(
    (e: React.MouseEvent, node: { id: string }) => {
      // 双击标题改名的事件先冒泡到这里，标题那一片已经 stopPropagation 过了
      if (enterSubgraph(node.id)) e.stopPropagation();
    },
    [enterSubgraph],
  );

  const insertReroute = useCallback(
    (edgeId: string, screen: { x: number; y: number }) => {
      const graph = useGraphStore.getState();
      const at = screenToFlowPosition(screen);
      // 加节点与插进连线一条撤销（以前两条：Ctrl+Z 一次，连线回来了、reroute 还孤零零地留着）
      const id = graph.batch('插入 Reroute', (cancel) => {
        const added = graph.addNode(REROUTE_OP, { x: at.x - 40, y: at.y - 20 });
        if (added && !graph.insertOnEdge(edgeId, added, 'in', 'out')) {
          cancel();
          return null;
        }
        return added;
      });
      if (id) useUiStore.getState().setSelection([id], []);
    },
    [screenToFlowPosition],
  );

  const openPeek = useCallback(
    (edgeId: string, screen: { x: number; y: number }) => {
      const ui = useUiStore.getState();
      const edge = levelView().edges.find((e) => e.id === edgeId);
      if (!edge) return;
      const peek = usePeekStore.getState();
      const existing = findWindowForEdge(peek.windows, edgeId, ui.path);
      if (existing) {
        peek.focus(existing.id);
        flashPeek(wrapper.current, existing.id);
        return;
      }
      const rect = wrapper.current?.getBoundingClientRect();
      const at = { x: screen.x + 12, y: screen.y + 12 };
      const doc = useGraphStore.getState().doc;
      peek.open({
        edgeId,
        path: ui.path,
        from: edge.from,
        screen: rect ? clampPeekScreen(rect, at, PEEK_DEFAULT_SIZE) : at,
        view: defaultViewFor(peekSourceOf(doc, ui.path, edge.from).type),
      });
    },
    [wrapper],
  );

  const onEdgeDoubleClick = useCallback(
    (e: React.MouseEvent, edge: Edge) => {
      e.stopPropagation();
      openPeek(edge.id, { x: e.clientX, y: e.clientY });
    },
    [openPeek],
  );
  return {
    onDoubleClick,
    enterSubgraph,
    onNodeDoubleClick,
    insertReroute,
    openPeek,
    onEdgeDoubleClick,
  };
}
