import { listGraphNodes } from '../../lib/findNodes';
import { joinBind, promotedValue, splitBind } from '../../lib/graphParams';
import { valueEquals } from '../../lib/params';
import { shortValue } from '../../lib/runHistory';
import {
  composeSubgraph as composeInto,
  dissolveSubgraph as dissolveFrom,
  fullId,
  inlineLibraryNode,
  levelKeyOf,
  levelOf,
  promotedBy,
  remapDefRefs,
  remapGraphOutputs,
  type ComposeResult,
} from '../../lib/subgraph';
import { planReplace } from '../../lib/replace';
import { LIBRARY_OP_PREFIX, subgraphIdOf, type GraphNode, type SubParam } from '../../types/graph';
import { clearBaseEdit, currentOverrides } from '../recipe';
import { useUiStore } from '../ui';
import type { SliceContext } from './context';
import { allIds, ctx, level, writeBack } from './shared';
import type { GraphState } from './types';

export function createSubgraphSlice(kit: SliceContext) {
  const { set, get, transact, locked } = kit;
  return {
    composeSubgraph(ids) {
      if (ids.length === 0 || locked()) return null;
      const path = useUiStore.getState().path;
      let result: ComposeResult | null = null;
      const before = get().doc;
      transact(ids.length === 1 ? '合成子图' : `把 ${ids.length} 个节点合成子图`, (d) => {
        result = composeInto(ctx(d), d, path, ids, allIds(d));
        const made = result;
        if (!made) return;
        // 被收进去的节点上标着的图级输出：路径 id 里多一层新的子图节点
        const picked = new Set(ids);
        remapGraphOutputs(d, before, levelKeyOf(path), (segs, k, port) =>
          picked.has(segs[k]!)
            ? { node: [...segs.slice(0, k), made.nodeId, ...segs.slice(k)].join('/'), port }
            : undefined,
        );
      });
      return result;
    },

    dissolveSubgraph(nodeId) {
      if (locked()) return [];
      const path = useUiStore.getState().path;
      let inlined: string[] = [];
      const before = get().doc;
      const host = levelOf(before, path).nodes.find((n) => n.id === nodeId);
      const sid = host ? subgraphIdOf(host.op) : null;
      const def = sid ? before.subgraphs?.[sid] : undefined;
      transact('解散子图', (d) => {
        inlined = dissolveFrom(d, path, nodeId, allIds(d));
        if (!def || inlined.length !== def.nodes.length) return;
        // dissolveFrom 按定义里的顺序给内联出来的节点分新 id
        const rename = new Map(def.nodes.map((n, i) => [n.id, inlined[i]!]));
        remapGraphOutputs(d, before, levelKeyOf(path), (segs, k, port) => {
          if (segs[k] !== nodeId) return undefined;
          if (k === segs.length - 1) {
            const from = def.outputs?.find((o) => o.name === port)?.from;
            const id = from ? rename.get(from.node) : undefined;
            return from && id
              ? { node: [...segs.slice(0, k), id].join('/'), port: from.port }
              : null;
          }
          const id = rename.get(segs[k + 1]!);
          return id
            ? { node: [...segs.slice(0, k), id, ...segs.slice(k + 2)].join('/'), port }
            : null;
        });
      });
      return inlined;
    },

    replaceNodeOp(nodeId, opId) {
      if (locked()) return null;
      const { doc } = get();
      const path = useUiStore.getState().path;
      const c = ctx(doc);
      const op = c.operatorsById.get(opId);
      const plan = op ? planReplace(c, doc, path, nodeId, op) : null;
      if (!op || !plan || plan.blocked) {
        set({ lastRejection: plan?.blocked ?? `换不了：找不到算子 ${opId}` });
        return null;
      }
      const dropEdges = new Set(plan.droppedEdges);
      const unbind = new Set(plan.unbind);
      const dropInputs = new Set(plan.droppedInputs.map((x) => `${x.input}\u0000${x.port}`));
      transact(`换成 ${op.label}`, (d) => {
        const lvl = level(d);
        const node = lvl.nodes.find((n) => n.id === nodeId);
        if (!node) return;
        node.op = op.id;
        // 写新算子的版本：留着旧的会被当成要迁移
        node.opVersion = op.version;
        node.params = { ...plan.params };
        lvl.edges = lvl.edges.filter((e) => !dropEdges.has(e.id));
        if (lvl === d) {
          for (const gp of Object.values(d.params ?? {})) {
            const kept = gp.binds.filter((b) => {
              const dot = b.lastIndexOf('.');
              return !(b.slice(0, dot) === nodeId && unbind.has(b.slice(dot + 1)));
            });
            if (kept.length !== gp.binds.length) gp.binds = kept;
          }
        } else {
          remapDefRefs(lvl, {
            input: (t, input) =>
              t.node === nodeId && dropInputs.has(`${input.name}\u0000${t.port}`) ? [] : [t],
            param: (b) => (b.node === nodeId && unbind.has(b.param) ? [] : [b]),
          });
        }
        for (const name of plan.droppedOutputs) {
          if (d.outputs) delete d.outputs[name];
        }
      });
      for (const p of plan.droppedParams) clearBaseEdit(`${fullId(path, nodeId)}.${p}`);
      return plan;
    },

    inlineLibrary(nodeId, def) {
      if (locked()) return null;
      const path = useUiStore.getState().path;
      const node = levelOf(get().doc, path).nodes.find((n) => n.id === nodeId);
      if (!node || !node.op.startsWith(LIBRARY_OP_PREFIX)) return null;
      let subgraphId: string | null = null;
      transact('展开库算子', (d) => {
        subgraphId = inlineLibraryNode(d, path, nodeId, def);
      });
      return subgraphId;
    },

    promoteParam(nodeId, paramName, at) {
      if (locked()) return null;
      const { doc } = get();
      const path = at ?? useUiStore.getState().path;
      const last = path[path.length - 1];
      if (!last) {
        set({ lastRejection: '只有在子图里才能提升参数' });
        return null;
      }
      const def = doc.subgraphs?.[last.subgraphId];
      const node = def?.nodes.find((n) => n.id === nodeId);
      const op = node ? ctx(doc).operatorsById.get(node.op) : undefined;
      const param = op?.params.find((p) => p.name === paramName);
      if (!def || !node || !param) return null;
      if (promotedBy(def, nodeId, paramName)) {
        set({ lastRejection: '这个参数已经提升过了' });
        return null;
      }
      const taken = new Set((def.params ?? []).map((p) => p.name));
      let name = paramName;
      for (let i = 2; taken.has(name); i += 1) name = `${paramName}_${i}`;
      // 提升时把当前值当成外参的默认值，界面上的数字不会因为提升而跳变
      const current = node.params?.[paramName];
      transact(`提升参数 ${name}`, (d) => {
        const target = d.subgraphs?.[last.subgraphId];
        if (!target) return;
        // roiBackdrop 指的是内部算子的参数名，到了子图这一层对不上，不带出去（semantic 照带）
        const decl = { ...param };
        delete decl.roiBackdrop;
        const promoted: SubParam = {
          ...decl,
          name,
          default: current !== undefined ? current : param.default,
          binds: [{ node: nodeId, param: paramName }],
        };
        target.params = [...(target.params ?? []), promoted];
      });
      return name;
    },

    unpromoteParam(paramName, at) {
      if (locked()) return;
      const path = at ?? useUiStore.getState().path;
      const subgraphId = path[path.length - 1]?.subgraphId;
      const { doc } = get();
      const promoted = subgraphId
        ? doc.subgraphs?.[subgraphId]?.params?.find((p) => p.name === paramName)
        : undefined;
      if (!subgraphId || !promoted) return;
      const ops = ctx(doc).operatorsById;
      // 每个实例上此刻生效的值：内参只有一份，写得回去的前提是它们都一样
      const [bind] = promoted.binds;
      const seen = listGraphNodes(doc, ops).flatMap((e) =>
        bind && subgraphIdOf(e.opId) === subgraphId
          ? {
              name: [...e.parents, e.title].join(' / '),
              value: promotedValue(
                doc,
                [...e.path, { nodeId: e.localId, subgraphId }],
                bind.node,
                bind.param,
                currentOverrides(),
              ),
            }
          : [],
      );
      const first = seen[0];
      const other = seen.find((x) => !valueEquals(x.value, first?.value));
      if (first && other) {
        set({
          lastRejection: `子图参数 ${paramName} 在各实例上的值不同（${first.name} 是 ${shortValue(first.value)}，${other.name} 是 ${shortValue(other.value)}），取消提升后只能留一个：先改成一样再取消`,
        });
        return;
      }
      transact(`取消提升 ${paramName}`, (d) => {
        const def = d.subgraphs?.[subgraphId];
        if (!def) return;
        for (const b of promoted.binds) {
          writeBack(def, ops, joinBind(b.node, b.param), first ? first.value : promoted.default);
        }
        def.params = (def.params ?? []).filter((p) => p.name !== paramName);
        // 外参没了：每一层的实例上写着的值、绑着它的外层子图参数与图参数都跟着摘掉，留着就是 unknown_param / unknown_bind。
        // 那些参数本身留着（可能还绑着别人）
        const release = (nodes: readonly GraphNode[]) => {
          const instances = nodes.filter((n) => subgraphIdOf(n.op) === subgraphId);
          for (const n of instances) delete n.params?.[paramName];
          return new Set(instances.map((n) => n.id));
        };
        for (const other of Object.values(d.subgraphs ?? {})) {
          const instances = release(other.nodes);
          if (instances.size === 0) continue;
          remapDefRefs(other, {
            param: (b) => (b.param === paramName && instances.has(b.node) ? [] : [b]),
          });
        }
        const instances = release(d.nodes);
        for (const gp of Object.values(d.params ?? {})) {
          const kept = gp.binds.filter((b) => {
            const t = splitBind(b);
            return !(t && t.param === paramName && instances.has(t.node));
          });
          if (kept.length !== gp.binds.length) gp.binds = kept;
        }
      });
    },

    renameSubgraph(subgraphId, name) {
      transact('重命名子图', (d) => {
        const def = d.subgraphs?.[subgraphId];
        if (def) def.name = name;
      });
    },
  } satisfies Partial<GraphState>;
}
