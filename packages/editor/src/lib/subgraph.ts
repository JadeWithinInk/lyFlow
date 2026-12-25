// 子图在前端的三件事（ADR-0010）：把定义合成成 OperatorDesc 让节点画得出来、
// 按当前路径取出该渲染的那一层、以及合成/解散两个 change 动作。

import { graphParamBoundTo, joinBind, splitBind } from './graphParams';
import { newLocalId } from './ids';
import { valueEquals } from './params';
import { ANY, findPort, inferAnyTypes, type GraphContext } from './typecheck';
import type { OperatorDesc, Param, Port } from '../types/manifest';
import {
  LIBRARY_OP_PREFIX,
  subgraphIdOf,
  SUBGRAPH_OP_PREFIX,
  type GraphDoc,
  type GraphEdge,
  type GraphLevel,
  type GraphNode,
  type PortRef,
  type SubgraphDef,
  type SubInput,
  type SubOutput,
  type SubParam,
  type SubParamBind,
} from '../types/graph';

/** 当前所在的子图栈。nodeId 用来拼事件路径，subgraphId 用来在 doc 里取定义。 */
export interface PathSegment {
  nodeId: string;
  subgraphId: string;
}

export type SubPath = readonly PathSegment[];

/** 事件里的路径前缀（F2）。顶层是空串。 */
export function pathPrefix(path: SubPath): string {
  return path.length === 0 ? '' : path.map((p) => p.nodeId).join('/') + '/';
}

/** 某个本层节点在事件里的完整 id。 */
export function fullId(path: SubPath, localId: string): string {
  return pathPrefix(path) + localId;
}

/** 事件 id → 本层的哪个节点。不属于当前层级时返回 null。 */
export function localIdOf(path: SubPath, eventId: string): string | null {
  const prefix = pathPrefix(path);
  if (!eventId.startsWith(prefix)) return null;
  const rest = eventId.slice(prefix.length);
  if (!rest) return null;
  const slash = rest.indexOf('/');
  return slash < 0 ? rest : rest.slice(0, slash);
}

/** 当前层级的 nodes/edges。路径失效（子图被删了）时退回顶层。 */
export function levelOf(doc: GraphDoc, path: SubPath): GraphLevel {
  const last = path[path.length - 1];
  if (!last) return doc;
  const def = doc.subgraphs?.[last.subgraphId];
  return def ?? doc;
}

/** 节点数组的 id → 节点索引，按数组的身份缓存：一帧里几百个组件各问各的，只建一次。
 *  拖着几百个节点时每一帧 doc 都是新的，在 selector / 渲染里逐个 `nodes.find` 就是平方级。 */
const nodeIndexCache = new WeakMap<readonly GraphNode[], ReadonlyMap<string, GraphNode>>();

export function nodeIndex(nodes: readonly GraphNode[]): ReadonlyMap<string, GraphNode> {
  let index = nodeIndexCache.get(nodes);
  if (!index) {
    index = new Map(nodes.map((n) => [n.id, n]));
    nodeIndexCache.set(nodes, index);
  }
  return index;
}

/** 事件里的完整 id（「子图节点/…/节点」）→ 要打开到哪一层、选中那一层的哪个节点。
 *  诊断抽屉与子图节点上的错误文字点进去时用：错误挂在路径 id 上（ADR-0010），顶层只看得到「这个子图红了」。
 *  库算子的内部进不去（定义在库文件里，只读）：停在库算子节点本身。路径对不上图（节点被删了）时返回 null。 */
export function locateEventNode(
  doc: GraphDoc,
  eventId: string,
): { path: PathSegment[]; localId: string } | null {
  const parts = eventId.split('/');
  const path: PathSegment[] = [];
  let level: GraphLevel = doc;
  for (let i = 0; i < parts.length; i += 1) {
    const node = level.nodes.find((n) => n.id === parts[i]);
    if (!node) return null;
    if (i === parts.length - 1) return { path, localId: node.id };
    const subgraphId = subgraphIdOf(node.op);
    const def = subgraphId ? doc.subgraphs?.[subgraphId] : undefined;
    if (!subgraphId || !def) return { path, localId: node.id };
    path.push({ nodeId: node.id, subgraphId });
    level = def;
  }
  return null;
}

/** 节点在界面上叫什么：起过标题用标题，子图节点用子图的名字，其余用算子名。 */
export function nodeTitle(
  doc: GraphDoc,
  node: GraphNode,
  ops: ReadonlyMap<string, OperatorDesc>,
): string {
  const sub = subgraphIdOf(node.op);
  return (
    node.ui?.title ??
    (sub ? doc.subgraphs?.[sub]?.name : undefined) ??
    ops.get(node.op)?.label ??
    node.id
  );
}

/** 事件 id 指着的节点：一层层的名字（最后一个是它自己）与 locateEventNode 的结果。
 *  exact = 落到的就是它本身；停在库算子身上时为 false（那时参数红框不该标，参数是库算子内部节点的）。 */
export function describeEventNode(
  doc: GraphDoc,
  ops: ReadonlyMap<string, OperatorDesc>,
  eventId: string,
): { names: string[]; reveal: { path: PathSegment[]; localId: string; exact: boolean } | null } {
  const at = locateEventNode(doc, eventId);
  if (!at) return { names: [eventId], reveal: null };
  const names = at.path.map((seg, k) => {
    const host = levelOf(doc, at.path.slice(0, k)).nodes.find((n) => n.id === seg.nodeId);
    return host ? nodeTitle(doc, host, ops) : seg.nodeId;
  });
  const node = levelOf(doc, at.path).nodes.find((n) => n.id === at.localId);
  names.push(node ? nodeTitle(doc, node, ops) : at.localId);
  return { names, reveal: { ...at, exact: fullId(at.path, at.localId) === eventId } };
}

/** 路径还指得到东西吗。删掉子图节点之后要靠它把用户弹回上一层。 */
export function pathIsValid(doc: GraphDoc, path: SubPath): boolean {
  let level: GraphLevel = doc;
  for (const seg of path) {
    const node = level.nodes.find((n) => n.id === seg.nodeId);
    const def = doc.subgraphs?.[seg.subgraphId];
    if (!node || !def || subgraphIdOf(node.op) !== seg.subgraphId) return false;
    level = def;
  }
  return true;
}

// ------------------------------------------------- 子图定义 → OperatorDesc

const NO_PARAMS: Param[] = [];

/** 与 C++ 的 synthesizeOperator 同构：端口与参数来自 inputs/outputs/params。 */
function synthesizeOperator(subgraphId: string, def: SubgraphDef): OperatorDesc {
  const inputs: Port[] = (def.inputs ?? []).map((i) => ({
    name: i.name,
    type: i.type,
    label: i.label ?? i.name,
    doc: i.doc ?? '',
    required: (i.to?.length ?? 0) > 0,
  }));
  const outputs: Port[] = (def.outputs ?? []).map((o) => ({
    name: o.name,
    type: o.type,
    label: o.label ?? o.name,
    doc: o.doc ?? '',
  }));
  const params: Param[] = (def.params ?? []).map((p) => {
    const { binds: _binds, ...rest } = p;
    return rest;
  });
  return {
    id: SUBGRAPH_OP_PREFIX + subgraphId,
    version: def.version ?? '1.0.0',
    label: def.name || subgraphId,
    category: def.category || 'Subgraph',
    keywords: def.keywords ?? [],
    doc: def.doc ?? '',
    inputs,
    outputs,
    params: params.length > 0 ? params : NO_PARAMS,
    capabilities: { cancellable: false, previewable: false, deterministic: true },
  };
}

const augmentCache = new WeakMap<object, WeakMap<object, ReadonlyMap<string, OperatorDesc>>>();

/** manifest 的算子表 + 本文档里的 `sub:` 合成项。按对象身份缓存，doc 不变就不重建。 */
export function augmentOperators(
  base: ReadonlyMap<string, OperatorDesc>,
  subgraphs: GraphDoc['subgraphs'],
): ReadonlyMap<string, OperatorDesc> {
  if (!subgraphs || Object.keys(subgraphs).length === 0) return base;
  let perBase = augmentCache.get(base);
  if (!perBase) {
    perBase = new WeakMap();
    augmentCache.set(base, perBase);
  }
  const hit = perBase.get(subgraphs);
  if (hit) return hit;
  const merged = new Map(base);
  for (const [id, def] of Object.entries(subgraphs)) {
    merged.set(SUBGRAPH_OP_PREFIX + id, synthesizeOperator(id, def));
  }
  perBase.set(subgraphs, merged);
  return merged;
}

// ------------------------------------------------------------ 合成 / 解散

interface Boundary {
  inputs: { name: string; type: string; to: PortRef[]; from: PortRef }[];
  outputs: { name: string; type: string; from: PortRef; to: PortRef[] }[];
}

function uniqueName(taken: Set<string>, base: string): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let i = 2; ; i += 1) {
    const candidate = `${base}_${i}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** 跨边界的边 → 子图的输入/输出端口。名字取内部端口名，冲突加后缀。 */
function boundaryOf(
  ctx: GraphContext,
  level: GraphLevel,
  doc: GraphDoc,
  picked: ReadonlySet<string>,
): Boundary {
  const anyTypes = inferAnyTypes(ctx, { ...doc, nodes: level.nodes, edges: level.edges });
  const typeOf = (ref: PortRef, side: 'input' | 'output'): string => {
    const node = level.nodes.find((n) => n.id === ref.node);
    const op = node ? ctx.operatorsById.get(node.op) : undefined;
    const port = findPort(op, ref.port, side);
    if (!port) return ANY;
    return port.type === ANY ? (anyTypes.get(ref.node) ?? ANY) : port.type;
  };

  const inputNames = new Set<string>();
  const outputNames = new Set<string>();
  const inputs: Boundary['inputs'] = [];
  const outputs: Boundary['outputs'] = [];

  for (const edge of level.edges) {
    const fromIn = picked.has(edge.from.node);
    const toIn = picked.has(edge.to.node);
    if (fromIn === toIn) continue;
    if (!fromIn && toIn) {
      // 外面进来：同一个外部端口喂进来的几条边合并成一个输入（schema 的 to 是数组）
      const same = inputs.find(
        (i) => i.from.node === edge.from.node && i.from.port === edge.from.port,
      );
      if (same) {
        same.to.push({ ...edge.to });
        continue;
      }
      inputs.push({
        name: uniqueName(inputNames, edge.to.port),
        type: typeOf(edge.to, 'input'),
        to: [{ ...edge.to }],
        from: { ...edge.from },
      });
    } else {
      const same = outputs.find(
        (o) => o.from.node === edge.from.node && o.from.port === edge.from.port,
      );
      if (same) {
        same.to.push({ ...edge.to });
        continue;
      }
      outputs.push({
        name: uniqueName(outputNames, edge.from.port),
        type: typeOf(edge.from, 'output'),
        from: { ...edge.from },
        to: [{ ...edge.to }],
      });
    }
  }
  return { inputs, outputs };
}

/** 改写一份子图定义里指着内部节点的引用：入口的落点、外参的绑定一条换成 0..n 条，出口一条换一条。
 *  合成、解散、删节点都会让内部节点换 id 或消失，漏改哪一种整张图都展不开。 */
export function remapDefRefs(
  def: SubgraphDef,
  to: {
    input?: (ref: PortRef, input: SubInput) => PortRef[];
    output?: (ref: PortRef, output: SubOutput) => PortRef;
    param?: (bind: SubParamBind, param: SubParam) => SubParamBind[];
  },
): void {
  const { input, output, param } = to;
  if (input) for (const i of def.inputs ?? []) i.to &&= i.to.flatMap((t) => input(t, i));
  if (output) for (const o of def.outputs ?? []) o.from = output(o.from, o);
  if (param) for (const p of def.params ?? []) p.binds = p.binds.flatMap((b) => param(b, p));
}

/** 删掉这一层的这些节点会不会让子图的出口悬空：会就返回原因，null = 能删。出口悬空的子图展不开，
 *  连出口一起删又会断开每个实例外面的线。 */
export function deleteBlocked(
  ctx: GraphContext,
  doc: GraphDoc,
  path: SubPath,
  ids: readonly string[],
): string | null {
  const def = doc.subgraphs?.[levelKeyOf(path)];
  for (const { name, from } of def?.outputs ?? []) {
    const node = ids.includes(from.node) ? def?.nodes.find((n) => n.id === from.node) : undefined;
    if (node)
      return `子图输出 ${name} 接的是 ${nodeTitle(doc, node, ctx.operatorsById)} 的 ${from.port}，删掉它这个输出就断了：把它换成别的算子，或先解散子图再删`;
  }
  return null;
}

export interface ComposeResult {
  subgraphId: string;
  nodeId: string;
}

/** 把选中的节点收成一个子图。就地改 draft，返回新节点与子图的 id。 */
export function composeSubgraph(
  ctx: GraphContext,
  doc: GraphDoc,
  path: SubPath,
  ids: readonly string[],
  taken: Set<string>,
): ComposeResult | null {
  const level = levelOf(doc, path);
  const picked = new Set(ids.filter((id) => level.nodes.some((n) => n.id === id)));
  if (picked.size === 0) return null;

  const boundary = boundaryOf(ctx, level, doc, picked);
  const inner = level.nodes.filter((n) => picked.has(n.id));
  const innerEdges = level.edges.filter((e) => picked.has(e.from.node) && picked.has(e.to.node));

  const subgraphId = newLocalId('sg', new Set(Object.keys(doc.subgraphs ?? {})));
  const nodeId = newLocalId('n', taken);
  taken.add(nodeId);

  // 落点取选区的中心，不然新节点会跑到原点去
  let x = 0;
  let y = 0;
  for (const n of inner) {
    x += n.ui?.position?.x ?? 0;
    y += n.ui?.position?.y ?? 0;
  }
  const position = { x: Math.round(x / inner.length), y: Math.round(y / inner.length) };

  const inputs: SubInput[] = boundary.inputs.map((i) => ({ name: i.name, type: i.type, to: i.to }));
  const outputs: SubOutput[] = boundary.outputs.map((o) => ({
    name: o.name,
    type: o.type,
    from: o.from,
  }));
  const params: SubParam[] = [];
  const def: SubgraphDef = {
    name: `子图 ${Object.keys(doc.subgraphs ?? {}).length + 1}`,
    nodes: inner.map((n) => JSON.parse(JSON.stringify(n)) as GraphNode),
    edges: innerEdges.map((e) => JSON.parse(JSON.stringify(e)) as GraphEdge),
    inputs,
    outputs,
    params,
  };
  const freshName = (list: readonly { name: string }[], base: string) =>
    uniqueName(new Set(list.map((x) => x.name)), base);

  // 被收进去的节点上有参数由外面提供（顶层是图参数，子图里是所在子图的外参）：在新子图里把它提升成外参，
  // 绑定改指到新的实例上 —— 与「在子图里纳入配方」走出来的是同一种形状（K2），外面的值照样管着它。
  // 不改的话 bind 指着一个已经不在这一层的节点，存下来就是坏图
  const lift = (
    target: SubParamBind,
    from: { type?: Param['type'] | undefined; default: unknown },
  ): SubParamBind => {
    const node = inner.find((n) => n.id === target.node);
    const decl = node
      ? ctx.operatorsById.get(node.op)?.params.find((p) => p.name === target.param)
      : undefined;
    const name = freshName(params, target.param);
    const copy = JSON.parse(
      JSON.stringify(decl ?? { type: from.type ?? 'float' }),
    ) as Partial<Param>;
    delete copy.roiBackdrop;
    params.push({
      ...(copy as Param),
      name,
      default: JSON.parse(JSON.stringify(from.default)) as unknown,
      binds: [{ node: target.node, param: target.param }],
    });
    return { node: nodeId, param: name };
  };
  const outer = doc.subgraphs?.[levelKeyOf(path)];
  if (!outer) {
    for (const gp of Object.values(doc.params ?? {})) {
      gp.binds = gp.binds.map((bind) => {
        const target = splitBind(bind);
        if (!target || !picked.has(target.node)) return bind;
        const at = lift(target, gp);
        return joinBind(at.node, at.param);
      });
    }
  } else {
    // 所在子图的入口、出口接在被收进去的节点上：那几条不是边，boundaryOf 看不到，在新子图上补开端口
    const opened = new Map<string, PortRef[]>();
    remapDefRefs(outer, {
      input: (t, input) => {
        if (!picked.has(t.node)) return [t];
        const same = opened.get(input.name);
        if (same) {
          same.push({ ...t });
          return [];
        }
        const name = freshName(inputs, t.port);
        const to = [{ ...t }];
        opened.set(input.name, to);
        inputs.push({ name, type: input.type, to });
        return [{ node: nodeId, port: name }];
      },
      output: (from, output) => {
        if (!picked.has(from.node)) return from;
        const same = outputs.find((o) => o.from.node === from.node && o.from.port === from.port);
        const name = same?.name ?? freshName(outputs, from.port);
        if (!same) outputs.push({ name, type: output.type, from: { ...from } });
        return { node: nodeId, port: name };
      },
      param: (b, p) => [picked.has(b.node) ? lift(b, p) : b],
    });
  }

  doc.subgraphs = { ...(doc.subgraphs ?? {}), [subgraphId]: def };

  const newEdges: GraphEdge[] = [];
  for (const i of boundary.inputs) {
    const id = newLocalId('e', taken);
    taken.add(id);
    newEdges.push({ id, from: { ...i.from }, to: { node: nodeId, port: i.name } });
  }
  for (const o of boundary.outputs) {
    for (const t of o.to) {
      const id = newLocalId('e', taken);
      taken.add(id);
      newEdges.push({ id, from: { node: nodeId, port: o.name }, to: { ...t } });
    }
  }

  const host = levelOf(doc, path);
  host.nodes = host.nodes.filter((n) => !picked.has(n.id));
  host.edges = host.edges.filter((e) => !picked.has(e.from.node) && !picked.has(e.to.node));
  host.nodes.push({
    id: nodeId,
    op: SUBGRAPH_OP_PREFIX + subgraphId,
    opVersion: def.version ?? '1.0.0',
    params: {},
    ui: { position },
  });
  host.edges.push(...newEdges);
  return { subgraphId, nodeId };
}

/** 库算子「展开为内联子图」（docs/library-inline-plan.md）：库定义（core 给的，形状同 `doc.subgraphs.<id>`）
 *  以新 id 写进 doc，节点从 `lib.<id>` 换成 `sub:<新 id>`。节点 id、参数、连线原样不动 —— 子图的
 *  外参与端口就是库算子的参数与端口，展开前后 compile 出同一张平图（ADR-0010）。只展开一层：
 *  定义里还是 `lib.*` 的节点保持库算子。改的是传进来的 doc（store 在 immer draft 上调）。
 *  返回新子图的 id；节点不存在、不是库算子时返回 null、doc 不动。 */
export function inlineLibraryNode(
  doc: GraphDoc,
  path: SubPath,
  nodeId: string,
  def: SubgraphDef,
): string | null {
  const node = levelOf(doc, path).nodes.find((n) => n.id === nodeId);
  if (!node || !node.op.startsWith(LIBRARY_OP_PREFIX)) return null;
  const subgraphId = newLocalId('sg', new Set(Object.keys(doc.subgraphs ?? {})));
  const copy = JSON.parse(JSON.stringify(def)) as SubgraphDef & { id?: unknown };
  delete copy.id;
  copy.name = copy.name ?? node.op.slice(LIBRARY_OP_PREFIX.length);
  doc.subgraphs = { ...(doc.subgraphs ?? {}), [subgraphId]: copy };
  node.op = SUBGRAPH_OP_PREFIX + subgraphId;
  // 库算子的版本号属于库文件；内联之后与库文件脱钩，版本随定义（copy.version）走
  delete node.opVersion;
  return subgraphId;
}

/** 解散：把子图内容内联回本层。返回内联出来的节点 id。 */
export function dissolveSubgraph(
  doc: GraphDoc,
  path: SubPath,
  nodeId: string,
  taken: Set<string>,
): string[] {
  const level = levelOf(doc, path);
  const host = level.nodes.find((n) => n.id === nodeId);
  const subgraphId = host ? subgraphIdOf(host.op) : null;
  const def = subgraphId ? doc.subgraphs?.[subgraphId] : undefined;
  if (!host || !def || !subgraphId) return [];

  // 内部 id 在本层可能已经被占，统一重新分配
  const rename = new Map<string, string>();
  for (const n of def.nodes) {
    const id = newLocalId('n', taken);
    taken.add(id);
    rename.set(n.id, id);
  }

  const params = host.params ?? {};
  const inlined: GraphNode[] = def.nodes.map((n) => {
    const copy = JSON.parse(JSON.stringify(n)) as GraphNode;
    copy.id = rename.get(n.id)!;
    // 静音子图 = 静音它里面的每个节点（ADR-0010），内联出来的照样静音
    if (host.bypass) copy.bypass = true;
    const base = host.ui?.position ?? { x: 0, y: 0 };
    copy.ui = {
      ...copy.ui,
      position: {
        x: base.x + (copy.ui?.position?.x ?? 0),
        y: base.y + (copy.ui?.position?.y ?? 0),
      },
    };
    return copy;
  });
  const inlinedAt = (innerId: string) => inlined.find((n) => n.id === rename.get(innerId));
  // 提升参数在解散时要落回内参，否则外面调过的值会凭空消失
  for (const p of def.params ?? []) {
    // 这个外参在顶层实例上绑着图参数（纳入配方）：绑定改指到内联出来的内参上，图参数的值照样
    // 管着它们；不改的话 bind 指着一个已经不存在的节点，内参上写的显式值又会撞 param_conflict
    const graphParam = path.length === 0 ? graphParamBoundTo(doc, nodeId, p.name) : undefined;
    const gp = graphParam ? doc.params?.[graphParam] : undefined;
    if (gp) {
      const moved = (p.binds ?? [])
        .filter((b) => rename.has(b.node))
        .map((b) => joinBind(rename.get(b.node)!, b.param));
      gp.binds = [...gp.binds.filter((b) => b !== joinBind(nodeId, p.name)), ...moved];
      // 提升之前内参上写着的值还留在定义里，内联出来就成了与图参数并存的显式值
      for (const bind of p.binds) delete inlinedAt(bind.node)?.params?.[bind.param];
      continue;
    }
    const value = params[p.name] ?? p.default;
    for (const bind of p.binds ?? []) {
      const target = inlinedAt(bind.node);
      if (target) target.params = { ...(target.params ?? {}), [bind.param]: value };
    }
  }
  const outer = doc.subgraphs?.[levelKeyOf(path)];
  if (outer) {
    remapDefRefs(outer, {
      input: (t) =>
        t.node === nodeId
          ? (def.inputs?.find((i) => i.name === t.port)?.to ?? []).map((r) => ({
              node: rename.get(r.node)!,
              port: r.port,
            }))
          : [t],
      output: (from) => {
        const src =
          from.node === nodeId ? def.outputs?.find((o) => o.name === from.port)?.from : undefined;
        return src ? { node: rename.get(src.node)!, port: src.port } : from;
      },
      param: (b) =>
        b.node === nodeId
          ? (def.params?.find((p) => p.name === b.param)?.binds ?? []).map((r) => ({
              node: rename.get(r.node)!,
              param: r.param,
            }))
          : [b],
    });
  }

  const newEdges: GraphEdge[] = [];
  for (const e of def.edges) {
    const id = newLocalId('e', taken);
    taken.add(id);
    newEdges.push({
      id,
      from: { node: rename.get(e.from.node)!, port: e.from.port },
      to: { node: rename.get(e.to.node)!, port: e.to.port },
    });
  }

  for (const edge of level.edges) {
    if (edge.to.node === nodeId) {
      const port = def.inputs?.find((i) => i.name === edge.to.port);
      for (const t of port?.to ?? []) {
        const id = newLocalId('e', taken);
        taken.add(id);
        newEdges.push({
          id,
          from: { ...edge.from },
          to: { node: rename.get(t.node)!, port: t.port },
        });
      }
    } else if (edge.from.node === nodeId) {
      const port = def.outputs?.find((o) => o.name === edge.from.port);
      if (!port) continue;
      const id = newLocalId('e', taken);
      taken.add(id);
      newEdges.push({
        id,
        from: { node: rename.get(port.from.node)!, port: port.from.port },
        to: { ...edge.to },
      });
    }
  }

  level.nodes = level.nodes.filter((n) => n.id !== nodeId);
  level.edges = level.edges.filter((e) => e.from.node !== nodeId && e.to.node !== nodeId);
  level.nodes.push(...inlined);
  level.edges.push(...newEdges);

  // 没人再引用这份定义就把它删掉，免得文件里堆一堆用不上的子图
  if (!isSubgraphUsed(doc, subgraphId)) {
    const rest = { ...(doc.subgraphs ?? {}) };
    delete rest[subgraphId];
    doc.subgraphs = rest;
  }
  return inlined.map((n) => n.id);
}

/** 某个节点的某个输出端口，最终由哪个**展开后**的节点产出（F2）。
 *  库算子解不开（定义在文件里），返回 null。 */
export function resolveOutput(
  doc: GraphDoc,
  path: SubPath,
  localId: string,
  port: string,
): { nodeId: string; port: string } | null {
  // `<port>.<field>`（Bundle 的一个字段，m8-plan L3）：端口名里不会有点，先把字段拆下来，
  // 按端口走完子图边界再接回去 —— 子图对外输出只认端口名。
  const dot = port.indexOf('.');
  const field = dot < 0 ? '' : port.slice(dot);
  let prefix = pathPrefix(path);
  let level = levelOf(doc, path);
  let node = level.nodes.find((n) => n.id === localId);
  let cursor = { id: localId, port: dot < 0 ? port : port.slice(0, dot) };
  for (let depth = 0; depth < 32; depth += 1) {
    if (!node) return null;
    const subgraphId = subgraphIdOf(node.op);
    if (!subgraphId) return { nodeId: prefix + cursor.id, port: cursor.port + field };
    const def = doc.subgraphs?.[subgraphId];
    const out = def?.outputs?.find((o) => o.name === cursor.port);
    if (!def || !out) return null;
    prefix = `${prefix}${cursor.id}/`;
    level = def;
    cursor = { id: out.from.node, port: out.from.port };
    node = def.nodes.find((n) => n.id === cursor.id);
  }
  return null;
}

function isSubgraphUsed(doc: GraphDoc, subgraphId: string): boolean {
  const op = SUBGRAPH_OP_PREFIX + subgraphId;
  if (doc.nodes.some((n) => n.op === op)) return true;
  for (const def of Object.values(doc.subgraphs ?? {})) {
    if (def.nodes.some((n) => n.op === op)) return true;
  }
  return false;
}

/** 内参有没有被提升过。提升过的在内部显示成只读并标注来源。 */
export function promotedBy(
  def: SubgraphDef | undefined,
  nodeId: string,
  param: string,
): SubParam | undefined {
  return def?.params?.find((p) => p.binds?.some((b) => b.node === nodeId && b.param === param));
}

/** 一个层级的钥匙：顶层是 ""，子图定义是定义 id（同一个定义的几个实例共用它）。 */
export function levelKeyOf(path: SubPath): string {
  return path.length === 0 ? '' : path[path.length - 1]!.subgraphId;
}

/** 按层改写图级输出（路径 id 指着的节点）。删节点、合成、解散都会让路径 id 失效：存下来 bridge 报「指向不存在的节点」，
 *  F5、Ctrl+S 都过不去。路径逐段走：落在 levelKey 那一层的那一段交给 fn —— 返回新的 { node, port }、null（删掉这个输出）、
 *  或 undefined（不动）。fn 看的是 before（改之前的那份）；改的是 doc（store 在 draft 上调）。返回删掉的输出名。 */
export function remapGraphOutputs(
  doc: GraphDoc,
  before: GraphDoc,
  levelKey: string,
  fn: (
    segs: string[],
    k: number,
    port: string,
  ) => { node: string; port: string } | null | undefined,
): string[] {
  const dropped: string[] = [];
  if (!doc.outputs) return dropped;
  for (const [name, out] of Object.entries(before.outputs ?? {})) {
    const segs = out.node.split('/');
    let level: GraphLevel | undefined = before;
    let key = '';
    for (let k = 0; k < segs.length && level; k += 1) {
      if (key === levelKey) {
        const next = fn(segs, k, out.port);
        if (next === null) {
          delete doc.outputs[name];
          dropped.push(name);
          break;
        }
        if (next) {
          doc.outputs[name] = { ...doc.outputs[name], node: next.node, port: next.port };
          break;
        }
      }
      const node: GraphNode | undefined = level.nodes.find((n) => n.id === segs[k]);
      const sid: string | null = node ? subgraphIdOf(node.op) : null;
      level = sid ? before.subgraphs?.[sid] : undefined;
      key = sid ?? '';
    }
  }
  return dropped;
}

// ------------------------------------------------- 复制粘贴带着的子图定义

/** 这些节点用到的子图定义，连同定义里面再用到的。复制节点时一起带走：粘进另一张图里 sub: 节点才认得出来。 */
export function subgraphsUsedBy(
  nodes: readonly GraphNode[],
  subgraphs: GraphDoc['subgraphs'],
): Record<string, SubgraphDef> {
  const out: Record<string, SubgraphDef> = {};
  const visit = (list: readonly GraphNode[]): void => {
    for (const node of list) {
      const id = subgraphIdOf(node.op);
      const def = id !== null ? subgraphs?.[id] : undefined;
      if (id === null || !def || Object.hasOwn(out, id)) continue;
      out[id] = def;
      visit(def.nodes);
    }
  };
  visit(nodes);
  return out;
}

/** 从 from 这份定义往里走（含它自己）碰得到 targets 里的哪一个吗。粘贴时防「子图放进它自己里面」。 */
export function subgraphReaches(
  subgraphs: GraphDoc['subgraphs'],
  from: string,
  targets: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  const walk = (id: string): boolean => {
    if (targets.has(id)) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (subgraphs?.[id]?.nodes ?? []).some((n) => {
      const sub = subgraphIdOf(n.op);
      return sub !== null && walk(sub);
    });
  };
  return walk(from);
}

interface SubgraphMerge {
  /** 剪贴板里的子图 id → 粘进来之后用的 id。 */
  ids: Map<string, string>;
  /** 要加进 doc.subgraphs 的定义（里面的 sub: 已按 ids 改好）。 */
  added: Record<string, SubgraphDef>;
  /** 这张图里有同 id、内容不同的定义：粘进来的那份另起了 id（id）与名字（from → to）。 */
  renamed: { id: string; from: string; to: string }[];
}

/** 两份定义算不算同一份：节点的摆放、标题这些 ui 不算（复制之后在子图里挪了挪节点，不该粘出第二份）。 */
function sameDefinition(a: SubgraphDef, b: SubgraphDef): boolean {
  const plain = (d: SubgraphDef): unknown =>
    JSON.parse(JSON.stringify({ ...d, nodes: d.nodes.map((n) => ({ ...n, ui: undefined })) }));
  return valueEquals(plain(a), plain(b));
}

function suffixedLabel(taken: Set<string>, base: string): string {
  for (let i = 2; ; i += 1) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/** 剪贴板带来的子图定义怎么并进这张图：同 id 同内容的就用这张图里的；同 id 不同内容的另起一个 id、名字加个号；
 *  这张图里没有的照原 id 加进来。「同内容」也看它里面用到的子图：里面那一份另起了，外面这份也得另起。 */
export function mergeSubgraphs(
  existing: GraphDoc['subgraphs'],
  incoming: Readonly<Record<string, SubgraphDef>>,
): SubgraphMerge {
  const have = existing ?? {};
  const differs = new Set(
    Object.keys(incoming).filter(
      (id) => Object.hasOwn(have, id) && !sameDefinition(have[id]!, incoming[id]!),
    ),
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, def] of Object.entries(incoming)) {
      if (differs.has(id) || !Object.hasOwn(have, id)) continue;
      const inner = def.nodes.some((n) => {
        const sub = subgraphIdOf(n.op);
        return sub !== null && differs.has(sub);
      });
      if (inner) {
        differs.add(id);
        grew = true;
      }
    }
  }
  const takenIds = new Set([...Object.keys(have), ...Object.keys(incoming)]);
  const takenNames = new Set(Object.values(have).flatMap((d) => (d.name ? [d.name] : [])));
  const ids = new Map<string, string>();
  for (const id of Object.keys(incoming))
    ids.set(id, differs.has(id) ? uniqueName(takenIds, id) : id);
  const added: Record<string, SubgraphDef> = {};
  const renamed: SubgraphMerge['renamed'] = [];
  for (const [id, def] of Object.entries(incoming)) {
    const to = ids.get(id)!;
    if (Object.hasOwn(have, to)) continue; // 用这张图里的那一份
    const copy = structuredClone(def);
    for (const n of copy.nodes) {
      const sub = subgraphIdOf(n.op);
      const mapped = sub !== null ? ids.get(sub) : undefined;
      if (mapped !== undefined) n.op = SUBGRAPH_OP_PREFIX + mapped;
    }
    if (to !== id) {
      const from = def.name ?? id;
      copy.name = suffixedLabel(takenNames, from);
      renamed.push({ id: to, from, to: copy.name });
    }
    added[to] = copy;
  }
  return { ids, added, renamed };
}
