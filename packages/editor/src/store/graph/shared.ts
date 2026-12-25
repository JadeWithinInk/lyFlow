import { current, isDraft } from 'immer';

import { splitBind } from '../../lib/graphParams';
import { sparseSet } from '../../lib/params';
import { augmentOperators, levelOf } from '../../lib/subgraph';
import type { GraphContext } from '../../lib/typecheck';
import type { OperatorDesc } from '../../types/manifest';
import type { GraphDoc, GraphLevel } from '../../types/graph';
import { useManifestStore } from '../manifest';
import { useUiStore } from '../ui';

export const nowIso = () => new Date().toISOString();

/** 从 manifest store 取算子/类型索引，并合上本文档里的 `sub:` 定义。 */
export function ctx(doc: GraphDoc): GraphContext {
  const m = useManifestStore.getState();
  return {
    operatorsById: augmentOperators(m.operatorsById, doc.subgraphs),
    typesByName: m.typesByName,
  };
}

/** 当前层级。ui.path 是导航状态，改图的动作都作用在它指的那一层。 */
export function level(doc: GraphDoc): GraphLevel {
  return levelOf(doc, useUiStore.getState().path);
}

/** 全文档已用的 id。跨层唯一不是必须的，但重名会让路径读起来很费劲。 */
export function allIds(doc: GraphDoc): Set<string> {
  const s = new Set<string>();
  const add = (lvl: GraphLevel) => {
    for (const n of lvl.nodes) s.add(n.id);
    for (const e of lvl.edges) s.add(e.id);
  };
  add(doc);
  for (const def of Object.values(doc.subgraphs ?? {})) add(def);
  return s;
}

/** immer 的 draft 在 recipe 结束后就失效，抄进新对象之前先取出一份普通数据。
 *  manifest 里的声明也深拷一份：不拷的话 autoFreeze 会把 manifest store 里那份一起冻上。 */
export function plain<T>(x: T): T {
  return structuredClone(isDraft(x) ? (current(x as never) as T) : x);
}

/** 解除绑定 / 删图参数 / 取消子图提升时把当前值写回节点（行为不变）。仍走稀疏存储：值回到算子默认就删键。 */
export function writeBack(
  d: GraphLevel,
  ops: ReadonlyMap<string, OperatorDesc>,
  bind: string,
  value: unknown,
): void {
  const target = splitBind(bind);
  const node = target ? d.nodes.find((n) => n.id === target.node) : undefined;
  if (!target || !node) return;
  const op = ops.get(node.op);
  node.params = op
    ? sparseSet(op, node.params, target.param, plain(value))
    : { ...(node.params ?? {}), [target.param]: plain(value) };
}
