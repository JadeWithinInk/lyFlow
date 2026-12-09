import type { Edge } from '@lyflow/react-flow';
import {
  useCallback,
  useEffect,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';

import type { useAdditiveSelection } from '../hooks/useAdditiveSelection';
import type { createMappingCache } from '../lib/mapping';
import { useUiStore } from '../store/ui';

export function useCanvasHover({
  wrapper,
  keepSelected,
  mapping,
  setResyncTick,
}: {
  wrapper: RefObject<HTMLDivElement | null>;
  keepSelected: ReturnType<typeof useAdditiveSelection>;
  mapping: { readonly current: ReturnType<typeof createMappingCache> };
  setResyncTick: Dispatch<SetStateAction<number>>;
}) {
  const [selecting, setSelecting] = useState(false);

  // -- hover（docs/motion-plan.md H2 / H3）。纯 UI 状态，进 ui store 不进 doc -------
  const onNodeMouseEnter = useCallback((_e: React.MouseEvent, node: { id: string }) => {
    useUiStore.getState().setHoverNode(node.id);
  }, []);
  const onNodeMouseLeave = useCallback(() => {
    useUiStore.getState().setHoverNode(null);
  }, []);
  const onEdgeMouseEnter = useCallback((_e: React.MouseEvent, edge: Edge) => {
    if (!edge.sourceHandle || !edge.targetHandle) return;
    useUiStore.getState().setHoverEdge({
      id: edge.id,
      from: { node: edge.source, port: edge.sourceHandle },
      to: { node: edge.target, port: edge.targetHandle },
    });
  }, []);
  const onEdgeMouseLeave = useCallback(() => {
    useUiStore.getState().setHoverEdge(null);
  }, []);
  // 节点 hover 时淡化不相关的边（H2）：画布上挂一个 data-node-hover，CSS 用 stroke-opacity 统一淡化，
  // 只有相关的那几条边自己重渲染（FlowEdge）。不经 React state：这只是一个视觉开关，
  // 开关一次 GraphCanvas 整个重渲染不值得；状态没变时也不碰 DOM（每次写属性都会让样式重算）
  useEffect(() => {
    let on = false;
    const apply = (s: {
      hoverNodeId: string | null;
      pendingFrom: unknown;
      hoverPaused: boolean;
    }) => {
      const next = s.hoverNodeId != null && !s.pendingFrom && !s.hoverPaused;
      if (next === on) return;
      on = next;
      const el = wrapper.current;
      if (!el) return;
      if (on) el.setAttribute('data-node-hover', '');
      else el.removeAttribute('data-node-hover');
    };
    apply(useUiStore.getState());
    return useUiStore.subscribe(apply);
  }, [wrapper]);

  // 框选期间不淡化（H2）：拖出来的框会扫过一大片节点
  const onSelectionStart = useCallback(() => {
    setSelecting(true);
    useUiStore.getState().setHoverPaused(true);
  }, []);
  const onSelectionEnd = useCallback(() => {
    setSelecting(false);
    useUiStore.getState().setHoverPaused(false);
    // 追加框选完：React Flow 框选时把框外节点的内部状态直接改成未选中（getSelectionChanges 带 mutate），
    // 留下来的那几个我们没取消选中、节点对象没变，它不重建 —— 内部一直当它们没选中：选区框不含它们，拖选区也不带它们。
    // 从映射缓存里拿掉，下一轮换成新对象，React Flow 照 selected: true 重建
    const kept = keepSelected.current;
    if (kept && kept.nodes.size > 0) {
      for (const id of kept.nodes) mapping.current.nodes.delete(id);
      setResyncTick((t) => t + 1);
    }
  }, [keepSelected, mapping, setResyncTick]);
  return {
    selecting,
    onNodeMouseEnter,
    onNodeMouseLeave,
    onEdgeMouseEnter,
    onEdgeMouseLeave,
    onSelectionStart,
    onSelectionEnd,
  };
}
