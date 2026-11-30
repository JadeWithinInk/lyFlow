import type { Edge, EdgeChange, NodeChange } from '@xyflow/react';
import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';

import type { useAdditiveSelection } from '../hooks/useAdditiveSelection';
import type { MeasuredSizes } from '../lib/canvasLevel';
import { extractMoves, extractSizes, type LyNode } from '../lib/mapping';
import { useGraphStore } from '../store/graph';
import { useUiStore } from '../store/ui';

/** React Flow 的 select 变更（增量：只列状态变了的那些）合进 ui store 的选中。setSelection 自己先比对再写。
 *  keep 里的不取消选中：Ctrl+Shift 追加框选时原先选着的节点（useAdditiveSelection）。 */
function applySelectChanges(
  changes: readonly { type: string; id?: string; selected?: boolean }[],
  kind: 'nodes' | 'edges',
  keep?: ReadonlySet<string>,
) {
  let touched = false;
  const ui = useUiStore.getState();
  const next = new Set(kind === 'nodes' ? ui.selectedNodes : ui.selectedEdges);
  for (const c of changes) {
    if (c.type !== 'select' || c.id === undefined) continue;
    touched = true;
    if (c.selected) next.add(c.id);
    else if (!keep?.has(c.id)) next.delete(c.id);
  }
  if (!touched) return;
  if (kind === 'nodes') ui.setSelection([...next], [...ui.selectedEdges]);
  else ui.setSelection([...ui.selectedNodes], [...next]);
}

export function useCanvasChanges({
  measured,
  setMeasuredTick,
  keepSelected,
}: {
  measured: MeasuredSizes;
  setMeasuredTick: Dispatch<SetStateAction<number>>;
  keepSelected: ReturnType<typeof useAdditiveSelection>;
}) {
  // 同一次挂载/布局抖动里，允许连续触发重渲染的次数上限，见下面 onNodesChange 里的说明。
  const sizeBurst = useRef({ count: 0, resetHandle: null as number | null });

  // -- 节点变更 ------------------------------------------------------------
  const onNodesChange = useCallback(
    (changes: NodeChange<LyNode>[]) => {
      const graph = useGraphStore.getState();

      const moves = extractMoves(
        changes as { type: string; id: string; position?: { x: number; y: number } }[],
      );
      if (moves.length > 0) {
        // 拖动（拖节点、拖框选出来的那个选区）由 onNodeDragStart / onSelectionDragStart 的 begin 与 Stop 的
        // commit 包成一条撤销。不在事务里的挪动 —— React Flow 的键盘挪动（选中节点按方向键）—— 各自记一条：
        // 以前直接写进 doc、撤销栈里没有，Ctrl+Z 撤掉的是上一步
        const inTransaction = graph.pendingSnapshot !== null;
        if (!inTransaction) graph.begin();
        graph.moveNodes(moves);
        if (!inTransaction) graph.commit();
      }

      const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
      if (removed.length > 0) graph.deleteNodes(removed);

      // 量测尺寸：不进 GraphDoc，但要回流到节点对象上供 MiniMap 使用（见 GraphCanvas 里 measured 的注释）。
      // 只在尺寸真的变了时才 bump，否则会和 React Flow 的重新量测互相触发。
      // 严格 !== 曾经假设 ResizeObserver 两次量出的同一个稳定尺寸会是完全相等的浮点数，
      // 但 Windows 下的分数 DPI 缩放会让同一个节点连续两次量出例如 142.3999939 / 142.4000015
      // 这种差 0.001px 的"抖动"，永远不会严格相等 -> sizeChanged 永远是 true -> 计数器无限自增
      // -> 触发 React Flow 自己的 setNodes 重新量测 -> 再抖一次，构成"Maximum update depth
      // exceeded" 的死循环。改成容差比较：小于半个像素的差异视为同一个尺寸，不再触发。
      const SIZE_EPSILON_PX = 0.5;
      let sizeChanged = false;
      for (const s of extractSizes(
        changes as { type: string; id: string; dimensions?: { width: number; height: number } }[],
      )) {
        const prev = measured.current.get(s.id);
        if (
          !prev ||
          Math.abs(prev.width - s.width) > SIZE_EPSILON_PX ||
          Math.abs(prev.height - s.height) > SIZE_EPSILON_PX
        ) {
          measured.current.set(s.id, { width: s.width, height: s.height });
          sizeChanged = true;
        }
      }
      // 容差挡不住的情况依然存在（比如画布在挂载瞬间跟着 Splitter/Segmented 一起被重新
      // 布局，量出的宽高每次都真的差好几像素，不是浮点抖动）。这里再加一道熔断：同一阵
      // "还在变"的连续触发超过 MAX_SIZE_BUMPS_PER_BURST 次就不再 setState 了 —— 尺寸缓存
      // 仍然照量到的最新值更新（下次真正需要用到时不会是陈旧值），只是不再拿它去触发
      // React Flow 重新渲染，从而不管抖动多大都不可能撞上 React 的嵌套更新上限。等一帧
      // 没有新的尺寸变化，计数器复位，不影响之后用户手动拖拽调整节点大小之类的正常场景。
      if (sizeChanged) {
        const burst = sizeBurst.current;
        burst.count += 1;
        if (burst.resetHandle !== null) cancelAnimationFrame(burst.resetHandle);
        burst.resetHandle = requestAnimationFrame(() => {
          sizeBurst.current.count = 0;
          sizeBurst.current.resetHandle = null;
        });
        const MAX_SIZE_BUMPS_PER_BURST = 8;
        if (burst.count <= MAX_SIZE_BUMPS_PER_BURST) {
          setMeasuredTick((t) => t + 1);
        } else if (burst.count === MAX_SIZE_BUMPS_PER_BURST + 1) {
          console.warn(
            '[LyFlow] 节点尺寸连续多次变化未收敛，已停止跟随重渲染以避免死循环（Maximum update depth exceeded）。',
          );
        }
      }

      // select / dragging 是 UI 运行时状态，不进 GraphDoc。选中只认这里（与 onEdgesChange）的 select 变更：
      // 受控模式下点选、框选、点空白处取消，React Flow 都经它们发出来，ui store 是唯一的来源。
      // 以前还有一个 onSelectionChange「兜底」，它报的是 React Flow 自己那份、比 props 慢一拍的选中 ——
      // 框选时它与这里一来一回地改连线的选中（[] ↔ [e]），StoreUpdater 撞上「Maximum update depth exceeded」，
      // 框选只选上第一个碰到的节点、选区也不出现。
      applySelectChanges(changes, 'nodes', keepSelected.current?.nodes);
    },
    [keepSelected, measured, setMeasuredTick],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
      if (removed.length > 0) useGraphStore.getState().disconnect(removed);
      applySelectChanges(changes, 'edges', keepSelected.current?.edges);
    },
    [keepSelected],
  );
  return {
    onNodesChange,
    onEdgesChange,
  };
}
