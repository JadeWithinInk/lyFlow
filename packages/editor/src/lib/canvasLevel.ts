import { useGraphStore } from '../store/graph';
import { useUiStore } from '../store/ui';
import type { GraphDoc } from '../types/graph';
import { NODE_FALLBACK_SIZE } from './layout';
import { levelOf, nodeIndex } from './subgraph';

export type MeasuredSizes = { readonly current: Map<string, { width: number; height: number }> };

/** 节点在画布坐标下的矩形。参考线和边命中都要用。 */
export function rectOf(
  doc: GraphDoc,
  id: string,
  measured: ReadonlyMap<string, { width: number; height: number }>,
) {
  const p = nodeIndex(doc.nodes).get(id)?.ui?.position ?? { x: 0, y: 0 };
  const size = measured.get(id) ?? NODE_FALLBACK_SIZE;
  return { x: p.x, y: p.y, w: size.width, h: size.height };
}

/** 当前层级的「像一份 doc」的视图。只认 GraphDoc 的函数都吃它。 */
export function levelView(): GraphDoc {
  const doc = useGraphStore.getState().doc;
  const lvl = levelOf(doc, useUiStore.getState().path);
  return lvl === doc ? doc : { ...doc, nodes: lvl.nodes, edges: lvl.edges };
}
