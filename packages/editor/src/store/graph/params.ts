import {
  graphParamBoundTo,
  graphParamValue,
  resolveGraphBinding,
  splitBind,
} from '../../lib/graphParams';
import { findRecipe, replaceRecipe, touch, withValue } from '../../lib/recipes';
import { effectiveValue, sparseSet, valueEquals } from '../../lib/params';
import { fullId, levelOf, promotedBy, type SubPath } from '../../lib/subgraph';
import type { GraphDoc, GraphLevel, SubgraphDef } from '../../types/graph';
import { currentOverrides, noteBaseEdit, useRecipeStore } from '../recipe';
import { useUiStore } from '../ui';
import type { RecipeStep, SliceContext } from './context';
import { ctx, level, nowIso, plain, writeBack } from './shared';
import type { GraphState } from './types';

/** 指定层级（参数面板里展开进子图定义的那几行，param-recipe P2.3）；不给就是当前层级。 */
function levelAt(doc: GraphDoc, at: SubPath | undefined): GraphLevel {
  return at ? levelOf(doc, at) : level(doc);
}

export function createParamSlice(kit: SliceContext) {
  const { get, transact, mutate, note } = kit;
  return {
    setParam(nodeId, name, value, at) {
      const { doc } = get();
      const path = at ?? useUiStore.getState().path;
      // 被图参数绑定的参数（P1.4）：改的是图参数，不写成节点上的显式值 —— 那正是 param_conflict
      // 的来路。Inspector、参数面板、2D 拖框、粘贴、重置都经这里，所以在这一处路由而不是各处各判一遍。
      const binding = resolveGraphBinding(doc, path, nodeId, name);
      if (binding) {
        note(`修改图参数 ${doc.params?.[binding.graphParam]?.label ?? binding.graphParam}`);
        get().editGraphParamValue(binding.graphParam, value);
        return;
      }
      const node = levelAt(doc, at).nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const op = ctx(doc).operatorsById.get(node.op);
      if (!op) return;
      // 撤销记录里写节点的名字与参数的 label（以前是「修改 Voxel Grid.leafSize」「拖动参数」，几个同类节点分不出是哪个）
      const what = `修改 ${node.ui?.title ?? op.label} · ${op.params.find((p) => p.name === name)?.label || name}`;

      // K6 ②：选着配方时改一个没纳入配方的参数 —— 照常改图（影响所有配方），行上记一笔，
      // 给「改为只在本配方生效」用（它要知道改之前的值）
      const recipe = useRecipeStore.getState().current;
      const before = effectiveValue(op, node, name);
      if (recipe !== null && !valueEquals(before, value)) {
        noteBaseEdit(`${fullId(path, nodeId)}.${name}`, {
          nodeId,
          param: name,
          path,
          before: plain(before),
          after: plain(value),
          recipe,
        });
      }

      const nextParams = sparseSet(op, node.params, name, plain(value));
      const apply = (d: GraphDoc) => {
        const target = levelAt(d, at).nodes.find((n) => n.id === nodeId);
        if (target) target.params = nextParams;
      };

      // 滑块拖动时 setParam 每帧都来，靠外层 begin/commit 合成一条撤销。
      if (get().pendingSnapshot) {
        note(what);
        mutate(apply);
      } else transact(what, apply);
    },

    setParamMany(nodeIds, name, value) {
      if (nodeIds.length === 0) return;
      let writes: { id: string; value: unknown }[] = nodeIds.map((id) => ({ id, value }));
      if (typeof value === 'function') {
        const { doc } = get();
        const path = useUiStore.getState().path;
        const lvl = levelAt(doc, undefined);
        const ops = ctx(doc).operatorsById;
        const update = value as (cur: unknown, nodeId: string) => unknown;
        writes = [];
        for (const id of nodeIds) {
          const binding = resolveGraphBinding(doc, path, id, name);
          const node = lvl.nodes.find((n) => n.id === id);
          const op = node ? ops.get(node.op) : undefined;
          const cur = binding
            ? graphParamValue(doc, binding.graphParam, currentOverrides())
            : node && op
              ? effectiveValue(op, node, name)
              : undefined;
          if (cur === undefined) continue;
          const next = update(cur, id);
          if (!valueEquals(next, cur)) writes.push({ id, value: next });
        }
        if (writes.length === 0) return;
      }
      const outer = get().pendingSnapshot !== null;
      if (!outer) get().begin();
      for (const w of writes) get().setParam(w.id, name, w.value);
      if (!outer) get().commit(`修改 ${nodeIds.length} 个节点的 ${name}`);
    },

    restoreParams(from, label, run) {
      const lockedNow = get().topologyLocked;
      let changed = 0;
      let skipped = 0;
      const ops = ctx(get().doc).operatorsById;
      // 那次运行用的就是现在选着的配方：配方里的值也改回去，让每个图参数的有效值与那次一样（同一条撤销）。
      // 调的正是这些（选着配方时改图参数写进配方，不写 default）
      const rs = useRecipeStore.getState();
      const current = rs.current;
      // 按 id 认：改过名的配方还是那一个（老记录没有 id，按名字）
      const sameRecipe =
        !!run?.params &&
        current !== null &&
        (run.recipeId != null ? run.recipeId === rs.currentId : run.recipe === current);
      // 一个图参数只算一处：基础值与配方里的值都改了也是一处
      const gpCounted = new Set<string>();
      const recipeStep: RecipeStep | undefined = sameRecipe
        ? (recipes, doc) => {
            const entry = findRecipe(recipes, current);
            if (!entry) return recipes;
            let next = entry;
            for (const [name, want] of Object.entries(run.params!)) {
              const gp = doc.params?.[name];
              if (!gp) continue;
              const now = Object.hasOwn(next.values, name) ? next.values[name] : gp.default;
              if (valueEquals(now, want)) continue;
              next = withValue(next, doc, name, want);
              if (!gpCounted.has(name)) changed += 1;
            }
            return next === entry
              ? recipes
              : replaceRecipe(recipes, current, touch(next, doc, nowIso()));
          }
        : undefined;
      transact(
        label,
        (d) => {
          // 一对一对的层：顶层，再是每个子图定义（按定义 id 对上）
          const pairs: [
            GraphLevel,
            GraphLevel | undefined,
            SubgraphDef | null,
            SubgraphDef | undefined,
          ][] = [[d, from, null, undefined]];
          for (const [id, def] of Object.entries(d.subgraphs ?? {}))
            pairs.push([def, from.subgraphs?.[id], def, from.subgraphs?.[id]]);
          for (const [now, then, defNow, defThen] of pairs) {
            for (const n of now.nodes) {
              const old = then?.nodes.find((x) => x.id === n.id && x.op === n.op);
              if (!old) continue;
              const op = ops.get(n.op);
              if (op) {
                // 按有效值逐个参数比：稀疏存储里写没写缺省值不算改；一处 = 一个参数（与「调参」页的那一行同一个数法）
                for (const p of op.params) {
                  const want = effectiveValue(op, old, p.name);
                  if (valueEquals(effectiveValue(op, n, p.name), want)) continue;
                  const owned = defNow
                    ? !!promotedBy(defNow, n.id, p.name) || !!promotedBy(defThen, n.id, p.name)
                    : !!graphParamBoundTo(d, n.id, p.name) ||
                      !!graphParamBoundTo(from, n.id, p.name);
                  if (owned) {
                    skipped += 1;
                    continue;
                  }
                  n.params = sparseSet(op, n.params, p.name, plain(want));
                  changed += 1;
                }
                // 算子已不声明的键（子图接口改过）：那时的值写回去只会报 unknown_param
                for (const key of Object.keys(old.params ?? {})) {
                  if (
                    !op.params.some((p) => p.name === key) &&
                    !valueEquals(old.params?.[key], n.params?.[key])
                  )
                    skipped += 1;
                }
              } else if (!valueEquals(n.params ?? {}, old.params ?? {})) {
                n.params = structuredClone(old.params ?? {});
                changed += 1;
              }
              if ((n.bypass === true) !== (old.bypass === true)) {
                // 静音改的是数据流：拓扑锁着时不恢复
                if (lockedNow) {
                  skipped += 1;
                  continue;
                }
                if (old.bypass) n.bypass = true;
                else delete n.bypass;
                changed += 1;
              }
            }
          }
          for (const [name, gp] of Object.entries(d.params ?? {})) {
            const old = from.params?.[name];
            if (old && !valueEquals(gp.default, old.default)) {
              gp.default = structuredClone(old.default);
              gpCounted.add(name);
              changed += 1;
            }
          }
          // 那时绑着图参数、后来图参数删掉了（值写回了节点）：把那时的值写回去，不然节点退回算子默认 —— 哪一次都没用过的值
          const boundNow = new Set(Object.values(d.params ?? {}).flatMap((gp) => gp.binds ?? []));
          for (const old of Object.values(from.params ?? {})) {
            for (const bind of old.binds ?? []) {
              if (boundNow.has(bind)) continue;
              const t = splitBind(bind);
              const node = t ? d.nodes.find((x) => x.id === t.node) : undefined;
              const op = node ? ops.get(node.op) : undefined;
              if (!t || !node || !op || valueEquals(effectiveValue(op, node, t.param), old.default))
                continue;
              writeBack(d, ops, bind, old.default);
              changed += 1;
            }
          }
        },
        recipeStep,
      );
      return { changed, skipped };
    },
  } satisfies Partial<GraphState>;
}
