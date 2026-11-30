import { current } from 'immer';

import type { MigrationAction, MigrationEdits } from '../../types/execution';
import type { GraphDoc, GraphNode, NodeUi, PortRef } from '../../types/graph';
import type { SliceContext } from './context';
import type { GraphState } from './types';

/** 迁移诊断里的连线改写（ADR-0025），与 bridge 的 GraphDoc::apply_migration 同一套语义：
 *  删边、插节点（摆在被迁移节点的左下方）、加边。id 撞了就加 _2、_3…… */
function applyMigrationEdits(d: GraphDoc, nodeId: string, edits: MigrationEdits): void {
  const same = (a: PortRef, b: PortRef) => a.node === b.node && a.port === b.port;
  d.edges = d.edges.filter(
    (e) => !edits.removeEdges.some((r) => same(e.from, r.from) && same(e.to, r.to)),
  );
  const near = d.nodes.find((n) => n.id === nodeId)?.ui?.position;
  edits.addNodes.forEach((n, k) => {
    if (d.nodes.some((x) => x.id === n.id)) return;
    const ui: NodeUi = {};
    if (near) ui.position = { x: near.x - 220, y: near.y + 140 * (k + 1) };
    if (n.title) ui.title = n.title;
    d.nodes.push({
      id: n.id,
      op: n.op,
      ...(n.opVersion ? { opVersion: n.opVersion } : {}),
      params: { ...n.params },
      ...(Object.keys(ui).length > 0 ? { ui } : {}),
    });
  });
  for (const e of edits.addEdges) {
    const base = e.id ?? 'm';
    let id = base;
    for (let k = 2; d.edges.some((x) => x.id === id); k += 1) id = `${base}_${k}`;
    d.edges.push({ id, from: { ...e.from }, to: { ...e.to } });
  }
}

/** 迁移动作是否改连线：拓扑锁着时这种整条不写回。 */
function migrationTouchesTopology(a: MigrationAction): boolean {
  const e = a.edits;
  return !!e && e.removeEdges.length + e.addNodes.length + e.addEdges.length > 0;
}

export function createMigrationSlice(kit: SliceContext) {
  const { transact, locked } = kit;
  return {
    applyMigrations(all, relayout) {
      // 拓扑锁着：只写回不改连线的（改算子版本、参数）；要改连线的整条留着不写，节点停在老版本
      const actions =
        all.some(migrationTouchesTopology) && locked()
          ? all.filter((a) => !migrationTouchesTopology(a))
          : all;
      if (actions.length === 0) return 0;
      let changed = 0;
      transact(actions.length === 1 ? '迁移 1 个节点' : `迁移 ${actions.length} 个节点`, (d) => {
        const touched = new Set<GraphNode>();
        const apply = (nodes: GraphNode[], action: MigrationAction) => {
          for (const node of nodes) {
            if (node.id !== action.nodeId) continue;
            node.op = action.op;
            node.opVersion = action.opVersion;
            // params 是**完整**对象而不是补丁：改名参数没法用补丁表达
            node.params = { ...action.params };
            touched.add(node);
          }
        };
        for (const action of actions) {
          apply(d.nodes, action);
          for (const def of Object.values(d.subgraphs ?? {})) apply(def.nodes, action);
          // 连线改写只落在顶层（ADR-0025）：与 lyflow migrate --write 同一套语义
          if (action.edits && d.nodes.some((n) => n.id === action.nodeId)) {
            applyMigrationEdits(d, action.nodeId, action.edits);
          }
        }
        changed = touched.size;
        if (relayout && actions.some((a) => (a.edits?.addNodes.length ?? 0) > 0)) {
          for (const m of relayout(current<GraphDoc>(d))) {
            const node = d.nodes.find((n) => n.id === m.id);
            if (node) node.ui = { ...node.ui, position: m.position };
          }
        }
      });
      return changed;
    },
  } satisfies Partial<GraphState>;
}
