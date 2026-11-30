import { produce } from 'immer';

import { healPlan, planAutoConnect, unconnectedRequiredInputs } from '../../lib/autoconnect';
import { materializeBindings, splitBind } from '../../lib/graphParams';
import { newLocalId } from '../../lib/ids';
import {
  augmentOperators,
  levelKeyOf,
  mergeSubgraphs,
  remapGraphOutputs,
  subgraphReaches,
  subgraphsUsedBy,
} from '../../lib/subgraph';
import { canConnect } from '../../lib/typecheck';
import {
  subgraphIdOf,
  SUBGRAPH_OP_PREFIX,
  type GraphDoc,
  type GraphNode,
  type NodeUi,
  type SubgraphDef,
} from '../../types/graph';
import { useManifestStore } from '../manifest';
import { currentOverrides } from '../recipe';
import { useUiStore } from '../ui';
import { TOPOLOGY_LOCKED, type SliceContext } from './context';
import { allIds, ctx, level, plain } from './shared';
import type { GraphState, PasteResult } from './types';

/** sub: 节点放进当前这一层会不会套进它自己（含更里面一层）：当前所在的这几层子图它都不能用到。 */
function wouldRecurse(doc: GraphDoc, opId: string): boolean {
  const sub = subgraphIdOf(opId);
  if (sub === null) return false;
  const around = new Set(useUiStore.getState().path.map((seg) => seg.subgraphId));
  return around.size > 0 && subgraphReaches(doc.subgraphs, sub, around);
}

/** 当前层级的「像一份 doc」的视图，喂给只认 GraphDoc 的校验函数。 */
function levelDoc(doc: GraphDoc): GraphDoc {
  const lvl = level(doc);
  return lvl === doc ? doc : { ...doc, nodes: lvl.nodes, edges: lvl.edges };
}

const NOTHING_PASTED: PasteResult = {
  nodeIds: [],
  idMap: new Map(),
  missing: [],
  recursive: 0,
  renamed: [],
};

export function createNodeSlice(kit: SliceContext) {
  const { set, get, transact, mutate, locked, note } = kit;
  return {
    addNode(opId, position) {
      if (locked()) return null;
      const op = ctx(get().doc).operatorsById.get(opId);
      if (!op) {
        set({ lastRejection: `算子未注册：${opId}` });
        return null;
      }
      if (wouldRecurse(get().doc, opId)) {
        set({ lastRejection: '子图不能放进它自己里面' });
        return null;
      }
      const id = newLocalId('n', allIds(get().doc));
      transact(`添加 ${op.label}`, (d) => {
        level(d).nodes.push({
          id,
          op: op.id,
          opVersion: op.version,
          params: {}, // 稀疏：默认值不落盘
          ui: { position },
        });
      });
      return id;
    },

    addNodeAuto(opId, position) {
      if (locked()) return { nodeIds: [], wired: 0, ambiguous: [], missing: [] };
      const { doc } = get();
      const c = ctx(doc);
      const op = c.operatorsById.get(opId);
      if (!op) {
        set({ lastRejection: `算子未注册：${opId}` });
        return { nodeIds: [], wired: 0, ambiguous: [], missing: [opId] };
      }
      if (wouldRecurse(doc, opId)) {
        set({ lastRejection: '子图不能放进它自己里面' });
        return { nodeIds: [], wired: 0, ambiguous: [], missing: [] };
      }
      const taken = allIds(doc);
      const id = newLocalId('n', taken);
      taken.add(id);
      const node: GraphNode = {
        id,
        op: op.id,
        opVersion: op.version,
        params: {},
        ui: { position },
      };
      const view = levelDoc(doc);
      const withNode: GraphDoc = { ...view, nodes: [...view.nodes, node] };
      const plan = planAutoConnect(c, withNode, unconnectedRequiredInputs(c, withNode, id));
      const edges = plan.wires.map((w) => {
        const eid = newLocalId('e', taken);
        taken.add(eid);
        return { id: eid, from: { ...w.from }, to: { ...w.to } };
      });
      const label =
        edges.length > 0 ? `添加 ${op.label}（自动连 ${edges.length} 条）` : `添加 ${op.label}`;
      transact(label, (d) => {
        const lvl = level(d);
        lvl.nodes.push(node);
        lvl.edges.push(...edges);
      });
      useUiStore.getState().setAutoHint(plan.ambiguous);
      return { nodeIds: [id], wired: edges.length, ambiguous: plan.ambiguous, missing: [] };
    },

    insertSnippet(snippet, at) {
      if (locked()) return { nodeIds: [], wired: 0, ambiguous: [], missing: [] };
      const { doc } = get();
      const c = ctx(doc);
      const taken = allIds(doc);
      const idMap = new Map<string, string>();
      const missing: string[] = [];
      const origin = snippet.nodes.reduce(
        (acc, n) => ({
          x: Math.min(acc.x, n.ui?.position?.x ?? 0),
          y: Math.min(acc.y, n.ui?.position?.y ?? 0),
        }),
        { x: Infinity, y: Infinity },
      );
      const dx = Number.isFinite(origin.x) ? at.x - origin.x : at.x;
      const dy = Number.isFinite(origin.y) ? at.y - origin.y : at.y;

      const nodes: GraphNode[] = [];
      for (const n of snippet.nodes) {
        const op = c.operatorsById.get(n.op);
        if (!op) {
          missing.push(n.op);
          continue;
        }
        const id = newLocalId('n', taken);
        taken.add(id);
        idMap.set(n.id, id);
        const ui: NodeUi = {
          position: { x: (n.ui?.position?.x ?? 0) + dx, y: (n.ui?.position?.y ?? 0) + dy },
        };
        if (n.ui?.title) ui.title = n.ui.title;
        nodes.push({
          id,
          op: op.id,
          ...(n.opVersion === undefined ? {} : { opVersion: n.opVersion }),
          params: plain(n.params ?? {}),
          ui,
        });
      }
      if (nodes.length === 0) {
        set({ lastRejection: `片段 ${snippet.label} 里的算子当前 core 一个都没有` });
        return { nodeIds: [], wired: 0, ambiguous: [], missing };
      }
      const inner = (snippet.edges ?? [])
        .filter((e) => idMap.has(e.from.node) && idMap.has(e.to.node))
        .map((e) => {
          const eid = newLocalId('e', taken);
          taken.add(eid);
          return {
            id: eid,
            from: { node: idMap.get(e.from.node)!, port: e.from.port },
            to: { node: idMap.get(e.to.node)!, port: e.to.port },
          };
        });

      const view = levelDoc(doc);
      const merged: GraphDoc = {
        ...view,
        nodes: [...view.nodes, ...nodes],
        edges: [...view.edges, ...inner],
      };
      // 对外端口提示给了就按它接（可选输入也接，比如 result_bundle 的 rois / scan），没给就接
      // 片段里所有没连上的必需输入。候选只在插入之前就在图里的那些节点里找。
      const hinted = snippet.ports?.inputs;
      const targets = hinted
        ? hinted
            .filter((h) => idMap.has(h.node))
            .map((h) => ({ node: idMap.get(h.node)!, port: h.port }))
        : nodes.flatMap((n) => unconnectedRequiredInputs(c, merged, n.id));
      const plan = planAutoConnect(c, merged, targets, new Set(nodes.map((n) => n.id)));
      const wires = plan.wires.map((w) => {
        const eid = newLocalId('e', taken);
        taken.add(eid);
        return { id: eid, from: { ...w.from }, to: { ...w.to } };
      });

      transact(`插入片段 ${snippet.label}`, (d) => {
        const lvl = level(d);
        lvl.nodes.push(...nodes);
        lvl.edges.push(...inner, ...wires);
      });
      useUiStore.getState().setAutoHint(plan.ambiguous);
      return {
        nodeIds: nodes.map((n) => n.id),
        wired: wires.length,
        ambiguous: plan.ambiguous,
        missing,
      };
    },

    deleteNodes(ids) {
      if (ids.length === 0 || locked()) return [];
      const kill = new Set(ids);
      const label = ids.length === 1 ? '删除节点' : `删除 ${ids.length} 个节点`;
      const before = get().doc;
      const key = levelKeyOf(useUiStore.getState().path);
      let dropped: string[] = [];
      transact(label, (d) => {
        // 图级输出指着被删的节点（或它里面的）：一并删掉，不然存盘、运行都报「指向不存在的节点」
        dropped = remapGraphOutputs(d, before, key, (segs, k) =>
          kill.has(segs[k]!) ? null : undefined,
        );
        const lvl = level(d);
        lvl.nodes = lvl.nodes.filter((n) => !kill.has(n.id));
        // 删节点自动清理相连边（交互清单 P0 #5）
        lvl.edges = lvl.edges.filter((e) => !kill.has(e.from.node) && !kill.has(e.to.node));
        // 子图里：子图入口接到被删节点上的那几条（inputs[].to）也摘掉，以前留着，下次运行 core 报 unknown_port
        if (lvl !== d) {
          for (const input of (lvl as SubgraphDef).inputs ?? []) {
            const kept = input.to?.filter((t) => !kill.has(t.node));
            if (kept && kept.length !== input.to?.length) input.to = kept;
          }
        }
        // 顶层图参数指着被删节点的 bind 一并摘掉，否则存下来就是一条 unknown_bind。
        // 图参数本身留着（可能还绑着别人，也可能用户马上要重新绑）
        if (lvl === d && d.params) {
          for (const gp of Object.values(d.params)) {
            const kept = gp.binds.filter((b) => !kill.has(splitBind(b)?.node ?? ''));
            if (kept.length !== gp.binds.length) gp.binds = kept;
          }
        }
      });
      return dropped;
    },

    deleteNodesHealing(ids) {
      if (ids.length === 0 || locked()) return { wired: 0, unresolved: 0, dropped: [] };
      const doc = get().doc;
      const plan = healPlan(ctx(doc), levelDoc(doc), new Set(ids));
      let wired = 0;
      let dropped: string[] = [];
      get().batch(ids.length === 1 ? '删除并接通' : `删除 ${ids.length} 个节点并接通`, () => {
        dropped = get().deleteNodes(ids);
        for (const w of plan.wires) if (get().connect(w.from, w.to).ok) wired += 1;
      });
      return { wired, unresolved: plan.unresolved + plan.wires.length - wired, dropped };
    },

    moveNodes(moves) {
      if (moves.length === 0) return;
      // 拖动过程中每帧都调，所以走 mutate 不记撤销；
      // 一次拖动的撤销由 begin/commit 包住整体记一条。
      // 下标在原图（不是 draft）上查好，draft 上只碰挪了的那几个：不按挪动逐个 find（全选拖几百个节点时每帧平方级），
      // 也不在 draft 上把节点挨个读一遍（immer 读一个就建一个代理，一千个节点的图上拖一个节点每帧上千个）
      const index = new Map<string, number>();
      level(get().doc).nodes.forEach((n, i) => index.set(n.id, i));
      const at = moves.flatMap((m) => {
        const i = index.get(m.id);
        return i === undefined ? [] : [[i, m.position] as const];
      });
      if (at.length === 0) return;
      if (get().pendingSnapshot) {
        const one = at.length === 1 ? level(get().doc).nodes[at[0]![0]] : undefined;
        note(
          one
            ? `移动 ${one.ui?.title ?? ctx(get().doc).operatorsById.get(one.op)?.label ?? one.id}`
            : `移动 ${at.length} 个节点`,
        );
      }
      mutate((d) => {
        const nodes = level(d).nodes;
        for (const [i, position] of at) {
          const node = nodes[i]!;
          node.ui = { ...node.ui, position };
        }
      });
    },

    setNodeUi(nodeId, patch) {
      transact('修改节点外观', (d) => {
        const node = level(d).nodes.find((n) => n.id === nodeId);
        if (node) node.ui = { ...node.ui, ...patch };
      });
    },

    connect(from, to) {
      if (locked()) return { ok: false, reason: TOPOLOGY_LOCKED };
      const { doc } = get();
      const verdict = canConnect(ctx(doc), levelDoc(doc), from, to);
      if (!verdict.ok) {
        set({ lastRejection: verdict.reason });
        return verdict;
      }
      const id = newLocalId('e', allIds(doc));
      transact('连线', (d) => {
        level(d).edges.push({ id, from: { ...from }, to: { ...to } });
      });
      return verdict;
    },

    disconnect(edgeIds) {
      if (edgeIds.length === 0 || locked()) return;
      const kill = new Set(edgeIds);
      transact(edgeIds.length === 1 ? '断开连线' : `断开 ${edgeIds.length} 条连线`, (d) => {
        const lvl = level(d);
        lvl.edges = lvl.edges.filter((e) => !kill.has(e.id));
      });
    },

    pasteNodes(payload, at) {
      if (locked()) return NOTHING_PASTED;
      const doc = get().doc;
      const taken = allIds(doc);
      const idMap = new Map<string, string>();
      // 剪贴板带来的子图定义：这张图里没有的加进来，同 id 不同内容的另起一个（不覆盖这张图里的）
      const merge = mergeSubgraphs(doc.subgraphs, payload.subgraphs ?? {});
      const subgraphs =
        Object.keys(merge.added).length > 0 ? { ...doc.subgraphs, ...merge.added } : doc.subgraphs;
      const manifest = augmentOperators(useManifestStore.getState().operatorsById, subgraphs);
      // 正在哪几层子图里：粘进来的子图节点（连同它里面）不能再用到它们，不然展开时没完没了
      const around = new Set(useUiStore.getState().path.map((seg) => seg.subgraphId));
      const missing: string[] = [];
      let recursive = 0;

      // 粘贴的节点整体平移到目标位置，保持相对布局
      const origin = payload.nodes.reduce(
        (acc, n) => ({
          x: Math.min(acc.x, n.ui?.position?.x ?? 0),
          y: Math.min(acc.y, n.ui?.position?.y ?? 0),
        }),
        { x: Infinity, y: Infinity },
      );
      const dx = Number.isFinite(origin.x) ? at.x - origin.x : 0;
      const dy = Number.isFinite(origin.y) ? at.y - origin.y : 0;

      const newNodes: GraphNode[] = [];
      for (const n of payload.nodes) {
        const sub = subgraphIdOf(n.op);
        const target = sub !== null ? (merge.ids.get(sub) ?? sub) : null;
        const opId = target !== null ? SUBGRAPH_OP_PREFIX + target : n.op;
        if (!manifest.has(opId)) {
          missing.push(n.op); // 剪贴板里的算子在当前 core 里不存在，跳过
          continue;
        }
        if (target !== null && subgraphReaches(subgraphs, target, around)) {
          recursive += 1;
          continue;
        }
        const id = newLocalId('n', taken);
        taken.add(id);
        idMap.set(n.id, id);
        newNodes.push({
          id,
          op: opId,
          ...(n.opVersion === undefined ? {} : { opVersion: n.opVersion }),
          params: plain(n.params ?? {}),
          // 静音的节点粘出来还是静音的（以前丢了）
          ...(n.bypass ? { bypass: true } : {}),
          ui: {
            ...n.ui,
            position: {
              x: (n.ui?.position?.x ?? 0) + dx,
              y: (n.ui?.position?.y ?? 0) + dy,
            },
          },
        });
      }

      // 只保留两端都在选区内的边 —— 这就是「复制粘贴保留内部连线」
      const newEdges = payload.edges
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

      if (newNodes.length === 0) return { ...NOTHING_PASTED, idMap, missing, recursive };

      // 只加粘上了的节点用得到的那几份定义
      const used = subgraphsUsedBy(newNodes, subgraphs);
      const addDefs = Object.entries(merge.added).filter(([id]) => Object.hasOwn(used, id));
      transact(newNodes.length === 1 ? '粘贴节点' : `粘贴 ${newNodes.length} 个节点`, (d) => {
        if (addDefs.length > 0) {
          d.subgraphs ??= {};
          for (const [id, def] of addDefs) d.subgraphs[id] = def;
        }
        const lvl = level(d);
        lvl.nodes.push(...newNodes);
        lvl.edges.push(...newEdges);
      });
      const renamed = merge.renamed.filter((r) => Object.hasOwn(used, r.id));
      return { nodeIds: newNodes.map((n) => n.id), idMap, missing, recursive, renamed };
    },

    setBypass(ids, value) {
      if (ids.length === 0 || locked()) return;
      const target = new Set(ids);
      const label = value
        ? ids.length === 1
          ? '静音节点'
          : `静音 ${ids.length} 个节点`
        : ids.length === 1
          ? '取消静音'
          : `取消静音 ${ids.length} 个节点`;
      transact(label, (d) => {
        for (const n of level(d).nodes) {
          if (!target.has(n.id)) continue;
          // 稀疏存储：false 就把键删掉，老图的 diff 不该被默认值污染
          if (value) n.bypass = true;
          else delete n.bypass;
        }
      });
    },

    setCollapsed(ids, value) {
      if (ids.length === 0) return;
      const target = new Set(ids);
      transact(value ? '折叠节点' : '展开节点', (d) => {
        for (const n of level(d).nodes) {
          if (!target.has(n.id)) continue;
          n.ui = { ...n.ui, collapsed: value };
        }
      });
    },

    renameNode(id, title) {
      // null = 回到 manifest 的 label。没变就什么都不做：不记撤销、不把文档标成改过
      const next = title && title.trim() ? title : null;
      const current = level(get().doc).nodes.find((n) => n.id === id);
      if (!current || (current.ui?.title ?? null) === next) return;
      transact('重命名节点', (d) => {
        const node = level(d).nodes.find((n) => n.id === id);
        if (!node) return;
        node.ui = { ...node.ui, title: next };
      });
    },

    reconnectEdge(edgeId, to) {
      if (locked()) return { ok: false, reason: TOPOLOGY_LOCKED };
      const { doc } = get();
      const lvl = level(doc);
      const edge = lvl.edges.find((e) => e.id === edgeId);
      if (!edge) return { ok: false, reason: '连线不存在' };
      // 先把老边摘掉再判：不然「重连到同一个端口」会撞上「输入端口已有连线」
      const without: GraphDoc = {
        ...levelDoc(doc),
        edges: lvl.edges.filter((e) => e.id !== edgeId),
      };
      const verdict = canConnect(ctx(doc), without, edge.from, to);
      if (!verdict.ok) {
        set({ lastRejection: verdict.reason });
        return verdict;
      }
      transact('改接连线', (d) => {
        const target = level(d).edges.find((e) => e.id === edgeId);
        if (target) target.to = { ...to };
      });
      return verdict;
    },

    insertOnEdge(edgeId, nodeId, inPort, outPort) {
      if (locked()) return false;
      const { doc } = get();
      const edge = level(doc).edges.find((e) => e.id === edgeId);
      if (!edge) return false;
      const taken = allIds(doc);
      const a = newLocalId('e', taken);
      taken.add(a);
      const b = newLocalId('e', taken);
      transact('插入到连线中间', (d) => {
        const lvl = level(d);
        lvl.edges = lvl.edges.filter((e) => e.id !== edgeId);
        lvl.edges.push({ id: a, from: { ...edge.from }, to: { node: nodeId, port: inPort } });
        lvl.edges.push({ id: b, from: { node: nodeId, port: outPort }, to: { ...edge.to } });
      });
      return true;
    },

    layoutLoaded(moves) {
      if (moves.length === 0) return;
      const { doc, savedDoc } = get();
      const next = produce(doc, (d) => {
        for (const m of moves) {
          const node = d.nodes.find((n) => n.id === m.id);
          if (node) node.ui = { ...node.ui, position: m.position };
        }
      });
      // 刚打开、与文件一致时：排好的这一份就算「文件里的样子」，标题不带 *、关窗口不问
      const pristine = savedDoc === doc;
      set({ doc: next, ...(pristine ? { savedDoc: next, dirty: false } : {}) });
    },

    applyLayout(moves) {
      if (moves.length === 0) return;
      transact(moves.length === 1 ? '整理布局' : `整理 ${moves.length} 个节点的布局`, (d) => {
        const lvl = level(d);
        for (const m of moves) {
          const node = lvl.nodes.find((n) => n.id === m.id);
          if (node) node.ui = { ...node.ui, position: m.position };
        }
      });
    },

    duplicateNodes(ids, opts) {
      if (ids.length === 0 || locked()) return NOTHING_PASTED;
      const { doc } = get();
      const lvl = level(doc);
      const kept = new Set(ids);
      // 被图参数绑定的参数写成此刻的有效值：副本不带绑定，原来会悄悄回到算子默认值
      const nodes = materializeBindings(
        doc,
        useUiStore.getState().path,
        lvl.nodes.filter((n) => kept.has(n.id)),
        ctx(doc).operatorsById,
        currentOverrides(),
      );
      if (nodes.length === 0) return NOTHING_PASTED;
      const edges = lvl.edges.filter((e) => kept.has(e.from.node) && kept.has(e.to.node));
      const origin = nodes.reduce(
        (acc, n) => ({
          x: Math.min(acc.x, n.ui?.position?.x ?? 0),
          y: Math.min(acc.y, n.ui?.position?.y ?? 0),
        }),
        { x: Infinity, y: Infinity },
      );
      // 偏移一点，否则复制出来的节点完全盖在原件上，用户以为什么都没发生
      const paste = () =>
        get().pasteNodes(
          {
            nodes: JSON.parse(JSON.stringify(nodes)) as typeof nodes,
            edges: JSON.parse(JSON.stringify(edges)) as typeof edges,
          },
          {
            x: (Number.isFinite(origin.x) ? origin.x : 0) + 40,
            y: (Number.isFinite(origin.y) ? origin.y : 0) + 40,
          },
        );
      if (!opts?.keepInputs) return paste();
      const label = nodes.length === 1 ? '复制并保留输入' : `复制 ${nodes.length} 个节点并保留输入`;
      return get().batch(label, () => {
        const made = paste();
        // 从选区外面进来的边：副本也接一条（选区里面的连线 pasteNodes 已经照着复制了）
        for (const e of lvl.edges) {
          const copy = made.idMap.get(e.to.node);
          if (copy && !made.idMap.has(e.from.node))
            get().connect(e.from, { node: copy, port: e.to.port });
        }
        // 在子图里：从子图入口进来的那几条不是边，是 inputs[].to，副本的端口也加进去
        transact(label, (d) => {
          const def = level(d);
          if (def === d) return;
          for (const input of (def as SubgraphDef).inputs ?? []) {
            const extra = (input.to ?? []).flatMap((t) => {
              const copy = made.idMap.get(t.node);
              return copy ? [{ node: copy, port: t.port }] : [];
            });
            if (extra.length > 0) (input.to ??= []).push(...extra);
          }
        });
        return made;
      });
    },
  } satisfies Partial<GraphState>;
}
