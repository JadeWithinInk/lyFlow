import { newLocalId } from './ids';
import type { GraphEdge, GraphNode } from '../types/graph';

export interface ClonedNodes {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** 原 id → 新 id。被跳过的节点不在里面。 */
  idMap: Map<string, string>;
}

/** 一组节点位置的最小 x、最小 y（没有位置的按 0 计）；没有节点时是 (0, 0)。 */
export function originOf(nodes: readonly GraphNode[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 0, y: 0 };
  return nodes.reduce(
    (acc, n) => ({
      x: Math.min(acc.x, n.ui?.position?.x ?? 0),
      y: Math.min(acc.y, n.ui?.position?.y ?? 0),
    }),
    { x: Infinity, y: Infinity },
  );
}

/** 粘贴与插入片段共用：一组节点整体平移到 at（保持相对布局）、分新 id，两端都在里面的连线照着复制。
 *  原点按全部输入节点算（originOf），跳过的节点也算在内。
 *  opOf 给出副本用的算子 id，返回 null 跳过这个节点。新分的 id 记进 taken：先节点、后连线。 */
export function cloneNodesAt(
  nodes: readonly GraphNode[],
  edges: readonly Pick<GraphEdge, 'from' | 'to'>[],
  at: { x: number; y: number },
  taken: Set<string>,
  opOf: (node: GraphNode) => string | null,
): ClonedNodes {
  const origin = originOf(nodes);
  const dx = at.x - origin.x;
  const dy = at.y - origin.y;

  const idMap = new Map<string, string>();
  const out: GraphNode[] = [];
  for (const n of nodes) {
    const op = opOf(n);
    if (op === null) continue;
    const id = newLocalId('n', taken);
    taken.add(id);
    idMap.set(n.id, id);
    out.push({
      id,
      op,
      ...(n.opVersion === undefined ? {} : { opVersion: n.opVersion }),
      params: structuredClone(n.params ?? {}),
      ...(n.bypass ? { bypass: true } : {}),
      ui: {
        ...n.ui,
        position: { x: (n.ui?.position?.x ?? 0) + dx, y: (n.ui?.position?.y ?? 0) + dy },
      },
    });
  }

  const inner = edges
    .filter((e) => idMap.has(e.from.node) && idMap.has(e.to.node))
    .map((e) => {
      const id = newLocalId('e', taken);
      taken.add(id);
      return {
        id,
        from: { node: idMap.get(e.from.node)!, port: e.from.port },
        to: { node: idMap.get(e.to.node)!, port: e.to.port },
      };
    });
  return { nodes: out, edges: inner, idMap };
}
