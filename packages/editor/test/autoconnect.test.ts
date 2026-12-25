// m8-plan L13 / L14：按类型自动连线与带自动连线的片段插入。纯逻辑，不开浏览器 ——
// 画布上的拖入在 scripts/e2e/measure-build.mjs 里走真实鼠标。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { healPlan, planAutoConnect } from '../src/lib/autoconnect.ts';
import { cloneNodesAt, originOf } from '../src/lib/cloneNodes.ts';
import { pasteNotice } from '../src/lib/editActions.ts';
import { addNodeWithAutoConnect } from '../src/lib/insert.ts';
import { decodeNodeClipboard, encodeNodeClipboard } from '../src/lib/nodeClipboard.ts';
import { subgraphsUsedBy } from '../src/lib/subgraph.ts';
import { onCommitted, useGraphStore, type CommittedChange } from '../src/store/graph.ts';
import { useManifestStore } from '../src/store/manifest.ts';
import { useUiStore } from '../src/store/ui.ts';
import type { GraphDoc, GraphEdge, GraphNode, SubgraphDef } from '../src/types/graph.ts';
import type {
  OperatorDesc,
  OperatorManifestBundle,
  Param,
  Port,
  SnippetDesc,
} from '../src/types/manifest.ts';

const port = (name: string, type: string, extra: Partial<Port> = {}): Port => ({
  name,
  type,
  ...extra,
});
const op = (id: string, inputs: Port[], outputs: Port[]): OperatorDesc => ({
  id,
  version: '1.0.0',
  label: id,
  category: 't',
  inputs,
  outputs,
  params: [],
});

// gap 积木算子的端口形状，缩到这几条测试要的那些
const bundle: OperatorManifestBundle = {
  schemaVersion: 1,
  types: [
    { name: 'PointCloud', color: '#1' },
    { name: 'Box2D', color: '#2' },
    { name: 'Line2D', color: '#3' },
    { name: 'Measurement', color: '#4' },
    { name: 'Any', color: '#5' },
    { name: 'Bundle', color: '#6' },
  ],
  bundles: [
    { kind: 't.Scan', fields: [{ name: 'merged', type: 'PointCloud' }] },
    { kind: 't.Rois', fields: [{ name: 'datum', type: 'Box2D' }] },
  ],
  operators: [
    op(
      't.read',
      [port('primary', 'PointCloud', { required: false })],
      [port('scan', 'Bundle<t.Scan>')],
    ),
    op(
      't.locate',
      [port('scan', 'Bundle<t.Scan>')],
      [port('rois', 'Bundle<t.Rois>'), port('scan', 'Bundle<t.Scan>')],
    ),
    op(
      't.line',
      [
        port('scan', 'Bundle<t.Scan>'),
        port('rois', 'Bundle<t.Rois>'),
        port('refLine', 'Line2D', { required: false }),
      ],
      [port('line', 'Line2D')],
    ),
    op('t.flush', [port('baseLine', 'Line2D')], [port('value', 'Measurement')]),
    op('t.judge', [port('value', 'Measurement')], [port('value', 'Measurement')]),
    op('t.reroute', [port('in', 'Any')], [port('out', 'Any')]),
  ],
};

function reset() {
  useManifestStore.getState().replaceBundle(structuredClone(bundle), 0);
  useGraphStore.getState().newDoc();
  useUiStore.getState().clearAutoHint();
}

function ctx() {
  const m = useManifestStore.getState();
  return { operatorsById: m.operatorsById, typesByName: m.typesByName };
}

const doc = () => useGraphStore.getState().doc;
const decode = (text: string) =>
  decodeNodeClipboard(text, useManifestStore.getState().operatorsById);
const edgesInto = (node: string) => doc().edges.filter((e) => e.to.node === node);

async function verifyCases(cases: [string, () => void | Promise<void>, boolean?][]) {
  for (const [name, verify, fresh = true] of cases) {
    if (fresh) reset();
    try {
      await verify();
    } catch (error) {
      if (error instanceof Error) error.message = `${name}：${error.message}`;
      throw error;
    }
  }
}

test('自动连线候选契约：唯一/歧义、下游支配、Any类型和可选端口', () => {
  const cases = [
    { name: '唯一候选', sources: ['t.read'], target: 't.locate', wired: 1, ambiguous: 0 },
    { name: '两个候选', sources: ['t.read', 't.read'], target: 't.locate', wired: 0, ambiguous: 1 },
    {
      name: '下游同类型输出取代上游',
      sources: ['t.read', 't.locate'],
      target: 't.line',
      wired: 2,
      ambiguous: 0,
    },
    { name: '未推导的Any输出', sources: ['t.reroute'], target: 't.flush', wired: 0, ambiguous: 0 },
  ];
  for (const { name, sources, target, wired, ambiguous } of cases) {
    reset();
    const g = () => useGraphStore.getState();
    const ids = sources.map((id, i) => g().addNodeAuto(id, { x: 0, y: i * 100 }).nodeIds[0]);
    const before = doc();
    const r = g().addNodeAuto(target, { x: 200, y: 0 });
    const node = r.nodeIds[0]!;
    assert.deepEqual([r.wired, r.ambiguous.length], [wired, ambiguous], name);
    if (ambiguous) {
      assert.deepEqual(new Set(r.ambiguous[0]!.candidates.map((c) => c.node)), new Set(ids), name);
      const hint = useUiStore.getState().autoHint!;
      assert.ok(hint.targets.has(`${node}:scan`), name);
      for (const id of ids) assert.ok(hint.candidates.has(`${id}:scan`), `${name}：${id}`);
    } else if (wired) {
      for (const edge of edgesInto(node)) assert.equal(edge.from.node, ids.at(-1), name);
      assert.ok(
        !edgesInto(node).some((edge) => edge.to.port === 'refLine'),
        `${name}：可选输入不自动接`,
      );
    } else {
      const plan = planAutoConnect(ctx(), doc(), [
        { node: g().addNode('t.reroute', { x: 0, y: 99 })!, port: 'in' },
      ]);
      assert.equal(plan.wires.length, 0, `${name}：Any输入不去猜`);
      g().undo();
    }
    g().undo();
    assert.equal(doc(), before, `${name}：插入及自动连线一条撤销`);
  }
});

test('片段插入生命周期：外部自动连接、内部连线、撤销与最近算子记录', async () => {
  await verifyCases([
    [
      '插入片段：内部边照搬，对外输入按提示接到片段外唯一的候选上，片段自己的节点不当候选',
      () => {
        const g = useGraphStore.getState();
        g.addNode('t.read', { x: 0, y: 0 });
        const locate = useGraphStore.getState().addNodeAuto('t.locate', { x: 200, y: 0 })
          .nodeIds[0]!;
        const snippet: SnippetDesc = {
          id: 't.skeleton',
          label: '骨架',
          nodes: [
            {
              id: 'line',
              op: 't.line',
              opVersion: '0.9.0',
              params: { historicalDistanceMm: 1 },
              ui: { position: { x: 0, y: 0 }, title: '基准线' },
            },
            {
              id: 'flush',
              op: 't.flush',
              opVersion: '1.0.0',
              params: { mode: 'registration' },
              ui: { position: { x: 200, y: 0 } },
            },
            { id: 'judge', op: 't.judge', ui: { position: { x: 400, y: 0 } } },
            { id: 'ghost', op: 't.nope' },
          ],
          edges: [
            { from: { node: 'line', port: 'line' }, to: { node: 'flush', port: 'baseLine' } },
            { from: { node: 'flush', port: 'value' }, to: { node: 'judge', port: 'value' } },
          ],
          ports: {
            inputs: [
              { node: 'line', port: 'scan' },
              { node: 'line', port: 'rois' },
            ],
          },
        };
        const before = doc().edges.length;
        const r = useGraphStore.getState().insertSnippet(snippet, { x: 500, y: 300 });
        assert.equal(r.nodeIds.length, 3);
        assert.deepEqual(r.missing, ['t.nope']);
        assert.equal(r.wired, 2);
        assert.equal(doc().edges.length, before + 2 + 2);
        const line = doc().nodes.find((n) => n.op === 't.line')!;
        assert.equal(line.opVersion, '0.9.0');
        assert.deepEqual(line.params, { historicalDistanceMm: 1 });
        const flush = doc().nodes.find((n) => n.op === 't.flush')!;
        assert.equal(flush.opVersion, '1.0.0');
        assert.deepEqual(flush.params, { mode: 'registration' });
        assert.ok(
          !Object.hasOwn(
            doc().nodes.find((n) => n.op === 't.judge')!,
            'opVersion',
          ),
        );
        assert.equal(line.ui?.title, '基准线');
        assert.deepEqual(
          [line.ui?.position, flush.ui?.position],
          [
            { x: 500, y: 300 },
            { x: 700, y: 300 },
          ],
          '整体平移到落点，相对位置不变',
        );
        for (const e of edgesInto(line.id)) assert.equal(e.from.node, locate);
        // 一次插入一条撤销
        useGraphStore.getState().undo();
        assert.equal(doc().edges.length, before);
        assert.equal(doc().nodes.length, 2);
      },
    ],
    [
      '界面上加了节点就记进「最近用过」：挪到最前、不重复、最多 8 个；没加上不记',
      () => {
        useUiStore.setState({ recentOps: [] });
        addNodeWithAutoConnect('t.read', { x: 0, y: 0 });
        addNodeWithAutoConnect('t.locate', { x: 200, y: 0 });
        addNodeWithAutoConnect('t.read', { x: 0, y: 200 });
        assert.deepEqual(useUiStore.getState().recentOps, ['t.read', 't.locate']);
        addNodeWithAutoConnect('t.nope', { x: 0, y: 400 });
        assert.deepEqual(
          useUiStore.getState().recentOps,
          ['t.read', 't.locate'],
          '当前 core 里没有的算子加不上，不记',
        );
        for (let i = 0; i < 10; i += 1) useUiStore.getState().noteOperatorUsed(`x.${i}`);
        assert.deepEqual(useUiStore.getState().recentOps, [
          'x.9',
          'x.8',
          'x.7',
          'x.6',
          'x.5',
          'x.4',
          'x.3',
          'x.2',
        ]);
      },
    ],
  ]);
});

test('节点剪贴板契约：普通节点与跨图子图定义的身份、连线和递归边界', async () => {
  await verifyCases([
    [
      '复制粘贴（P0 #12）：id 重映射、内部连线留着、整体平移到落点、静音照旧；系统剪贴板的两种文字都认',
      () => {
        const r = addNodeWithAutoConnect('t.read', { x: 100, y: 100 }).nodeIds[0]!;
        const l = addNodeWithAutoConnect('t.locate', { x: 300, y: 140 }).nodeIds[0]!;
        useGraphStore.getState().setBypass([l], true);
        useGraphStore.getState().setCollapsed([l], true);
        const doc = useGraphStore.getState().doc;
        const clip = {
          nodes: doc.nodes
            .filter((n) => [r, l].includes(n.id))
            .map((n) => {
              const stored = { ...n };
              if (n.id === r) stored.params = { mode: 'registration' };
              else delete stored.opVersion;
              return stored;
            }),
          edges: doc.edges.filter((e) => e.from.node === r && e.to.node === l),
        };
        assert.equal(clip.edges.length, 1, '两个节点之间自动连上了一条');

        // 经系统剪贴板走一圈：编码、解码，与原样相同
        const round = decode(encodeNodeClipboard(clip));
        assert.deepEqual(round, clip);
        const pasted = useGraphStore.getState().pasteNodes(round, { x: 1000, y: 500 });
        assert.equal(pasted.nodeIds.length, 2);
        const after = useGraphStore.getState().doc;
        const [pr, pl] = pasted.nodeIds.map((id) => after.nodes.find((n) => n.id === id)!) as [
          GraphNode,
          GraphNode,
        ];
        assert.ok(![r, l].includes(pr.id) && ![r, l].includes(pl.id), 'id 重新分配');
        assert.equal(pr.opVersion, '1.0.0');
        assert.deepEqual(pr.params, { mode: 'registration' });
        assert.ok(!Object.hasOwn(pl, 'opVersion'));
        assert.deepEqual(
          [pr.ui?.position, pl.ui?.position],
          [
            { x: 1000, y: 500 },
            { x: 1200, y: 540 },
          ],
          '左上角落到落点，相对位置不变',
        );
        assert.equal(pl.bypass, true, '静音的粘出来还是静音的');
        assert.equal(pl.ui?.collapsed, true, 'ui 的其它字段照旧');
        assert.ok(
          after.edges.some((e) => e.from.node === pr.id && e.to.node === pl.id),
          '内部连线跟着走',
        );

        // 整张图的 JSON 也认；外部连线（一端不在这批节点里）丢掉；别的文字不认
        const fromDoc = decode(
          JSON.stringify({
            schemaVersion: 1,
            nodes: clip.nodes,
            edges: [
              ...clip.edges,
              { id: 'x', from: { node: 'elsewhere', port: 'scan' }, to: { node: l, port: 'scan' } },
            ],
          }),
        );
        assert.deepEqual(fromDoc?.edges, clip.edges);
        for (const text of [
          '',
          'hello',
          '[1,2]',
          '{"nodes":[{"id":"a","op":"t.read"}]}',
          '{"kind":"lyflow.nodes","nodes":[]}',
        ]) {
          assert.equal(decode(text), null, text);
        }
      },
    ],
    [
      '整张图的 JSON：图参数提供的值写进被绑定的节点（含子图实例的外参），残缺的图参数不挡粘贴',
      () => {
        const mode: Param = { name: 'mode', type: 'string', default: 'plain' };
        useManifestStore.getState().replaceBundle(
          {
            ...structuredClone(bundle),
            operators: bundle.operators.map((o) =>
              o.id === 't.read' ? { ...o, params: [mode] } : o,
            ),
          },
          0,
        );
        const source: GraphDoc = {
          schemaVersion: 1,
          id: 'src',
          nodes: [
            { id: 'r', op: 't.read' },
            { id: 's', op: 'sub:A', params: { inner: 'stale' } },
            { id: 'free', op: 't.read', params: { mode: 'own' } },
          ],
          edges: [],
          subgraphs: {
            A: {
              name: 'A',
              nodes: [{ id: 'a1', op: 't.read' }],
              edges: [],
              inputs: [],
              outputs: [],
              params: [{ ...mode, name: 'inner', binds: [{ node: 'a1', param: 'mode' }] }],
            },
          },
          params: { mode: { default: 'registration', binds: ['r.mode', 's.inner'] } },
        };
        const text = JSON.stringify({ ...source, params: { broken: null, ...source.params } });
        const pasted = useGraphStore.getState().pasteNodes(decode(text)!, { x: 0, y: 0 });
        assert.deepEqual(
          pasted.nodeIds.map((id) => doc().nodes.find((n) => n.id === id)!.params),
          [{ mode: 'registration' }, { inner: 'registration' }, { mode: 'own' }],
        );
      },
    ],
    [
      '粘贴与插入片段共用的平移规则：原点按全部输入节点算，保留静音与全部 ui 字段只换位置，只留内部连线',
      () => {
        assert.deepEqual(
          originOf([
            { id: 'x', op: 't.read' },
            { id: 'y', op: 't.read', ui: { position: { x: 5, y: -3 } } },
          ]),
          { x: 0, y: -3 },
          '没有位置按 0 计',
        );
        assert.deepEqual(originOf([]), { x: 0, y: 0 });
        const nodes: GraphNode[] = [
          {
            id: 'a',
            op: 't.read',
            opVersion: '1.0.0',
            bypass: true,
            params: { k: 1 },
            ui: { position: { x: 100, y: 50 }, title: 'A', collapsed: true, color: '#f00' },
          },
          { id: 'b', op: 't.locate', ui: { position: { x: 300, y: 80 } } },
          { id: 'skip', op: 't.nope', ui: { position: { x: 20, y: 10 } } },
        ];
        const taken = new Set(['n_old']);
        const r = cloneNodesAt(
          nodes,
          [
            { from: { node: 'a', port: 'scan' }, to: { node: 'b', port: 'scan' } },
            { from: { node: 'a', port: 'scan' }, to: { node: 'skip', port: 'in' } },
          ],
          { x: 1000, y: 500 },
          taken,
          (n) => (n.op === 't.nope' ? null : n.op),
        );
        const [ia, ib] = [r.idMap.get('a')!, r.idMap.get('b')!];
        assert.equal(r.idMap.has('skip'), false);
        assert.deepEqual(r.nodes, [
          {
            id: ia,
            op: 't.read',
            opVersion: '1.0.0',
            params: { k: 1 },
            bypass: true,
            ui: { position: { x: 1080, y: 540 }, title: 'A', collapsed: true, color: '#f00' },
          },
          { id: ib, op: 't.locate', params: {}, ui: { position: { x: 1280, y: 570 } } },
        ]);
        assert.notEqual(r.nodes[0]!.params, nodes[0]!.params, '参数深拷一份');
        assert.deepEqual(r.edges, [
          {
            id: r.edges[0]!.id,
            from: { node: ia, port: 'scan' },
            to: { node: ib, port: 'scan' },
          },
        ]);
        assert.deepEqual([...taken], ['n_old', ia, ib, r.edges[0]!.id], '先节点后连线');
        assert.ok(ia.startsWith('n_') && r.edges[0]!.id.startsWith('e_'));
      },
    ],
    [
      '复制粘贴带着子图定义：另一张图里认得出来、同内容的不再加、同名不同内容的另起一份、放不进它自己里面',
      () => {
        const sub = (name: string, nodes: GraphNode[]): SubgraphDef => ({
          name,
          nodes,
          edges: [],
          inputs: [],
          outputs: [],
          params: [],
        });
        const node = (id: string, op: string, x = 0): GraphNode => ({
          id,
          op,
          params: {},
          ui: { position: { x, y: 0 } },
        });
        // 外层 A 里套着内层 B；C 没被谁用
        const defs = {
          A: sub('外层', [node('a1', 't.read'), node('a2', 'sub:B', 200)]),
          B: sub('内层', [node('b1', 't.locate')]),
          C: sub('闲着', [node('c1', 't.read')]),
        };
        const source: GraphDoc = {
          schemaVersion: 1,
          id: 'src',
          nodes: [node('n1', 'sub:A'), node('n2', 't.read', 300)],
          edges: [],
          subgraphs: defs,
        };
        assert.deepEqual(
          Object.keys(subgraphsUsedBy(source.nodes, defs)).sort(),
          ['A', 'B'],
          '复制时带上它用到的，连同里面的',
        );
        assert.deepEqual(subgraphsUsedBy([source.nodes[1]!], defs), {}, '没有子图节点就不带');
        const clip = decode(
          encodeNodeClipboard({
            nodes: source.nodes,
            edges: [],
            subgraphs: subgraphsUsedBy(source.nodes, defs),
          }),
        )!;
        assert.deepEqual(
          Object.keys(clip.subgraphs!).sort(),
          ['A', 'B'],
          '经系统剪贴板走一圈定义还在',
        );
        const paste = (c: Parameters<ReturnType<typeof useGraphStore.getState>['pasteNodes']>[0]) =>
          useGraphStore.getState().pasteNodes(structuredClone(c), { x: 0, y: 0 });
        const opsOf = (r: ReturnType<typeof paste>) =>
          r.nodeIds.map((id) => doc().nodes.find((n) => n.id === id)!.op);
        const subs = () => doc().subgraphs!;

        // 另一张图（没有这几份定义）：照原 id 加进来，子图节点粘上；一条撤销连定义一起撤掉
        let r = paste(clip);
        assert.deepEqual(opsOf(r), ['sub:A', 't.read']);
        assert.deepEqual(Object.keys(subs()).sort(), ['A', 'B']);
        assert.equal(pasteNotice(r), null, '都粘上了、没另起名字：不说话');
        useGraphStore.getState().undo();
        assert.deepEqual(Object.keys(doc().subgraphs ?? {}), [], '撤销连带走定义');

        // 加进来的只有粘上的节点用得到的：剪贴板里多带了一份没人用的 C 也不加
        paste({ ...clip, subgraphs: { ...clip.subgraphs, C: defs.C } });
        assert.deepEqual(Object.keys(subs()).sort(), ['A', 'B']);

        // 再粘一次：这张图里已有一模一样的（子图里节点挪过位置也算一样），不再加
        const moved = structuredClone(clip);
        moved.subgraphs!.B!.nodes[0]!.ui!.position = { x: 999, y: 999 };
        r = paste(moved);
        assert.deepEqual(opsOf(r), ['sub:A', 't.read']);
        assert.deepEqual(Object.keys(subs()).sort(), ['A', 'B']);

        // 同 id 内容不同（内层的参数改过）：内层另起一份，套着它的外层也得另起；这张图里原来那两份不动
        const changed = structuredClone(clip);
        changed.subgraphs!.B!.nodes[0]!.params = { k: 1 };
        const before = structuredClone(subs());
        r = paste(changed);
        assert.deepEqual(opsOf(r), ['sub:A_2', 't.read']);
        assert.deepEqual(Object.keys(subs()).sort(), ['A', 'A_2', 'B', 'B_2']);
        assert.deepEqual({ A: subs().A, B: subs().B }, before);
        assert.deepEqual(
          subs().A_2!.nodes.map((n) => n.op),
          ['t.read', 'sub:B_2'],
          '外层那份里面指向另起的内层',
        );
        assert.deepEqual([subs().A_2!.name, subs().B_2!.name], ['外层 2', '内层 2']);
        assert.deepEqual(pasteNotice(r), {
          kind: 'info',
          text: '这张图里已有同名、内容不同的子图，粘进来的「外层」另存为「外层 2」、「内层」另存为「内层 2」',
        });

        // 剪贴板没带定义（老版本复制的）、这张图里也没有：子图节点不粘，说是哪个算子
        useGraphStore.getState().newDoc();
        r = paste({ nodes: clip.nodes, edges: [] });
        assert.deepEqual([opsOf(r), r.missing], [['t.read'], ['sub:A']]);
        assert.deepEqual(pasteNotice(r), {
          kind: 'warn',
          text: '1 个节点没粘：算子 sub:A 在当前 core 里不存在',
        });

        // 在 A 里面、或者在 A 里面的 B 里面：A 都粘不进来（不然展开时没完没了）；别的节点照粘
        useGraphStore.getState().loadDoc(structuredClone(source), null);
        useUiStore.getState().enterSubgraph({ nodeId: 'n1', subgraphId: 'A' });
        r = paste(clip);
        assert.deepEqual([r.nodeIds.length, r.recursive], [1, 1]);
        assert.equal(
          subs().A!.nodes.filter((n) => n.op === 't.read').length,
          2,
          '别的节点粘进了 A 这一层',
        );
        useUiStore.getState().enterSubgraph({ nodeId: 'a2', subgraphId: 'B' });
        r = paste({ nodes: [clip.nodes[0]!], edges: [], subgraphs: clip.subgraphs });
        assert.deepEqual([r.nodeIds, r.recursive], [[], 1]);
        assert.deepEqual(pasteNotice(r), { kind: 'warn', text: '没粘上：子图不能放进它自己里面' });
        // B 里面粘 B 也不行；顶层粘 A 可以
        r = paste({ nodes: [node('x', 'sub:B')], edges: [], subgraphs: { B: defs.B } });
        assert.equal(r.recursive, 1);
        useUiStore.getState().setPath([]);
        assert.equal(paste(clip).recursive, 0);

        // 加节点（搜索里选了这张图的子图）同一条：在 A 里加 sub:A 拒掉，顶层照加
        useUiStore.getState().enterSubgraph({ nodeId: 'n1', subgraphId: 'A' });
        assert.equal(useGraphStore.getState().addNode('sub:A', { x: 0, y: 0 }), null);
        assert.equal(useGraphStore.getState().lastRejection, '子图不能放进它自己里面');
        assert.deepEqual(addNodeWithAutoConnect('sub:A', { x: 0, y: 0 }).nodeIds, []);
        useUiStore.getState().setPath([]);
        assert.equal(addNodeWithAutoConnect('sub:A', { x: 0, y: 0 }).nodeIds.length, 1);
      },
    ],
  ]);
});

test('删除与接通契约：边清理、修复规划、Any转接和单步撤销', async () => {
  await verifyCases([
    [
      '删节点（P0 #5）：连着它的边一并删掉，别的边不动；一次撤销全回来',
      () => {
        const a = addNodeWithAutoConnect('t.read', { x: 0, y: 0 }).nodeIds[0]!;
        const b = addNodeWithAutoConnect('t.locate', { x: 200, y: 0 }).nodeIds[0]!;
        const c = addNodeWithAutoConnect('t.line', { x: 400, y: 0 }).nodeIds[0]!;
        const edgesOf = () =>
          useGraphStore
            .getState()
            .doc.edges.map((e) => `${e.from.node}>${e.to.node}`)
            .sort();
        const before = edgesOf();
        assert.ok(
          before.includes(`${a}>${b}`) && before.includes(`${b}>${c}`),
          JSON.stringify(before),
        );
        useGraphStore.getState().deleteNodes([b]);
        assert.deepEqual(
          edgesOf().filter((e) => e.includes(b)),
          [],
          '连着 b 的边都没了',
        );
        assert.equal(
          useGraphStore.getState().doc.nodes.some((n) => n.id === b),
          false,
        );
        useGraphStore.getState().undo();
        assert.deepEqual(edgesOf(), before);
      },
    ],
    [
      'healPlan：删掉节点时上下游怎么接回去 —— 单个、一分二、合并取第一个输入、连着删一串、隔着 reroute、源头接不回',
      () => {
        const P = (name: string, type: string): Port => ({
          name,
          type,
          label: name,
          doc: '',
          required: true,
        });
        const ctx = {
          operatorsById: new Map([
            ['gen', op('gen', [], [P('cloud', 'PointCloud')])],
            ['vox', op('vox', [P('cloud', 'PointCloud')], [P('cloud', 'PointCloud')])],
            [
              'merge',
              op('merge', [P('a', 'PointCloud'), P('b', 'PointCloud')], [P('cloud', 'PointCloud')]),
            ],
            ['reroute', op('reroute', [P('in', 'Any')], [P('out', 'Any')])],
          ]),
          typesByName: new Map([
            ['PointCloud', { name: 'PointCloud', color: '#1' }],
            ['Any', { name: 'Any', color: '#2' }],
          ]),
        };
        const E = (f: string, fp: string, t: string, tp: string): GraphEdge => ({
          id: `${f}.${fp}-${t}.${tp}`,
          from: { node: f, port: fp },
          to: { node: t, port: tp },
        });
        const N = (id: string, opId: string): GraphNode => ({ id, op: opId, params: {} });
        const doc: GraphDoc = {
          schemaVersion: 1,
          id: 'h',
          nodes: [
            N('g', 'gen'),
            N('g2', 'gen'),
            N('v1', 'vox'),
            N('v2', 'vox'),
            N('v3', 'vox'),
            N('m', 'merge'),
            N('r', 'reroute'),
            N('w', 'vox'),
          ],
          edges: [
            E('g', 'cloud', 'v1', 'cloud'),
            E('v1', 'cloud', 'v2', 'cloud'),
            E('v2', 'cloud', 'v3', 'cloud'),
            E('g', 'cloud', 'm', 'a'),
            E('g2', 'cloud', 'm', 'b'),
            E('m', 'cloud', 'w', 'cloud'),
          ],
        };
        const fanOut = {
          ...doc,
          nodes: [...doc.nodes, N('v4', 'vox')],
          edges: [...doc.edges, E('v1', 'cloud', 'v4', 'cloud')],
        };
        const viaReroute = {
          ...doc,
          edges: [E('g', 'cloud', 'r', 'in'), E('r', 'out', 'v2', 'cloud')],
        };
        const wires = (plan: ReturnType<typeof healPlan>) =>
          plan.wires.map((w) => `${w.from.node}.${w.from.port}>${w.to.node}.${w.to.port}`).sort();
        const cases: [string, GraphDoc, string[], string[], number][] = [
          ['删 v1：g 接到 v2', doc, ['v1'], ['g.cloud>v2.cloud'], 0],
          ['v1 一分二：两支都接回 g', fanOut, ['v1'], ['g.cloud>v2.cloud', 'g.cloud>v4.cloud'], 0],
          ['删合并：取第一个输入 a 的来源', doc, ['m'], ['g.cloud>w.cloud'], 0],
          ['连着删 v1、v2：g 接到 v3', doc, ['v1', 'v2'], ['g.cloud>v3.cloud'], 0],
          ['隔着 reroute（Any 推成点云）', viaReroute, ['r'], ['g.cloud>v2.cloud'], 0],
          ['删源头 g：下游接不回', doc, ['g'], [], 2],
        ];
        for (const [name, d, ids, want, unresolved] of cases) {
          const plan = healPlan(ctx, d, new Set(ids));
          assert.deepEqual(
            { wires: wires(plan), unresolved: plan.unresolved },
            { wires: want, unresolved },
            name,
          );
        }
      },
      false,
    ],
    [
      'deleteNodesHealing：删中间那个、上下游接回去，一条撤销',
      () => {
        const g = useGraphStore.getState();
        const j1 = g.addNode('t.judge', { x: 0, y: 0 })!;
        const j2 = useGraphStore.getState().addNode('t.judge', { x: 200, y: 0 })!;
        const j3 = useGraphStore.getState().addNode('t.judge', { x: 400, y: 0 })!;
        useGraphStore.getState().connect({ node: j1, port: 'value' }, { node: j2, port: 'value' });
        useGraphStore.getState().connect({ node: j2, port: 'value' }, { node: j3, port: 'value' });
        const past = useGraphStore.getState().past.length;
        const edgesOf = () =>
          useGraphStore
            .getState()
            .doc.edges.map((e) => `${e.from.node}>${e.to.node}`)
            .sort();
        assert.deepEqual(useGraphStore.getState().deleteNodesHealing([j2]), {
          wired: 1,
          unresolved: 0,
          dropped: [],
        });
        assert.deepEqual(edgesOf(), [`${j1}>${j3}`]);
        assert.equal(useGraphStore.getState().past.length - past, 1, '一条撤销');
        useGraphStore.getState().undo();
        assert.deepEqual(edgesOf(), [`${j1}>${j2}`, `${j2}>${j3}`].sort());
      },
    ],
  ]);
});

// Ctrl+Delete「删除并接通」：被删节点的每个输出取它第一个类型兼容、已连线的输入的来源（与静音透传同一条规则）

test('编辑事务契约：batch/拖动原子性、撤回和提交事件生命周期', async () => {
  await verifyCases([
    [
      'batch：一个手势里的几个动作一条撤销；拖动的事务里并进那一条；cancel 撤回、不记',
      async () => {
        const g = () => useGraphStore.getState();
        const a = addNodeWithAutoConnect('t.read', { x: 0, y: 0 }).nodeIds[0]!;
        const b = addNodeWithAutoConnect('t.locate', { x: 200, y: 0 }).nodeIds[0]!;
        const edge = doc().edges.find((e) => e.from.node === a && e.to.node === b)!.id;
        const start = { doc: doc(), past: g().past.length };

        // Delete 键删掉框选的节点与连线：断边、删节点以前记成两条
        g().batch('删除节点', () => {
          g().disconnect([edge]);
          g().deleteNodes([b]);
        });
        assert.equal(g().past.length, start.past + 1);
        assert.equal(g().past.at(-1)!.label, '删除节点');
        g().undo();
        assert.equal(doc(), start.doc, '一次撤销全回来');

        // 拖到连线上松手：插入并进拖动的那一条，由拖动的 commit 记
        g().begin();
        g().moveNodes([{ id: b, position: { x: 260, y: 40 } }]);
        g().batch('插入到连线中间', () => g().addNode('t.reroute', { x: 0, y: 100 }));
        assert.equal(g().past.length, start.past, '拖动没放手之前一条都不记');
        g().commit('插入到连线中间');
        assert.equal(g().past.length, start.past + 1);
        g().undo();
        assert.equal(doc(), start.doc);

        // cancel：fn 里做的全撤回，不记撤销，也不留着事务
        const id = g().batch('插入 Reroute', (cancel) => {
          const added = g().addNode('t.reroute', { x: 0, y: 0 });
          cancel();
          return added;
        });
        assert.ok(id, '返回 fn 的结果');
        assert.equal(doc(), start.doc);
        assert.equal(g().past.length, start.past);
        assert.equal(g().pendingSnapshot, null);

        // abort：拖 2D 框拖到一半按 Esc —— 回到开始拖的那一刻，不记撤销
        g().begin();
        g().moveNodes([{ id: a, position: { x: 999, y: 999 } }]);
        g().abort();
        assert.deepEqual(
          [doc() === start.doc, g().past.length, g().pendingSnapshot],
          [true, start.past, null],
        );
        // 配方集合也回到 begin 那一刻（拖的是配方矩阵里的值时）
        const { useRecipeStore } = await import('../src/store/recipe.ts');
        const setBefore = useRecipeStore.getState().set;
        g().begin();
        useRecipeStore.setState({ set: { ...setBefore, recipes: [...(setBefore.recipes ?? [])] } });
        g().abort();
        assert.equal(useRecipeStore.getState().set, setBefore, '配方集合也回去');
      },
    ],
    [
      '提交了一步（onCommitted，自动运行靠它）：单步动作、拖动松手、batch 各一次；拖动中间帧、没改动、撤回、cancel 不算；撤销 / 重做 / 跳步带上是哪一种',
      () => {
        const g = () => useGraphStore.getState();
        const a = addNodeWithAutoConnect('t.read', { x: 0, y: 0 }).nodeIds[0]!;
        const seen: { kind: CommittedChange['kind']; changed: boolean }[] = [];
        const stop = onCommitted((c) =>
          seen.push({ kind: c.kind, changed: c.before.doc !== c.after.doc }),
        );
        const take = () =>
          seen
            .splice(0)
            .map((c) => c.kind)
            .join(',');

        try {
          g().setBypass([a], true);
          assert.deepEqual(
            seen.splice(0),
            [{ kind: 'edit', changed: true }],
            '单步动作：一次，前后两份 doc',
          );
          g().begin();
          g().moveNodes([{ id: a, position: { x: 5, y: 5 } }]);
          g().moveNodes([{ id: a, position: { x: 9, y: 9 } }]);
          assert.equal(take(), '', '拖动中间帧不算');
          g().commit('挪');
          assert.equal(take(), 'edit', '松手 commit 算一次');
          g().begin();
          g().commit('没动');
          g().begin();
          g().moveNodes([{ id: a, position: { x: 50, y: 50 } }]);
          g().abort();
          g().batch('撤回的', (cancel) => {
            g().setBypass([a], false);
            cancel();
          });
          g().setBypass([a], true); // 已经是 true：什么都没改
          assert.equal(take(), '', '没改动的 commit、撤回、cancel、没改动的单步都不算');
          g().batch('两步', () => {
            g().setBypass([a], false);
            g().addNode('t.reroute', { x: 0, y: 200 });
          });
          assert.equal(take(), 'edit', 'batch 合成一次');
          g().undo();
          g().redo();
          g().travel(-2);
          assert.equal(take(), 'undo,redo,travel');
          stop();
          g().setBypass([a], true);
          assert.equal(take(), '', '取消订阅之后不再收到');
        } finally {
          stop();
        }
      },
    ],
  ]);
});
