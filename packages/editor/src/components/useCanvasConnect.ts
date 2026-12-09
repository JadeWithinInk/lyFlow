import type { Connection, Edge, FinalConnectionState, ReactFlowInstance } from '@lyflow/react-flow';
import { useCallback, useRef, type RefObject } from 'react';

import { levelView } from '../lib/canvasLevel';
import {
  canConnectReplacing,
  compatibleSources,
  compatibleTargets,
  dropOnNode,
  dropOnPort,
  replaceableTargets,
  type ConnectVerdict,
  type DropOnNode,
  type GraphContext,
} from '../lib/typecheck';
import { useGraphStore } from '../store/graph';
import { useUiStore } from '../store/ui';
import type { GraphDoc, PortRef } from '../types/graph';

/** 松手的那一点落在哪：落在一个端口上只判那个端口（dropOnPort），落在节点身上交给 dropOnNode（lib/typecheck）。
 *  都不是 = none，照旧弹搜索面板。 */
function resolveDropOnNode(
  ctx: GraphContext,
  current: GraphDoc,
  ref: PortRef,
  side: 'output' | 'input',
  point: { x: number; y: number },
  owner: Document,
): DropOnNode {
  const hit = owner.elementFromPoint(point.x, point.y);
  const handle = hit?.closest('.react-flow__handle');
  const handleNode = handle?.getAttribute('data-nodeid');
  const handlePort = handle?.getAttribute('data-handleid');
  if (handle && handleNode && handlePort) {
    const targetSide = handle.classList.contains('source') ? 'output' : 'input';
    return dropOnPort(ctx, current, ref, side, { node: handleNode, port: handlePort }, targetSide);
  }
  const nodeId = hit?.closest('.react-flow__node')?.getAttribute('data-id');
  return nodeId ? dropOnNode(ctx, current, ref, side, nodeId) : { kind: 'none' };
}

/** 顶掉 occupant 那条线、接上 from → to（松在已接着线的输入上 = 换来源），一条撤销。接不上就整个不算。 */
function replaceInto(occupant: string, from: PortRef, to: PortRef): ConnectVerdict {
  const graph = useGraphStore.getState();
  return graph.batch('替换连线', (cancel) => {
    graph.disconnect([occupant]);
    const verdict = graph.connect(from, to);
    if (!verdict.ok) cancel();
    return verdict;
  });
}

export function useCanvasConnect({
  ctx,
  wrapper,
  screenToFlowPosition,
}: {
  ctx: GraphContext;
  wrapper: RefObject<HTMLDivElement | null>;
  screenToFlowPosition: ReactFlowInstance['screenToFlowPosition'];
}) {
  /** onReconnect 有没有接住这次拖动。onReconnectEnd 的第四个参数各版本形态不一，
   *  与其猜它，不如自己记一笔 —— 猜错的后果是把一条好边直接删掉。 */
  const reconnected = useRef(false);
  /** 正在拖一条已有连线的线头（改接）。React Flow 改接时也调 onConnectStart，松手时先调 onConnectEnd、再调
   *  onReconnectEnd：去向归后者管，前者只收尾 —— 两边都处理的话，松在节点身上会接出两条一样的线。 */
  const reconnecting = useRef(false);

  // -- 连线 ----------------------------------------------------------------
  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.source || !c.target || !c.sourceHandle || !c.targetHandle) return;
      const from = { node: c.source, port: c.sourceHandle };
      const to = { node: c.target, port: c.targetHandle };
      // 松在已接着线的输入上：给它换来源（顶掉原来那条），一条撤销
      const replacing = canConnectReplacing(ctx, levelView(), from, to);
      const verdict =
        replacing.ok && replacing.replaces
          ? replaceInto(replacing.replaces, from, to)
          : useGraphStore.getState().connect(from, to);
      if (!verdict.ok) {
        useUiStore.getState().showToast(verdict.reason, 'warn');
      } else {
        // 人自己接了一条：自动连线留下的候选高亮就完成了使命
        useUiStore.getState().clearAutoHint();
      }
    },
    [ctx],
  );

  /** 拖线开始：把「哪些端口能落」算一次存进 ui store，端口自己去读（P1 #20）。 */
  const onConnectStart = useCallback(
    (
      _e: unknown,
      params: { nodeId: string | null; handleId: string | null; handleType: string | null },
    ) => {
      if (!params.nodeId || !params.handleId) return;
      const current = levelView();
      const fromOutput = params.handleType === 'source';
      const ref = { node: params.nodeId, port: params.handleId };
      const compatible = fromOutput
        ? compatibleTargets(ctx, current, ref)
        : compatibleSources(ctx, current, ref);
      useUiStore.getState().beginConnection(
        { ...ref, side: fromOutput ? 'output' : 'input' },
        compatible,
        // 从输出往外拖时，已接着线的输入松上去是换来源
        fromOutput ? replaceableTargets(ctx, current, ref) : undefined,
      );
    },
    [ctx],
  );

  /** 拖到空白处松手 → 弹搜索面板，选中后自动接上（交互清单 P1 #18）。 */
  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      const ui = useUiStore.getState();
      const pending = ui.pendingFrom;
      ui.endConnection();
      if (reconnecting.current || state.isValid || !pending) return;
      const point =
        'clientX' in event
          ? { x: event.clientX, y: event.clientY }
          : { x: event.changedTouches[0]?.clientX ?? 0, y: event.changedTouches[0]?.clientY ?? 0 };
      const ref = { node: pending.node, port: pending.port };
      // React Flow 吸附到了一个端口（指针离它 24 px 以内）却没接上：同样只判那一个端口
      const snapped = state.toHandle;
      const drop =
        snapped?.id && snapped.nodeId
          ? dropOnPort(
              ctx,
              levelView(),
              ref,
              pending.side,
              { node: snapped.nodeId, port: snapped.id },
              snapped.type === 'source' ? 'output' : 'input',
            )
          : resolveDropOnNode(
              ctx,
              levelView(),
              ref,
              pending.side,
              point,
              wrapper.current?.ownerDocument ?? document,
            );
      if (drop.kind === 'connect') {
        const verdict = drop.replaces
          ? replaceInto(drop.replaces, drop.from, drop.to)
          : useGraphStore.getState().connect(drop.from, drop.to);
        if (verdict.ok) ui.clearAutoHint();
        else ui.showToast(verdict.reason, 'warn');
        return;
      }
      if (drop.kind === 'reject') ui.showToast(drop.reason, 'warn');
      if (drop.kind !== 'none') return;
      ui.openSearch({
        screen: point,
        flow: screenToFlowPosition(point),
        pendingFrom: ref,
        pendingSide: pending.side,
      });
    },
    [ctx, screenToFlowPosition, wrapper],
  );

  const onReconnectStart = useCallback(() => {
    reconnected.current = false;
    reconnecting.current = true;
  }, []);

  /** 拖离输入端后落到别的端口上（交互清单 P1 #19）。 */
  const onReconnect = useCallback(
    (oldEdge: Edge, c: Connection) => {
      if (!c.target || !c.targetHandle) return;
      const graph = useGraphStore.getState();
      const to = { node: c.target, port: c.targetHandle };
      // 改接到一个已接着线的输入上：顶掉那条，与改接一起一条撤销
      const from = levelView().edges.find((e) => e.id === oldEdge.id)?.from;
      const replacing = from ? canConnectReplacing(ctx, levelView(), from, to) : null;
      const occupant = replacing?.ok ? replacing.replaces : null;
      const verdict = occupant
        ? graph.batch('改接连线', (cancel) => {
            graph.disconnect([occupant]);
            const v = graph.reconnectEdge(oldEdge.id, to);
            if (!v.ok) cancel();
            return v;
          })
        : graph.reconnectEdge(oldEdge.id, to);
      if (verdict.ok) reconnected.current = true;
      else useUiStore.getState().showToast(verdict.reason, 'warn');
    },
    [ctx],
  );

  /** 拖离之后落在空白处：断开并弹搜索面板，复用 #18 的通路。 */
  const onReconnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, edge: Edge) => {
      reconnecting.current = false;
      if (reconnected.current) {
        reconnected.current = false;
        return;
      }
      const graph = useGraphStore.getState();
      const from = levelView().edges.find((e) => e.id === edge.id)?.from;
      // 松在一个节点身上：改接到它唯一能接的那个端口（断开与接上一条撤销）；接不上、松回原处就不动原来那条
      if (from && 'clientX' in event) {
        const at = { x: event.clientX, y: event.clientY };
        const drop = resolveDropOnNode(
          ctx,
          levelView(),
          from,
          'output',
          at,
          wrapper.current?.ownerDocument ?? document,
        );
        if (drop.kind === 'connect') {
          graph.batch('改接连线', () => {
            // 松在已接着线的输入上：那条也顶掉（换来源）
            graph.disconnect(drop.replaces ? [edge.id, drop.replaces] : [edge.id]);
            graph.connect(drop.from, drop.to);
          });
          return;
        }
        if (drop.kind === 'reject') useUiStore.getState().showToast(drop.reason, 'warn');
        if (drop.kind !== 'none') return;
      }
      graph.disconnect([edge.id]);
      if (!from || !('clientX' in event)) return;
      const point = { x: event.clientX, y: event.clientY };
      useUiStore.getState().openSearch({
        screen: point,
        flow: screenToFlowPosition(point),
        pendingFrom: from,
        pendingSide: 'output',
      });
    },
    [ctx, screenToFlowPosition, wrapper],
  );

  /** 拖线过程中实时判定能不能落。这是「手感」那一层，
   *  权威校验仍然在 C++ 侧（docs/architecture.md）。 */
  const isValidConnection = useCallback(
    (c: Connection | Edge) => {
      const source = 'source' in c ? c.source : null;
      const target = 'target' in c ? c.target : null;
      const sourceHandle = 'sourceHandle' in c ? c.sourceHandle : null;
      const targetHandle = 'targetHandle' in c ? c.targetHandle : null;
      if (!source || !target || !sourceHandle || !targetHandle) return false;
      // 已接着线的输入也算能落：松上去是换来源（onConnect 顶掉原来那条）
      return canConnectReplacing(
        ctx,
        levelView(),
        { node: source, port: sourceHandle },
        { node: target, port: targetHandle },
      ).ok;
    },
    [ctx],
  );
  return {
    onConnect,
    onConnectStart,
    onConnectEnd,
    onReconnectStart,
    onReconnect,
    onReconnectEnd,
    isValidConnection,
  };
}
