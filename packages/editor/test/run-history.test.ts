// 调参记录（lib/runHistory、store/runHistory）：两次运行之间改了什么、读数比上一次变了多少、记哪几种运行。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { autoRunTargetsReady, paramEditTargets } from '../src/lib/autoRun.ts';
import {
  changeCount,
  diffRuns,
  diffText,
  pendingBase,
  previousChain,
  previousReading,
  previousReadingIn,
  readingBefore,
  runReadingsOf,
  shortValue,
} from '../src/lib/runHistory.ts';
import type { RunReading, RunRecord } from '../src/lib/runHistory.ts';
import type { NodeExecution } from '../src/store/execution.ts';
import { MAX_RUN_RECORDS, useRunHistoryStore } from '../src/store/runHistory.ts';
import type { OutputStat } from '../src/types/execution.ts';
import type { GraphDoc, GraphNode } from '../src/types/graph.ts';
import type { OperatorDesc, Param } from '../src/types/manifest.ts';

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
  [
    'filter.voxel_grid',
    desc('filter.voxel_grid', '体素降采样', [
      { name: 'leafSize', label: 'Leaf Size', type: 'vec3f', default: [0.01, 0.01, 0.01] },
      { name: 'minPoints', label: '', type: 'int', default: 1 },
    ]),
  ],
  [
    'gen.synthetic',
    desc('gen.synthetic', '合成点云', [
      { name: 'pointCount', label: 'Point Count', type: 'int', default: 30000 },
    ]),
  ],
]);

const run = (over: Partial<RunRecord>): RunRecord => ({
  seq: 0,
  runId: '',
  at: 0,
  doc: base,
  params: undefined,
  recipe: null,
  targets: [],
  status: 'ok',
  durationMs: null,
  readings: [],
  ...over,
});

const base: GraphDoc = {
  schemaVersion: 1,
  id: 'd',
  nodes: [
    { id: 'g', op: 'gen.synthetic', params: {} },
    {
      id: 'v',
      op: 'filter.voxel_grid',
      params: { leafSize: [0.02, 0.02, 0.02] },
      ui: { title: '粗降采样' },
    },
  ],
  edges: [],
  params: { thr: { type: 'float', default: 1, label: '阈值', binds: [] } },
};
const withNodes = (nodes: GraphNode[], extra: Partial<GraphDoc> = {}): GraphDoc => ({
  ...base,
  nodes,
  ...extra,
});

test('调参比较与自动运行：同一改动的差异文本、补跑目标、共享定义和基线回退', () => {
  const rec = (doc: GraphDoc, params: Record<string, unknown> = { thr: 1 }) => ({ doc, params });
  const prev = rec(base);
  const cases: [string, ReturnType<typeof rec>, string, string[], string[]?][] = [
    // [说明, 后一次, 差异文本, 补跑节点, 变更的图参数]
    ['没改', prev, '参数没变', []],
    [
      '稀疏存储里写上缺省值不算改',
      rec(withNodes([{ ...base.nodes[0]!, params: { pointCount: 30000 } }, base.nodes[1]!])),
      '参数没变',
      [],
    ],
    [
      '移动和改名',
      rec(
        withNodes([
          { ...base.nodes[0]!, ui: { position: { x: 9, y: 9 }, title: 'x' } },
          base.nodes[1]!,
        ]),
      ),
      '参数没变',
      [],
    ],
    [
      '改一个参数',
      rec(
        withNodes([
          base.nodes[0]!,
          { ...base.nodes[1]!, params: { leafSize: [0.03, 0.03, 0.03] } },
        ]),
      ),
      '粗降采样 · Leaf Size [0.02, 0.02, 0.02] → [0.03, 0.03, 0.03]',
      ['v'],
    ],
    [
      '参数没有 label 用名字',
      rec(
        withNodes([
          base.nodes[0]!,
          { ...base.nodes[1]!, params: { ...base.nodes[1]!.params, minPoints: 3 } },
        ]),
      ),
      '粗降采样 · minPoints 1 → 3',
      ['v'],
    ],
    [
      '静音',
      rec(withNodes([{ ...base.nodes[0]!, bypass: true }, base.nodes[1]!])),
      '静音 合成点云',
      ['g'],
    ],
    [
      '删一个、加一个',
      rec(withNodes([base.nodes[1]!, { id: 'g2', op: 'gen.synthetic', params: {} }])),
      '加了 合成点云；删了 合成点云',
      [],
    ],
    [
      '图参数（配方叠上去之后的取值）',
      rec(base, { thr: 2.5 }),
      '图参数 · 阈值 1 → 2.5',
      [],
      ['thr'],
    ],
    [
      '多了写「等 N 处」',
      rec(
        withNodes([
          { ...base.nodes[0]!, params: { pointCount: 9 }, bypass: true },
          { ...base.nodes[1]!, params: { leafSize: [1, 1, 1], minPoints: 2 } },
        ]),
        { thr: 3 },
      ),
      '合成点云 · Point Count 30000 → 9；粗降采样 · Leaf Size [0.02, 0.02, 0.02] → [1, 1, 1]；粗降采样 · minPoints 1 → 2 等 5 处',
      ['g', 'v'],
      ['thr'],
    ],
  ];
  for (const [name, next, want, nodes, graphParams = []] of cases) {
    assert.equal(diffText(diffRuns(prev, next, ops)), want, name);
    assert.deepEqual(
      paramEditTargets(base, next.doc, prev.params, next.params, ops),
      { nodes, graphParams },
      name,
    );
  }
  const promoted = withNodes([base.nodes[0]!, { ...base.nodes[1]!, params: {} }], {
    params: {
      ...base.params,
      size: { type: 'vec3f', default: [0.02, 0.02, 0.02], binds: ['v.leafSize'] },
    },
  });
  const values = { ...prev.params, size: [0.02, 0.02, 0.02] };
  for (const [count, nodes] of [
    [30000, []],
    [7, ['g']],
  ] as const) {
    const next = {
      ...promoted,
      nodes: [{ ...promoted.nodes[0]!, params: { pointCount: count } }, promoted.nodes[1]!],
    };
    assert.deepEqual(
      paramEditTargets(base, next, prev.params, values, ops),
      { nodes, graphParams: [] },
      '纳入配方不算改动，同一步的其他参数照常补跑',
    );
  }

  const shared = (leaf: number): GraphDoc => ({
    ...base,
    nodes: [
      { id: 'L', op: 'sub:s', params: {} },
      { id: 'R', op: 'sub:s', params: {} },
    ],
    subgraphs: {
      s: {
        name: 'S',
        nodes: [{ id: 'v', op: 'filter.voxel_grid', params: { leafSize: [leaf, leaf, leaf] } }],
        edges: [],
        inputs: [],
        outputs: [],
        params: [],
      },
    },
  });
  const subOps = new Map([...ops, ['sub:s', desc('sub:s', 'S', [])]]);
  const from = shared(0.02);
  const to = shared(0.03);
  assert.equal(
    diffRuns(rec(from), rec(to), subOps).changes.length,
    1,
    '两个实例里是同一个节点：改一处只算一处',
  );
  const changes = paramEditTargets(from, to, prev.params, prev.params, subOps);
  assert.deepEqual(
    changes,
    { nodes: ['L/v', 'R/v'], graphParams: [] },
    '共享定义只改一次，两个实例都补跑',
  );
  const lifted = structuredClone(from);
  lifted.subgraphs!.s!.params = [
    {
      name: 'size',
      type: 'vec3f',
      default: [0.02, 0.02, 0.02],
      binds: [{ node: 'v', param: 'leafSize' }],
    },
  ];
  lifted.subgraphs!.s!.nodes[0]!.params = {};
  assert.deepEqual(
    paramEditTargets(from, lifted, prev.params, prev.params, subOps),
    { nodes: [], graphParams: [] },
    '提升为子图参数不补跑',
  );
  const bound: GraphDoc = {
    ...base,
    nodes: [...base.nodes, ...to.nodes],
    subgraphs: to.subgraphs!,
    params: { thr: { type: 'int', default: 1, binds: ['v.minPoints'] } },
  };
  const edits = { nodes: ['v', 'g', 'L/v', 'R'], graphParams: ['thr'] };
  assert.deepEqual(
    autoRunTargetsReady(
      bound,
      edits,
      new Map([
        ['v', { state: 'done' }],
        ['g', { state: 'idle' }],
        ['L/v', { state: 'error' }],
        ['R/v', { state: 'skipped' }],
      ]),
    ),
    { nodes: ['v', 'L/v', 'R'], graphParams: ['thr'] },
    'idle 不补跑，子图按内部节点状态判断',
  );
  assert.deepEqual(
    autoRunTargetsReady(bound, edits, new Map([['g', { state: 'done' }]])),
    { nodes: ['g'], graphParams: [] },
    '图参数绑定的节点没跑过，不补跑',
  );
  assert.equal(shortValue('x'.repeat(40)).length, 24, '长字符串截短');
  assert.equal(shortValue(true), '开');
  const r = (runId: string, status: RunRecord['status']) => run({ runId, status });
  const records = [r('p', 'running'), r('c', 'cancelled'), r('b', 'error'), r('a', 'ok')];
  const baselines: [string, string | null, string][] = [
    // [说明, 屏幕上是哪一次的结果, 期望跟哪一次比]
    ['屏幕上就是 a', 'a', 'a'],
    ['出错的那一次也算跑完', 'b', 'b'],
    ['屏幕上是预览（不在记录里）', 'preview', 'b'],
    ['屏幕上那次被取消了', 'c', 'b'],
    ['还在跑', 'p', 'b'],
    ['还没有结果', null, 'b'],
  ];
  for (const [name, shown, want] of baselines)
    assert.equal(pendingBase(records, shown)?.runId ?? null, want, name);
  assert.equal(
    pendingBase([r('c', 'cancelled'), r('p', 'running')], 'c'),
    null,
    '一条跑完的都没有',
  );
  const d = diffRuns(
    rec(base),
    rec(
      withNodes([
        { ...base.nodes[0]!, bypass: true },
        { ...base.nodes[1]!, params: { leafSize: [0.03, 0.03, 0.03] } },
      ]),
      { thr: 2 },
    ),
    ops,
  );
  assert.deepEqual(
    [changeCount(d), d.changes.map((c) => [c.id, c.name, c.param])],
    [
      3,
      [
        ['v', 'leafSize', 'Leaf Size'],
        ['gp:thr', 'thr', '阈值'],
      ],
    ],
    '两个参数 + 一处静音；带着参数名（改回去要用）',
  );
});

test('调参记录：读数按 id、端口排好，比上一次找同一个；预览与单节点运行不记，最多留 50 次', () => {
  const m = (port: string, value: number | null, verdict: string): OutputStat => ({
    port,
    type: 'Measurement',
    elementCount: 1,
    value: { kind: 'Measurement', value, unit: 'mm', verdict },
  });
  const nodes = new Map<string, NodeExecution>([
    [
      's/b',
      {
        state: 'done',
        errors: [],
        stats: { outputsAvailable: true, outputs: [m('gap', 3.5, 'ok')] },
      },
    ],
    [
      'a',
      {
        state: 'done',
        errors: [],
        stats: {
          outputsAvailable: true,
          outputs: [
            m('flush', Number.NaN, ''),
            { port: 'cloud', type: 'PointCloud', elementCount: 10 },
          ],
        },
      },
    ],
    ['c', { state: 'error', errors: [] }],
  ]);
  const readings = runReadingsOf(nodes);
  assert.deepEqual(readings, [
    { id: 'a', port: 'flush', value: null, unit: 'mm', verdict: null },
    { id: 's/b', port: 'gap', value: 3.5, unit: 'mm', verdict: 'ok' },
  ]);
  assert.equal(
    previousReading(run({ readings }), { id: 's/b', port: 'gap' } as RunReading)?.value,
    3.5,
  );
  assert.equal(previousReading(undefined, readings[0]!), null);
  const gapAt = (v: number): RunReading[] => [
    { id: 's/b', port: 'gap', value: v, unit: 'mm', verdict: null },
  ];
  const recs = [
    run({ status: 'ok', readings: gapAt(0.61) }),
    run({ status: 'cancelled', readings: [] }),
    run({ status: 'ok', readings: [] }),
    run({ status: 'ok', readings: gapAt(0.5) }),
  ];
  assert.equal(
    previousReadingIn(recs, 0, recs[0]!.readings[0]!)?.value,
    0.5,
    '被顶掉的、没算它的都跳过，比的是 0.5',
  );
  assert.equal(previousReadingIn(recs, 3, recs[3]!.readings[0]!), null, '最早的那一次没有上一次');
  // 定了基准：读数与基准比（不是与上一次）；基准自己那一行照旧与上一次比
  const withBase = [
    run({ seq: 4, status: 'ok', readings: gapAt(0.61) }),
    run({ seq: 3, status: 'ok', readings: gapAt(0.7) }),
    run({ seq: 2, status: 'ok', readings: gapAt(0.5) }),
  ];
  assert.deepEqual(
    readingBefore(withBase, 0, withBase[0]!, withBase[2], withBase[0]!.readings[0]!),
    {
      reading: withBase[2]!.readings[0]!,
      label: '基准 #2',
    },
  );
  assert.deepEqual(readingBefore(withBase, 0, withBase[0]!, undefined, withBase[0]!.readings[0]!), {
    reading: withBase[1]!.readings[0]!,
    label: '上一次',
  });
  assert.equal(
    readingBefore(withBase, 2, withBase[2]!, withBase[2], withBase[2]!.readings[0]!).label,
    '上一次',
    '基准自己那一行',
  );
  // 基准被挤出 50 条时接在最后、不连号：不是谁的「上一次」
  assert.deepEqual(
    previousChain([run({ seq: 9 }), run({ seq: 8 }), run({ seq: 1 })]).map((r) => r.seq),
    [9, 8],
  );
  assert.deepEqual(
    previousChain([run({ seq: 9 }), run({ seq: 8 }), run({ seq: 7 })]).map((r) => r.seq),
    [9, 8, 7],
  );

  const h = () => useRunHistoryStore.getState();
  h().clear();
  h().begin('r-preview', base, {}, null, { preview: true });
  h().begin('r-iso', base, {}, null, { isolate: ['v'] });
  assert.equal(h().records.length, 0, '预览、单节点运行不记');
  h().begin('r1', base, { thr: 1 }, '夜班', { targets: ['v'] });
  h().planned('r1', ['a', 's/b']);
  h().finish('r1', 'ok', 120, nodes);
  h().finish('gone', 'ok', 1, nodes);
  assert.deepEqual(
    h().records.map((r) => [r.seq, r.status, r.durationMs, r.recipe, r.targets, r.readings.length]),
    [[1, 'ok', 120, '夜班', ['v'], 2]],
  );
  // 运行到某个节点：节点表里留着上一次别的节点，只记这一次计划里的；被下一次顶掉的记成取消
  h().begin('r2', base, {}, null, { targets: ['s/b'] });
  h().planned('r2', ['s/b']);
  h().begin('r3', base, {}, null, {});
  h().finish('r2', 'ok', 5, nodes);
  assert.deepEqual(
    h()
      .records.slice(0, 2)
      .map((r) => [r.runId, r.status, r.readings.map((x) => x.id)]),
    [
      ['r3', 'running', []],
      ['r2', 'ok', ['s/b']],
    ],
    'r2 的收场后到也照样记上；只记计划里的 s/b',
  );
  h().begin('r4', base, {}, null, {});
  assert.equal(h().records[1]!.status, 'cancelled', 'r3 一直没收场就被 r4 顶掉：记成取消');
  h().begin('p', base, {}, null, { preview: true });
  assert.deepEqual(
    [h().records[0]!.runId, h().records[0]!.status],
    ['r4', 'cancelled'],
    '被预览顶掉的也记成取消（预览自己不记）',
  );
  h().begin('r5', base, {}, null, { targets: ['s/b'] });
  h().finish('r5', 'error', 3, nodes);
  assert.deepEqual(
    h().records[0]!.readings,
    [],
    '运行到某处、没收到 run_started（编译就失败了）：节点表里的是上一次的，不记',
  );
  // 基准：只能定在记着的那几次上；不随 50 条的上限被挤掉（占掉最后一个位置）
  h().setBaseline('nope');
  assert.equal(h().baseline, null, '没有这一次：不定');
  h().setBaseline('r1');
  for (let i = 0; i < MAX_RUN_RECORDS + 5; i += 1) h().begin(`x${i}`, base, {}, null, {});
  assert.equal(h().records.length, MAX_RUN_RECORDS, '只留最近 50 次');
  assert.equal(
    h().records[0]!.seq,
    5 + MAX_RUN_RECORDS + 5,
    '新的在前，序号接着数（r1–r5 之后又 55 次）',
  );
  assert.deepEqual(
    [h().records.at(-1)!.runId, h().baseline],
    ['r1', 'r1'],
    '基准 r1 留在最后一个位置',
  );
  h().clear();
  assert.deepEqual(
    [h().records.length, h().seq, h().baseline],
    [0, 0, null],
    '换一张图清空、序号从头数、基准也清掉',
  );
});
