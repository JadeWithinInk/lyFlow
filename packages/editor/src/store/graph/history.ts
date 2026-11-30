import { newDocId } from '../../lib/ids';
import { GRAPH_SCHEMA_VERSION, type GraphDoc } from '../../types/graph';
import { useCompareStore } from '../compare';
import { applyRecipeSet, recipeSet } from '../recipe';
import { useUiStore } from '../ui';
import { emitCommitted, MAX_HISTORY, type SliceContext } from './context';
import type { GraphState } from './types';

export function emptyDoc(): GraphDoc {
  return {
    schemaVersion: GRAPH_SCHEMA_VERSION,
    id: newDocId(),
    name: '未命名',
    nodes: [],
    edges: [],
    groups: [],
    subgraphs: {},
    x: {},
  };
}

export function createHistorySlice(kit: SliceContext) {
  const { set, get, transact, hintLabel } = kit;
  return {
    setTopologyLocked(value) {
      if (get().topologyLocked === value) return;
      set(value ? { topologyLocked: true, past: [], future: [] } : { topologyLocked: false });
    },

    begin() {
      // 已经在事务里就不要覆盖起点 —— 嵌套 begin 应当是幂等的
      if (get().pendingSnapshot) return;
      kit.hints = [];
      set({ pendingSnapshot: get().doc, pendingRecipes: recipeSet() });
    },

    commit(label) {
      const { pendingSnapshot, pendingRecipes, doc, past } = get();
      if (!pendingSnapshot) return;
      const named = label ?? hintLabel() ?? '编辑';
      kit.hints = [];
      const recipesBefore = pendingRecipes ?? recipeSet();
      if (pendingSnapshot === doc && recipesBefore === recipeSet()) {
        set({ pendingSnapshot: null, pendingRecipes: null }); // 拖了但没动，不记
        return;
      }
      set({
        past: [...past, { label: named, doc: pendingSnapshot, recipes: recipesBefore }].slice(
          -MAX_HISTORY,
        ),
        future: [],
        pendingSnapshot: null,
        pendingRecipes: null,
        dirty: doc !== get().savedDoc,
      });
      emitCommitted({
        kind: 'edit',
        before: { doc: pendingSnapshot, recipes: recipesBefore },
        after: { doc, recipes: recipeSet() },
      });
    },

    abort() {
      const { pendingSnapshot, pendingRecipes } = get();
      if (!pendingSnapshot) return;
      kit.hints = [];
      set({
        doc: pendingSnapshot,
        pendingSnapshot: null,
        pendingRecipes: null,
        dirty: pendingSnapshot !== get().savedDoc,
      });
      if (pendingRecipes) applyRecipeSet(pendingRecipes);
    },

    batch(label, fn) {
      const opened = get().pendingSnapshot === null;
      if (opened) get().begin();
      const start = { doc: get().doc, recipes: recipeSet() };
      let cancelled = false;
      kit.batchDepth += 1;
      try {
        return fn(() => {
          cancelled = true;
        });
      } finally {
        kit.batchDepth -= 1;
        if (cancelled) {
          set({ doc: start.doc, dirty: start.doc !== get().savedDoc });
          applyRecipeSet(start.recipes);
        }
        // 没撤回、也没改动时 commit 自己不记
        if (opened) get().commit(label);
      }
    },

    undo() {
      const { past, future, doc } = get();
      const entry = past[past.length - 1];
      if (!entry) return;
      const before = { doc, recipes: recipeSet() };
      set({
        doc: entry.doc,
        past: past.slice(0, -1),
        future: [...future, { label: entry.label, doc, recipes: recipeSet() }],
        // 撤销回到保存点 = 文件里就是这一份，标题栏的 ● 该消失（P1.6）
        dirty: entry.doc !== get().savedDoc,
        pendingSnapshot: null,
        pendingRecipes: null,
      });
      applyRecipeSet(entry.recipes);
      emitCommitted({ kind: 'undo', before, after: { doc: entry.doc, recipes: recipeSet() } });
    },

    redo() {
      const { past, future, doc } = get();
      const entry = future[future.length - 1];
      if (!entry) return;
      const before = { doc, recipes: recipeSet() };
      set({
        doc: entry.doc,
        future: future.slice(0, -1),
        past: [...past, { label: entry.label, doc, recipes: recipeSet() }],
        dirty: entry.doc !== get().savedDoc,
        pendingSnapshot: null,
        pendingRecipes: null,
      });
      applyRecipeSet(entry.recipes);
      emitCommitted({ kind: 'redo', before, after: { doc: entry.doc, recipes: recipeSet() } });
    },

    travel(steps) {
      if (steps === 0) return 0;
      let { past, future, doc } = get();
      let recipes = recipeSet();
      const before = { doc, recipes };
      past = past.slice();
      future = future.slice();
      const from = steps < 0 ? past : future;
      const to = steps < 0 ? future : past;
      let moved = 0;
      while (moved < Math.abs(steps) && from.length > 0) {
        const entry = from.pop()!;
        to.push({ label: entry.label, doc, recipes });
        doc = entry.doc;
        recipes = entry.recipes;
        moved += 1;
      }
      if (moved === 0) return 0;
      kit.hints = [];
      set({
        doc,
        past,
        future,
        dirty: doc !== get().savedDoc,
        pendingSnapshot: null,
        pendingRecipes: null,
      });
      applyRecipeSet(recipes);
      emitCommitted({ kind: 'travel', before, after: { doc, recipes: recipeSet() } });
      return steps < 0 ? -moved : moved;
    },

    canUndo: () => get().past.length > 0,
    canRedo: () => get().future.length > 0,

    newDoc() {
      useUiStore.getState().setPath([]);
      // 新图里可能恰好有同 id 的节点，prune 认不出「已经不是那个节点了」
      useCompareStore.getState().exit();
      const doc = emptyDoc();
      set({
        doc,
        savedDoc: doc,
        filePath: null,
        dirty: false,
        epoch: get().epoch + 1,
        past: [],
        future: [],
        pendingSnapshot: null,
        pendingRecipes: null,
      });
    },

    loadDoc(doc, path) {
      useUiStore.getState().setPath([]);
      useCompareStore.getState().exit();
      set({
        doc,
        savedDoc: doc,
        filePath: path,
        dirty: false,
        epoch: get().epoch + 1,
        past: [],
        future: [],
        pendingSnapshot: null,
        pendingRecipes: null,
      });
    },

    markSaved(path, saved) {
      const doc = saved ?? get().doc;
      set({ filePath: path, savedDoc: doc, dirty: get().doc !== doc });
    },

    markUnsaved() {
      set({ savedDoc: null, dirty: true });
    },

    setName(name) {
      transact('重命名', (d) => {
        d.name = name;
      });
    },

    clearRejection() {
      set({ lastRejection: null });
    },
  } satisfies Partial<GraphState>;
}
