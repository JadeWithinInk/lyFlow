// 图 store —— GraphDoc 是唯一真实数据源（ADR-0002）：改图只能走这里的语义化动作。
// M4 起动作作用于**当前层级**（ui.path），撤销栈仍然是整份 doc 快照（ADR-0010）。

import { enablePatches } from 'immer';
import { create } from 'zustand';

import type { RecipeSet } from '../lib/recipes';
import type { GraphDoc } from '../types/graph';
import { createSliceContext, TOPOLOGY_LOCKED } from './graph/context';
import { createGraphParamSlice } from './graph/graphParams';
import { createHistorySlice, emptyDoc } from './graph/history';
import { createMigrationSlice } from './graph/migrations';
import { createNodeSlice } from './graph/nodes';
import { createOutputSlice } from './graph/outputs';
import { createParamSlice } from './graph/params';
import { createRecipeSlice } from './graph/recipes';
import { createSubgraphSlice } from './graph/subgraph';
import type { GraphState, HistoryEntry } from './graph/types';

enablePatches();

export { MAX_HISTORY, onCommitted } from './graph/context';
export { emptyDoc } from './graph/history';
export type { AutoConnectResult, CommittedChange, HistoryEntry, PasteResult } from './graph/types';

export const useGraphStore = create<GraphState>((set, get) => {
  const kit = createSliceContext(set, get);

  return {
    doc: emptyDoc(),
    filePath: null,
    dirty: false,
    savedDoc: null,
    epoch: 0,
    past: [],
    future: [],
    pendingSnapshot: null,
    pendingRecipes: null,
    lastRejection: null,
    topologyLocked: false,

    ...createHistorySlice(kit),
    ...createNodeSlice(kit),
    ...createParamSlice(kit),
    ...createMigrationSlice(kit),
    ...createSubgraphSlice(kit),
    ...createGraphParamSlice(kit),
    ...createRecipeSlice(kit),
    ...createOutputSlice(kit),
  };
});

/** 配方集合的异步载入落地时，把历史里还指着「载入前那份空集合」的快照换成载入的结果 ——
 *  否则打开图之后、配方读完之前做的那一步，撤销时会把配方集合一起撤成空的。 */
export function rebaseHistoryRecipes(from: RecipeSet, to: RecipeSet): void {
  const s = useGraphStore.getState();
  const fix = (list: HistoryEntry[]) =>
    list.some((e) => e.recipes === from)
      ? list.map((e) => (e.recipes === from ? { ...e, recipes: to } : e))
      : list;
  const past = fix(s.past);
  const future = fix(s.future);
  if (past !== s.past || future !== s.future) useGraphStore.setState({ past, future });
}

/** 界面上不经 store 动作就会先做掉一半的手势（剪切先写剪贴板、删除先清选中）在动手前问一句：
 *  拓扑锁着就写 lastRejection、返回 true。 */
export function rejectIfTopologyLocked(): boolean {
  if (!useGraphStore.getState().topologyLocked) return false;
  useGraphStore.setState({ lastRejection: TOPOLOGY_LOCKED });
  return true;
}

/** 当前层级的子图定义。Inspector 与画布都要读它。 */
export function currentSubgraph(doc: GraphDoc, path: readonly { subgraphId: string }[]) {
  const last = path[path.length - 1];
  return last ? doc.subgraphs?.[last.subgraphId] : undefined;
}
