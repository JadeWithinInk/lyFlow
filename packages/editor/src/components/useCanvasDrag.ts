import type { OnNodeDrag } from '@lyflow/react-flow';
import { useCallback, useRef, useState } from 'react';

import { levelView, rectOf, type MeasuredSizes } from '../lib/canvasLevel';
import { distanceToSegment, segmentHitsRect, type LyNode } from '../lib/mapping';
import { insertPortsFor, type GraphContext } from '../lib/typecheck';
import { useGraphStore } from '../store/graph';
import { useUiStore } from '../store/ui';

/** 对齐参考线的容差，画布坐标。 */
const GUIDE_TOLERANCE = 4;
/** 拖节点到连线上的命中容差（P1 #21）。主判据是连线穿过节点矩形，
 *  这个半径只是给「擦着边过去」留一点余量。 */
const EDGE_HIT_RADIUS = 12;

interface Guide {
  axis: 'x' | 'y';
  at: number;
}

export function useCanvasDrag({
  measured,
  ctx,
  cancelLayout,
}: {
  measured: MeasuredSizes;
  ctx: GraphContext;
  cancelLayout: () => void;
}) {
  const [guides, setGuides] = useState<Guide[]>([]);
  const [snapping, setSnapping] = useState(true);
  const dragged = useRef<string | null>(null);

  // -- 拖动：整段拖动只记一条撤销 + 对齐参考线（交互清单 P1 #22）-------------
  const onNodeDragStart: OnNodeDrag<LyNode> = useCallback(
    (_e, node) => {
      dragged.current = node.id;
      // 拖动以 doc 的位置为准，布局过渡还没走完就直接落到终点
      cancelLayout();
      useUiStore.getState().setHoverPaused(true);
      useGraphStore.getState().begin();
    },
    [cancelLayout],
  );

  const onNodeDrag: OnNodeDrag<LyNode> = useCallback(
    (e, node) => {
      // Shift 临时关掉吸附与参考线：需要摆一个「差一点」的位置时总得有出路
      const shift = 'shiftKey' in e && e.shiftKey;
      setSnapping(!shift);
      if (shift) {
        setGuides([]);
        return;
      }
      const current = levelView();
      const me = rectOf(current, node.id, measured.current);
      const found: Guide[] = [];
      const pairs = (axis: 'x' | 'y', mine: number[], theirs: number[]) => {
        for (let i = 0; i < mine.length; i += 1) {
          const a = mine[i] as number;
          const b = theirs[i] as number;
          if (Math.abs(a - b) < GUIDE_TOLERANCE) found.push({ axis, at: b });
        }
      };
      for (const other of current.nodes) {
        if (other.id === node.id) continue;
        const r = rectOf(current, other.id, measured.current);
        pairs('x', [me.x, me.x + me.w / 2, me.x + me.w], [r.x, r.x + r.w / 2, r.x + r.w]);
        pairs('y', [me.y, me.y + me.h / 2, me.y + me.h], [r.y, r.y + r.h / 2, r.y + r.h]);
      }
      setGuides(found.slice(0, 4));
    },
    [measured],
  );

  // 拖 React Flow 的选区框（nodesselection）：同拖节点一样整段一条撤销，不做对齐参考线与边命中。这层框在
  // styles.editor.css 里不接指针（拖任一个选中的节点就整组走），宿主改了样式让它接时这里兜着 —— 不然每一帧各记一条
  const onSelectionDragStart = useCallback(() => {
    cancelLayout();
    useUiStore.getState().setHoverPaused(true);
    useGraphStore.getState().begin();
  }, [cancelLayout]);
  const onSelectionDragStop = useCallback(() => {
    useUiStore.getState().setHoverPaused(false);
    useGraphStore.getState().commit();
  }, []);

  /** 拖动结束时对**单个**选中节点做边命中：多选时插入谁到中间是没有答案的。 */
  const insertOnHoveredEdge = useCallback(
    (nodeId: string) => {
      const graph = useGraphStore.getState();
      if (graph.topologyLocked) return false;
      const current = levelView();
      const me = rectOf(current, nodeId, measured.current);
      const center = { x: me.x + me.w / 2, y: me.y + me.h / 2 };
      const op = ctx.operatorsById.get(current.nodes.find((n) => n.id === nodeId)?.op ?? '');
      if (!op) return false;
      // 已经有连线的节点不参与插入：它多半只是被挪到了别的连线附近
      if (current.edges.some((e) => e.from.node === nodeId || e.to.node === nodeId)) return false;

      for (const edge of current.edges) {
        const a = rectOf(current, edge.from.node, measured.current);
        const b = rectOf(current, edge.to.node, measured.current);
        const from = { x: a.x + a.w, y: a.y + a.h / 2 };
        const to = { x: b.x, y: b.y + b.h / 2 };
        const hit =
          segmentHitsRect(from, to, me) || distanceToSegment(center, from, to) <= EDGE_HIT_RADIUS;
        if (!hit) continue;

        // 有且仅有一对兼容端口时才插入。多于一对就没有唯一解，宁可不动。
        const ports = insertPortsFor(ctx, current, edge, nodeId);
        if (!ports) continue;
        graph.insertOnEdge(edge.id, nodeId, ports.inPort, ports.outPort);
        return true;
      }
      return false;
    },
    [ctx, measured],
  );

  const onNodeDragStop: OnNodeDrag<LyNode> = useCallback(
    (_e, node) => {
      setGuides([]);
      setSnapping(true);
      useUiStore.getState().setHoverPaused(false);
      const graph = useGraphStore.getState();
      // 插进连线并进这次拖动的那一条撤销：以前先记「移动节点」、再记一条插入，Ctrl+Z 一次节点还插在线上
      const selection = useUiStore.getState().selectedNodes;
      const inserted =
        selection.size <= 1 &&
        dragged.current === node.id &&
        graph.batch('插入到连线中间', () => insertOnHoveredEdge(node.id));
      graph.commit(inserted ? '插入到连线中间' : undefined);
      if (inserted) useUiStore.getState().showToast('已插入到连线中间');
      dragged.current = null;
    },
    [insertOnHoveredEdge],
  );
  return {
    guides,
    snapping,
    onNodeDragStart,
    onNodeDrag,
    onSelectionDragStart,
    onSelectionDragStop,
    onNodeDragStop,
  };
}
