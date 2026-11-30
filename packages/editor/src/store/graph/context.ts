import { produce } from 'immer';
import type { StoreApi } from 'zustand';

import type { RecipeSet } from '../../lib/recipes';
import type { GraphDoc } from '../../types/graph';
import { applyRecipeSet, recipeSet } from '../recipe';
import type { CommittedChange, GraphState } from './types';

export const MAX_HISTORY = 100;

/** 改配方集合的一步：拿到改完的 doc（有的动作先改图再改配方，比如「写回基础」要新的 default 判稀疏）。 */
export type RecipeStep = (recipes: RecipeSet, doc: GraphDoc) => RecipeSet;

const committedListeners = new Set<(change: CommittedChange) => void>();

/** 订阅「提交了一步」。返回取消订阅的函数。 */
export function onCommitted(fn: (change: CommittedChange) => void): () => void {
  committedListeners.add(fn);
  return () => {
    committedListeners.delete(fn);
  };
}

export function emitCommitted(change: CommittedChange): void {
  for (const fn of [...committedListeners]) {
    try {
      fn(change);
    } catch (e) {
      // 订阅者出错不该让这一步编辑失败
      console.error(e);
    }
  }
}

export const TOPOLOGY_LOCKED = '拓扑已锁定';

export interface SliceContext {
  set: StoreApi<GraphState>['setState'];
  get: StoreApi<GraphState>['getState'];
  /** 正在跑的 batch 有几层。> 0 时 transact 只改不记，由 batch 合成一条。 */
  batchDepth: number;
  /** 这段事务里实际改了什么（拖动参数、挪节点每帧记一句、去重）：commit 不给名字时拿它起名，撤销历史里看得出是哪一步。 */
  hints: string[];
  locked(): boolean;
  note(h: string): void;
  hintLabel(): string | null;
  transact(label: string, recipe: (draft: GraphDoc) => void, recipes?: RecipeStep): void;
  mutate(recipe: (draft: GraphDoc) => void, recipes?: RecipeStep): void;
}

export function createSliceContext(
  set: SliceContext['set'],
  get: SliceContext['get'],
): SliceContext {
  /** 拓扑锁着：写 lastRejection、返回 true，动作照各自的「没做」返回。 */
  const locked = (): boolean => {
    if (!get().topologyLocked) return false;
    set({ lastRejection: TOPOLOGY_LOCKED });
    return true;
  };
  const note = (h: string) => {
    if (get().pendingSnapshot && !kit.hints.includes(h)) kit.hints.push(h);
  };
  const hintLabel = (): string | null =>
    kit.hints.length === 0
      ? null
      : kit.hints.length === 1
        ? kit.hints[0]!
        : `${kit.hints[0]} 等 ${kit.hints.length} 处`;

  /** 记一条撤销，然后应用变更。用于单步操作。recipes 给了就在同一步里改配方集合（K7）。 */
  const transact = (label: string, recipe: (draft: GraphDoc) => void, recipes?: RecipeStep) => {
    if (kit.batchDepth > 0) {
      mutate(recipe, recipes);
      return;
    }
    const { doc, past } = get();
    const before = recipeSet();
    const next = produce(doc, recipe);
    const nextRecipes = recipes ? recipes(before, next) : before;
    if (next === doc && nextRecipes === before) return; // 什么都没改，不要污染撤销栈
    set({
      doc: next,
      past: [...past, { label, doc, recipes: before }].slice(-MAX_HISTORY),
      future: [],
      dirty: next !== get().savedDoc,
    });
    applyRecipeSet(nextRecipes);
    emitCommitted({
      kind: 'edit',
      before: { doc, recipes: before },
      after: { doc: next, recipes: recipeSet() },
    });
  };

  /** 应用变更但不记撤销。用于事务进行中的中间状态（拖动的每一帧）。 */
  const mutate = (recipe: (draft: GraphDoc) => void, recipes?: RecipeStep) => {
    const { doc } = get();
    const next = produce(doc, recipe);
    if (next !== doc) set({ doc: next, dirty: next !== get().savedDoc });
    if (recipes) applyRecipeSet(recipes(recipeSet(), next));
  };

  const kit: SliceContext = {
    set,
    get,
    batchDepth: 0,
    hints: [],
    locked,
    note,
    hintLabel,
    transact,
    mutate,
  };
  return kit;
}
