import {
  graphParamNameProblem,
  graphParamValue,
  joinBind,
  resolveGraphBinding,
  specFromParam,
  uniqueGraphParamName,
} from '../../lib/graphParams';
import { findRecipe, renameParamInSet, replaceRecipe, touch, withValue } from '../../lib/recipes';
import { effectiveValue, sparseSet, valueEquals } from '../../lib/params';
import { fullId, levelOf, pathIsValid, type SubPath } from '../../lib/subgraph';
import type { OperatorDesc, Param } from '../../types/manifest';
import type { GraphDoc, GraphLevel, GraphNode } from '../../types/graph';
import { clearBaseEdit, currentOverrides, useRecipeStore } from '../recipe';
import { useUiStore } from '../ui';
import type { SliceContext } from './context';
import { ctx, nowIso, plain, writeBack } from './shared';
import type { GraphState } from './types';

/** 节点在界面上叫什么：用户起的标题，其次算子 label。 */
function titleOf(node: GraphNode | undefined, ops: ReadonlyMap<string, OperatorDesc>): string {
  if (!node) return '?';
  return node.ui?.title || ops.get(node.op)?.label || node.id;
}

/** 图参数的默认 label（P1.1）：「节点标题 · 参数 label」。在子图里纳入时把路径上的实例标题
 *  也带上（「实例 / 内部节点 · 参数」）—— 同一个子图的两个实例各纳入一次，label 得分得开。 */
function graphParamLabel(
  doc: GraphDoc,
  path: SubPath,
  nodeId: string,
  decl: Param,
  ops: ReadonlyMap<string, OperatorDesc>,
): string {
  const titles: string[] = [];
  let lvl: GraphLevel = doc;
  for (const seg of path) {
    titles.push(
      titleOf(
        lvl.nodes.find((n) => n.id === seg.nodeId),
        ops,
      ),
    );
    lvl = doc.subgraphs?.[seg.subgraphId] ?? lvl;
  }
  titles.push(
    titleOf(
      lvl.nodes.find((n) => n.id === nodeId),
      ops,
    ),
  );
  return `${titles.join(' / ')} · ${decl.label || decl.name}`;
}

/** K2 的逐层提升链，在 draft 上做：从当前层的 `nodeId.<decl.name>` 往外，哪一层还没提升就在
 *  那个子图定义里提升成子图参数（默认值 = 这一层的当前值，所以同一子图的其它实例行为不变），
 *  一直走到顶层。返回顶层要绑的目标、它的声明与当前值。顶层（path 为空）原样返回。 */
function liftToTop(
  d: GraphDoc,
  path: SubPath,
  nodeId: string,
  decl: Param,
  value: unknown,
): { node: string; param: string; decl: Param; value: unknown } | null {
  let node = nodeId;
  let param = decl.name;
  let curDecl: Param = decl;
  let cur = value;
  for (let i = path.length - 1; i >= 0; i -= 1) {
    const seg = path[i]!;
    const def = d.subgraphs?.[seg.subgraphId];
    if (!def) return null;
    let sp = def.params?.find((p) => p.binds?.some((b) => b.node === node && b.param === param));
    if (!sp) {
      const taken = new Set((def.params ?? []).map((p) => p.name));
      let name = param;
      for (let k = 2; taken.has(name); k += 1) name = `${param}_${k}`;
      // 与 promoteParam 同一个抄法：roiBackdrop 指的是内部算子的参数名，不带出去（semantic 照带）
      const copy = plain(curDecl) as Param & { binds?: unknown };
      delete copy.roiBackdrop;
      delete copy.binds;
      sp = { ...copy, name, default: plain(cur), binds: [{ node, param }] };
      def.params = [...(def.params ?? []), sp];
    }
    const parent: GraphLevel | undefined = i === 0 ? d : d.subgraphs?.[path[i - 1]!.subgraphId];
    const inst = parent?.nodes.find((n) => n.id === seg.nodeId);
    if (!inst) return null;
    // 往外一层的「当前值」= 这个实例上外参的值（显式写了用它，没写用外参默认值）
    cur = inst.params?.[sp.name] !== undefined ? inst.params[sp.name] : sp.default;
    curDecl = sp;
    node = seg.nodeId;
    param = sp.name;
  }
  return { node, param, decl: curDecl, value: cur };
}

/** 「纳入配方」在 draft 上的那一步（promoteToGraphParam 与 K6 ② 的「改为只在本配方生效」共用）：
 *  逐层提升到顶层、在顶层加图参数（规格从声明抄，default = value）、删掉顶层节点上的显式值。 */
function promoteInDraft(
  d: GraphDoc,
  path: SubPath,
  nodeId: string,
  decl: Param,
  value: unknown,
  name: string,
  label: string,
): boolean {
  const top = liftToTop(d, path, nodeId, decl, value);
  const target = top ? d.nodes.find((n) => n.id === top.node) : undefined;
  if (!top || !target) return false;
  d.params = {
    ...(d.params ?? {}),
    [name]: {
      ...specFromParam(plain(top.decl), label),
      default: plain(top.value),
      binds: [joinBind(top.node, top.param)],
    },
  };
  // 一处定义：被绑定的参数不能再在节点上写值（param_conflict）
  if (target.params && top.param in target.params) {
    const next = { ...target.params };
    delete next[top.param];
    target.params = next;
  }
  return true;
}

export function createGraphParamSlice(kit: SliceContext) {
  const { set, get, transact, mutate, locked, note } = kit;

  /** 当前层级（ui.path）的一个参数：节点、它的算子（含 sub: 合成的）、声明。找不到返回 null。 */
  const lookupParam = (nodeId: string, paramName: string, at?: SubPath) => {
    const { doc } = get();
    const path = at ?? useUiStore.getState().path;
    if (!pathIsValid(doc, path)) {
      set({ lastRejection: '当前层级已失效，回到顶层再试' });
      return null;
    }
    const ops = ctx(doc).operatorsById;
    const node = levelOf(doc, path).nodes.find((n) => n.id === nodeId);
    const op = node ? ops.get(node.op) : undefined;
    const decl = op?.params.find((p) => p.name === paramName);
    if (!node || !op || !decl) {
      set({ lastRejection: `找不到参数 ${nodeId}.${paramName}` });
      return null;
    }
    return { doc, path, ops, node, op, decl };
  };

  return {
    promoteToGraphParam(nodeId, paramName, at) {
      if (locked()) return null;
      const found = lookupParam(nodeId, paramName, at);
      if (!found) return null;
      const { doc, path, ops, node, op, decl } = found;
      const already = resolveGraphBinding(doc, path, nodeId, paramName);
      if (already) {
        set({ lastRejection: `已经由图参数 ${already.graphParam} 提供` });
        return null;
      }
      const name = uniqueGraphParamName(doc, paramName);
      const label = graphParamLabel(doc, path, nodeId, decl, ops);
      // 当前有效值成为 default：纳入前后界面上的数字不跳、运行结果逐位相同（验收 3）
      const value = effectiveValue(op, node, paramName);
      let done = false;
      transact(`纳入配方 ${name}`, (d) => {
        done = promoteInDraft(d, path, nodeId, decl, value, name, label);
      });
      if (done) clearBaseEdit(`${fullId(path, nodeId)}.${paramName}`);
      return done ? name : null;
    },

    bindToGraphParam(name, nodeId, paramName) {
      if (locked()) return false;
      const found = lookupParam(nodeId, paramName);
      if (!found) return false;
      const { doc, path, op, node, decl } = found;
      const gp = doc.params?.[name];
      if (!gp) {
        set({ lastRejection: `没有图参数 ${name}` });
        return false;
      }
      const already = resolveGraphBinding(doc, path, nodeId, paramName);
      if (already) {
        if (already.graphParam === name) return true;
        set({ lastRejection: `已经由图参数 ${already.graphParam} 提供` });
        return false;
      }
      // 规格以图参数为准（控件、第一道校验），被绑定目标自己的规格 core 照样查（P1.2）：
      // 类型都对不上的话两道校验必有一道永远不过，不如在这里就拦下
      if (gp.type && gp.type !== decl.type) {
        set({
          lastRejection: `类型不同：图参数 ${name} 是 ${gp.type}，${paramName} 是 ${decl.type}`,
        });
        return false;
      }
      let done = false;
      transact(`绑定到图参数 ${name}`, (d) => {
        const top = liftToTop(d, path, nodeId, decl, effectiveValue(op, node, paramName));
        const target = top ? d.nodes.find((n) => n.id === top.node) : undefined;
        const into = d.params?.[name];
        if (!top || !target || !into) return;
        into.binds = [...into.binds, joinBind(top.node, top.param)];
        if (target.params && top.param in target.params) {
          const next = { ...target.params };
          delete next[top.param];
          target.params = next;
        }
        done = true;
      });
      return done;
    },

    unbindFromGraphParam(name, bind) {
      if (locked()) return;
      const { doc } = get();
      const gp = doc.params?.[name];
      if (!gp || !gp.binds.includes(bind)) return;
      // 「当前值」= 当前配方下的有效值（P1 = default）：解除之后这个节点跑出来的还是刚才那样
      const value = graphParamValue(doc, name, currentOverrides());
      const ops = ctx(doc).operatorsById;
      transact(`解除绑定 ${bind}`, (d) => {
        writeBack(d, ops, bind, value);
        const into = d.params?.[name];
        if (into) into.binds = into.binds.filter((b) => b !== bind);
      });
    },

    removeGraphParam(name) {
      if (locked()) return;
      const { doc } = get();
      const gp = doc.params?.[name];
      if (!gp) return;
      const value = graphParamValue(doc, name, currentOverrides());
      const ops = ctx(doc).operatorsById;
      transact(`删除图参数 ${name}`, (d) => {
        for (const bind of gp.binds) writeBack(d, ops, bind, value);
        const next = { ...(d.params ?? {}) };
        delete next[name];
        // 最后一个也删了就连键一起拿掉：老图原本就没有 params，存盘不该多出一个空对象
        if (Object.keys(next).length === 0) delete d.params;
        else d.params = next;
      });
    },

    renameGraphParam(name, next) {
      if (locked()) return false;
      const { doc } = get();
      if (!doc.params?.[name]) return false;
      if (next === name) return true;
      const problem = graphParamNameProblem(doc, next, name);
      if (problem) {
        set({ lastRejection: problem });
        return false;
      }
      transact(
        `重命名图参数 ${name} → ${next}`,
        (d) => {
          // 保持键的位置：存盘是给人 diff 的，改个名不该让这一段挪到末尾
          d.params = Object.fromEntries(
            Object.entries(d.params ?? {}).map(([k, v]) => [k === name ? next : k, v]),
          );
        },
        // 内存里每个配方的那个键跟着改名（同一步撤销）：不然改完名所有配方都是一条失配 ①
        (recipes, d) => renameParamInSet(recipes, d, name, next, nowIso()),
      );
      return true;
    },

    setGraphParamDefault(name, value) {
      const gp = get().doc.params?.[name];
      if (!gp || valueEquals(gp.default, value)) return;
      const apply = (d: GraphDoc) => {
        const into = d.params?.[name];
        if (into) into.default = plain(value);
      };
      // 滑块与数字框拖动时每帧都来，靠外层 begin/commit 合成一条撤销（同 setParam）
      if (get().pendingSnapshot) {
        note(`修改图参数 ${gp.label ?? name}`);
        mutate(apply);
      } else transact(`修改图参数 ${name}`, apply);
    },

    setGraphParamSpec(name, patch) {
      if (locked() || !get().doc.params?.[name]) return;
      transact(`修改图参数 ${name} 的规格`, (d) => {
        const into = d.params?.[name] as Record<string, unknown> | undefined;
        if (!into) return;
        for (const [k, v] of Object.entries(patch)) {
          // binds / default / type 各有各的动作，规格补丁不许顺手改它们
          if (k === 'binds' || k === 'default' || k === 'type') continue;
          if (v === undefined) delete into[k];
          else into[k] = plain(v);
        }
      });
    },

    editGraphParamValue(name, value) {
      // K6 ①：选着某个配方时写进那个配方，选着「基础」时写 default。想改基础就切到「基础」，
      // 或者在这一行点「写回基础」
      const current = useRecipeStore.getState().current;
      if (current === null) get().setGraphParamDefault(name, value);
      else get().setRecipeValue(current, name, value);
    },

    moveBaseEditToRecipe(key) {
      // 它要新建一个图参数（同 promoteToGraphParam）
      if (locked()) return null;
      const edit = useRecipeStore.getState().baseEdits[key];
      const current = useRecipeStore.getState().current;
      if (!edit || current === null || edit.recipe !== current) return null;
      const found = lookupParam(edit.nodeId, edit.param, edit.path);
      if (!found) return null;
      const { doc, path, ops, op, decl } = found;
      if (resolveGraphBinding(doc, path, edit.nodeId, edit.param)) return null;
      const name = uniqueGraphParamName(doc, edit.param);
      const label = graphParamLabel(doc, path, edit.nodeId, decl, ops);
      let done = false;
      transact(
        `改为只在配方 ${current} 生效：${name}`,
        (d) => {
          // 节点上的值回到改之前 —— 它成为新图参数的 default，别的配方看到的还是原来那样
          const target = levelOf(d, path).nodes.find((n) => n.id === edit.nodeId);
          if (!target) return;
          target.params = sparseSet(op, target.params, edit.param, plain(edit.before));
          done = promoteInDraft(d, path, edit.nodeId, decl, edit.before, name, label);
        },
        (recipes, next) => {
          const e = findRecipe(recipes, current);
          if (!e || !next.params?.[name]) return recipes;
          return replaceRecipe(
            recipes,
            current,
            touch(withValue(e, next, name, edit.after), next, nowIso()),
          );
        },
      );
      if (!done) return null;
      clearBaseEdit(key);
      return name;
    },
  } satisfies Partial<GraphState>;
}
