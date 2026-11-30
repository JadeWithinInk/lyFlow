// lib/nodeRun 的图结构部分：智能运行的上游闭包（ancestorsOf）与右键「选中上游 / 下游」（closureOf）。
// 按钮本身的手感、预告与抢占在 e2e scripts/e2e/noderun.mjs 里走真界面。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { autoRunTargetsReady, paramEditTargets } from '../src/lib/autoRun.ts';
import {
  ancestorsOf,
  closureOf,
  previewTargets,
  stepAlong,
  upstreamToRun,
  willCompute,
  type NavDir,
  type NavHop,
  type RunForecastInput,
} from '../src/lib/nodeRun.ts';
import type { SubPath } from '../src/lib/subgraph.ts';
import type { PlanNode } from '../src/types/execution.ts';
import type { GraphDoc, GraphEdge, GraphNode } from '../src/types/graph.ts';
import type { OperatorDesc, Param } from '../src/types/manifest.ts';

//   a → b → d → e
//        ↘     ↗
//   c ───→ x
//   f（孤立）
const edge = (from: string, to: string): GraphEdge => ({
  id: `${from}-${to}`,
  from: { node: from, port: 'out' },
  to: { node: to, port: 'in' },
});
const level: GraphDoc = {
  schemaVersion: 1,
  id: 'g',
  nodes: ['a', 'b', 'c', 'd', 'e', 'f', 'x'].map((id) => ({ id, op: 't.op' })),
  edges: [
    edge('a', 'b'),
    edge('b', 'd'),
    edge('d', 'e'),
    edge('b', 'x'),
    edge('c', 'x'),
    edge('x', 'e'),
  ],
};

test('closureOf：沿连线往上 / 往下走到头，含起点，按文档顺序；多个起点合在一起。拖参数时跟着重算的（previewTargets）只带下游的；拖图参数算它绑着的', async () => {
  const cases: [string[], 'up' | 'down', string[]][] = [
    // [起点, 方向, 期望]
    [['d'], 'up', ['a', 'b', 'd']],
    [['d'], 'down', ['d', 'e']],
    [['x'], 'up', ['a', 'b', 'c', 'x']],
    [['b'], 'down', ['b', 'd', 'e', 'x']],
    [['a', 'c'], 'down', ['a', 'b', 'c', 'd', 'e', 'x']],
    [['f'], 'up', ['f']],
    [['gone'], 'down', []],
  ];
  for (const [start, dir, want] of cases) {
    assert.deepEqual(closureOf(level, start, dir), want, `${start.join('+')} ${dir}`);
  }
  // 拖 b 的参数：钉住的 / 对比 B 在 b 下游才一起算；上游、旁支、没有、就是 b 自己、重复的都不带
  const watched: [string, (string | null)[], string[]][] = [
    // [改的节点, 正看着的（钉住、对比 B）, 期望]
    ['b', ['e', null], ['b', 'e']],
    ['b', ['x', 'd'], ['b', 'x', 'd']],
    ['b', ['a', 'c'], ['b']],
    ['b', ['b', 'e', 'e'], ['b', 'e']],
    ['d', [null, null], ['d']],
    ['c', ['e', 'd'], ['c', 'e']],
  ];
  const here = (id: string | null) => (id ? { path: [], nodeId: id } : null);
  for (const [edited, eyes, want] of watched) {
    assert.deepEqual(
      previewTargets(level, [], edited, eyes.map(here)),
      want,
      `previewTargets ${edited} ← ${eyes.join(',')}`,
    );
  }
  // 改的在子图里（参数面板展开的定义行是「S/p」，或者进了 S 改 p）、看着的在外面一层：从包着改动的 S 往下游找
  //   g → S{ p → q } → m      z（孤立）
  const sdoc: GraphDoc = {
    schemaVersion: 1,
    id: 'g',
    nodes: ['g', 'S', 'm', 'z'].map((id) => ({ id, op: id === 'S' ? 'sub:s' : 't.op' })),
    edges: [edge('g', 'S'), edge('S', 'm')],
    subgraphs: {
      s: {
        nodes: [
          { id: 'p', op: 't.op' },
          { id: 'q', op: 't.op' },
        ],
        edges: [edge('p', 'q')],
        inputs: [],
        outputs: [],
        params: [],
      },
    },
  };
  const inS: SubPath = [{ nodeId: 'S', subgraphId: 's' }];
  const nested: [string, SubPath, string, { path: SubPath; nodeId: string }[], string[]][] = [
    // [说明, 当前层, 改的节点, 看着的, 期望]
    ['顶层改定义行，看着顶层的 m', [], 'S/p', [{ path: [], nodeId: 'm' }], ['S/p', 'm']],
    ['进了 S 改 p，B 在顶层的 m', inS, 'p', [{ path: [], nodeId: 'm' }], ['S/p', 'm']],
    ['顶层孤立的 z 不带', inS, 'p', [{ path: [], nodeId: 'z' }], ['S/p']],
    ['同一层下游的 q', inS, 'p', [{ path: inS, nodeId: 'q' }], ['S/p', 'S/q']],
    ['看着的就是包着它的 S', inS, 'p', [{ path: [], nodeId: 'S' }], ['S/p', 'S']],
    ['看着的就是它自己', inS, 'p', [{ path: inS, nodeId: 'p' }], ['S/p']],
    ['看着的在更深的别处：不认', [], 'm', [{ path: inS, nodeId: 'q' }], ['m']],
  ];
  for (const [name, path, edited, eyes, want] of nested) {
    assert.deepEqual(previewTargets(sdoc, path, edited, eyes), want, `previewTargets：${name}`);
  }
  // 拖的是图参数：它绑着的每一个顶层节点（连同下游正看着的）合在一起；进了子图也按顶层算；没绑的什么都不跑
  const gdoc = {
    ...sdoc,
    params: { t: { default: 0, binds: ['g.x', 'S.y'] }, idle: { default: 0, binds: [] } },
  };
  const { graphParamPreviewId, previewTargetsOf } = await import('../src/lib/preview.ts');
  assert.deepEqual(
    previewTargetsOf(gdoc, [], graphParamPreviewId('t'), [{ path: [], nodeId: 'm' }]),
    ['g', 'm', 'S'],
  );
  assert.deepEqual(
    previewTargetsOf(gdoc, inS, graphParamPreviewId('t'), []),
    ['g', 'S'],
    '当前层在子图里也按顶层节点算',
  );
  assert.deepEqual(
    previewTargetsOf(gdoc, inS, graphParamPreviewId('t'), [{ path: inS, nodeId: 'q' }]),
    ['g', 'S', 'S/q'],
    '进了子图、看着里面的 q：包着它的 S 在下游，q 一起算',
  );
  assert.deepEqual(
    previewTargetsOf(
      { ...gdoc, params: { only: { default: 0, binds: ['m.y'] } } },
      inS,
      graphParamPreviewId('only'),
      [{ path: inS, nodeId: 'q' }],
    ),
    ['m'],
    'S 不在下游：不带',
  );
  assert.deepEqual(previewTargetsOf(gdoc, [], graphParamPreviewId('idle'), []), []);
  assert.deepEqual(previewTargetsOf(gdoc, inS, 'p', []), ['S/p'], '节点参数照旧');
});

test('自动运行补谁（paramEditTargets）：参数有效值、静音、图参数取值变了的；缺省值写进稀疏存储、挪节点、改名、增删节点不算；子图定义里改的每个实例各一个', () => {
  const desc = (id: string, label: string, params: Param[]): OperatorDesc => ({
    id,
    version: '1',
    label,
    category: 'test',
    inputs: [],
    outputs: [],
    params,
  });
  const ops = new Map<string, OperatorDesc>([
    ['t.f', desc('t.f', 'F', [{ name: 'k', type: 'float', default: 1 }])],
    ['sub:s', desc('sub:s', 'S', [])],
  ]);
  const node = (
    id: string,
    params: Record<string, unknown> = {},
    extra: Partial<GraphNode> = {},
  ): GraphNode => ({
    id,
    op: 't.f',
    params,
    ui: { position: { x: 0, y: 0 } },
    ...extra,
  });
  const base: GraphDoc = {
    schemaVersion: 1,
    id: 'd',
    nodes: [
      node('a'),
      node('b'),
      { id: 'L', op: 'sub:s', params: {} },
      { id: 'R', op: 'sub:s', params: {} },
    ],
    edges: [],
    subgraphs: {
      s: { name: 'S', nodes: [node('in')], edges: [], inputs: [], outputs: [], params: [] },
    },
    params: { thr: { type: 'float', default: 1, binds: ['a.k'] } },
  };
  const swap = (fn: (d: GraphDoc) => void) => {
    const d = structuredClone(base);
    fn(d);
    return d;
  };
  const p = { thr: 1 };
  const cases: [string, GraphDoc, Record<string, unknown>, ReturnType<typeof paramEditTargets>][] =
    [
      // [说明, 改后的图, 改后的图参数取值, 期望]
      ['没改', base, p, { nodes: [], graphParams: [] }],
      [
        '改了一个参数',
        swap((d) => {
          d.nodes[0]!.params!.k = 2;
        }),
        p,
        { nodes: ['a'], graphParams: [] },
      ],
      [
        '写上缺省值不算改',
        swap((d) => {
          d.nodes[1]!.params!.k = 1;
        }),
        p,
        { nodes: [], graphParams: [] },
      ],
      [
        '静音',
        swap((d) => {
          d.nodes[1]!.bypass = true;
        }),
        p,
        { nodes: ['b'], graphParams: [] },
      ],
      [
        '挪节点、改标题不算',
        swap((d) => {
          d.nodes[0]!.ui = { position: { x: 9, y: 9 }, title: 'x' };
        }),
        p,
        { nodes: [], graphParams: [] },
      ],
      [
        '加节点、删节点不算（结构上的改动）',
        swap((d) => {
          d.nodes.splice(1, 1);
          d.nodes.push(node('c', { k: 5 }));
        }),
        p,
        { nodes: [], graphParams: [] },
      ],
      [
        '子图定义里改：两个实例各一个',
        swap((d) => {
          d.subgraphs!.s!.nodes[0]!.params!.k = 3;
        }),
        p,
        { nodes: ['L/in', 'R/in'], graphParams: [] },
      ],
      ['图参数的取值变了（default 或配方）', base, { thr: 2 }, { nodes: [], graphParams: ['thr'] }],
      [
        '纳入配方（值搬家：节点上的显式值删了、多出一个图参数）不算',
        swap((d) => {
          d.nodes[1]!.params = {};
          d.params!.k2 = { type: 'float', default: 3, binds: ['b.k'] };
        }),
        { thr: 1, k2: 3 },
        { nodes: [], graphParams: [] },
      ],
      [
        '提升成子图参数不算',
        swap((d) => {
          d.subgraphs!.s!.params = [
            { name: 'k', type: 'float', default: 1, binds: [{ node: 'in', param: 'k' }] },
          ];
        }),
        p,
        { nodes: [], graphParams: [] },
      ],
      [
        '跳回历史时跨过一次纳入配方：搬家的那个不算，同一步里别的参数照样算',
        swap((d) => {
          d.nodes[0]!.params!.k = 7;
          d.params!.k2 = { type: 'float', default: 3, binds: ['b.k'] };
        }),
        { thr: 1, k2: 3 },
        { nodes: ['a'], graphParams: [] },
      ],
    ];
  for (const [name, after, params, want] of cases)
    assert.deepEqual(paramEditTargets(base, after, p, params, ops), want, name);

  // 只补跑过的：节点自己（子图节点看里面的）有过不是 idle 的状态；图参数看它绑着的节点
  const edits = { nodes: ['a', 'b', 'L/in', 'R'], graphParams: ['thr'] };
  const states = (entries: [string, string][]) =>
    new Map<string, { state: string }>(entries.map(([id, state]) => [id, { state }]));
  assert.deepEqual(
    autoRunTargetsReady(
      base,
      edits,
      states([
        ['a', 'done'],
        ['b', 'idle'],
        ['L/in', 'error'],
        ['R/in', 'skipped'],
      ]),
    ),
    { nodes: ['a', 'L/in', 'R'], graphParams: ['thr'] },
    'b 还是 idle 不补；R 看它里面的 R/in',
  );
  assert.deepEqual(
    autoRunTargetsReady(base, edits, states([['b', 'done']])),
    { nodes: ['b'], graphParams: [] },
    'thr 绑着的 a 没跑过',
  );
});

test('图遍历与索引缓存：方向导航、源头优先祖先与连线变更失效', () => {
  // 同一张图摆上位置：b 的下游 d 在上、x 在下；x 的上游 b 在上、c 在下；e 的上游 d 在上、x 在下
  const pos: Record<string, [number, number]> = {
    a: [0, 0],
    b: [200, 0],
    c: [0, 200],
    d: [400, 0],
    x: [400, 200],
    e: [600, 100],
    f: [0, 400],
  };
  const placed = {
    ...level,
    nodes: level.nodes.map((n) => ({
      ...n,
      ui: { position: { x: pos[n.id]![0], y: pos[n.id]![1] } },
    })),
  };
  const hop = (from: string, via: 'up' | 'down', to: string): NavHop => ({ from, via, to });
  const cases: [string, string, NavDir, NavHop | null, string | null][] = [
    // [说明, 当前, 方向, 上一步, 期望走到]
    ['下游：多个取最上面的', 'b', 'down', null, 'd'],
    ['上游：多个取最上面的', 'e', 'up', null, 'd'],
    ['刚从 c 往下走到 x：往上先退回 c（不是最上面的 b）', 'x', 'up', hop('c', 'down', 'x'), 'c'],
    ['同级：b 的下游里 d 的下一个', 'd', 'next', null, 'x'],
    ['同级：从 e 往上走到的 x，上一个是 d', 'x', 'prev', hop('e', 'up', 'x'), 'd'],
    ['没有上游：在同一个下游的那几个上游里挪', 'c', 'prev', null, 'b'],
    ['到头不绕回', 'x', 'next', null, null],
    ['源头往上', 'a', 'up', null, null],
    ['孤立节点往下', 'f', 'down', null, null],
    ['不在这一层', 'gone', 'up', null, null],
  ];
  for (const [name, cur, dir, last, want] of cases) {
    assert.equal(stepAlong(placed, cur, dir, last)?.id ?? null, want, name);
  }
  assert.deepEqual(
    stepAlong(placed, 'x', 'up', hop('c', 'down', 'x'))!.hop,
    hop('x', 'up', 'c'),
    '记下这一步，再往下能回到 x',
  );

  // 从 e 往上数最长的那条路：a 三步，b、c 两步，d、x 一步
  const ancestors = ancestorsOf(level, 'e');
  assert.deepEqual(ancestors, ['a', 'b', 'c', 'd', 'x']);
  assert.deepEqual(ancestorsOf(level, 'a'), []);
  assert.equal(ancestorsOf(placed, 'e'), ancestors, '只移动节点，复用同一份连线的缓存');
  const changed = { ...level, edges: [...level.edges, edge('f', 'a')].reverse() };
  assert.deepEqual(ancestorsOf(changed, 'e'), ['f', 'a', 'c', 'b', 'x', 'd']);
});

test('willCompute / upstreamToRun 的计划索引：与逐条扫计划的判断相同，子图节点看它的全部内部节点', () => {
  const entry = (
    nodeId: string,
    cached: boolean,
    extra: Partial<PlanNode> = {},
  ): [string, PlanNode] => [
    nodeId,
    {
      nodeId,
      cacheKey: '',
      cached,
      level: 0,
      upstreamMissing: false,
      bypass: false,
      lazy: false,
      ...extra,
    },
  ];
  const plan = new Map([
    entry('a', true),
    entry('b', false),
    entry('s/x', true),
    entry('s/y', false),
    entry('t/x', true),
    entry('lz', false, { lazy: true }),
  ]);
  const input: RunForecastInput = {
    path: [],
    plan,
    planUsable: true,
    execs: new Map(),
    stale: new Set(),
  };
  assert.deepEqual(
    ['a', 'b', 's', 't', 'lz'].map((id) => willCompute(input, id)),
    [false, true, true, false, true],
    '惰性的条目不算（落回看有没有结果：没跑过就是要算）',
  );
  assert.deepEqual(upstreamToRun(input, ['a', 's', 't', 'b']), ['s', 'b']);
  // 换一层看同一份计划：s 里面的 x、y 是本层节点
  const inS = { ...input, path: [{ nodeId: 's', subgraphId: 'S' }] };
  assert.deepEqual([willCompute(inS, 'x'), willCompute(inS, 'y')], [false, true]);
});
