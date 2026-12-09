import type { ReactFlowInstance } from '@lyflow/react-flow';
import { useCallback, type RefObject } from 'react';

import { addNodeWithAutoConnect, insertIntoEdge, insertSnippetById } from '../lib/insert';
import { rejectIfTopologyLocked } from '../store/graph';
import { useUiStore } from '../store/ui';
import { OPERATOR_DND_MIME, SNIPPET_DND_MIME } from './NodePalette';

/** 指针底下的那条连线（FlowEdge 的命中路径 20 px 宽）。只认这个画布里的。 */
function edgeAt(canvas: HTMLElement | null, point: { x: number; y: number }): string | null {
  if (!canvas) return null;
  for (const el of canvas.ownerDocument.elementsFromPoint(point.x, point.y)) {
    const edge = el.closest('.react-flow__edge');
    if (edge && canvas.contains(edge)) return edge.getAttribute('data-id');
  }
  return null;
}

export function useCanvasDrop({
  wrapper,
  screenToFlowPosition,
}: {
  wrapper: RefObject<HTMLDivElement | null>;
  screenToFlowPosition: ReactFlowInstance['screenToFlowPosition'];
}) {
  // -- 从面板拖算子 / 片段进来 ------------------------------------------------
  const onDragOver = useCallback((e: React.DragEvent) => {
    const types = e.dataTransfer.types;
    if (!types.includes(OPERATOR_DND_MIME) && !types.includes(SNIPPET_DND_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (rejectIfTopologyLocked()) return;
      const position = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      const snippetId = e.dataTransfer.getData(SNIPPET_DND_MIME);
      if (snippetId) {
        e.preventDefault();
        insertSnippetById(snippetId, position);
        return;
      }
      const opId = e.dataTransfer.getData(OPERATOR_DND_MIME);
      if (!opId) return;
      e.preventDefault();
      // 松在一条连线上：插到它中间（加节点与插入一条撤销）。以前照样按类型自动连线 —— 新节点接到上游，
      // 下游还连着原来那条线；接上了的节点再拖到线上也插不进（已有连线的不参与），只能自己断线重接
      const edgeId = edgeAt(wrapper.current, { x: e.clientX, y: e.clientY });
      // 插不进（没有唯一的一对端口）就照旧加节点、自动连线
      if (edgeId && insertIntoEdge(opId, edgeId, position)) {
        useUiStore.getState().showToast('已插入到连线中间');
        return;
      }
      addNodeWithAutoConnect(opId, position);
    },
    [screenToFlowPosition, wrapper],
  );
  return {
    onDragOver,
    onDrop,
  };
}
