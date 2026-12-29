// 主预览按节点的输出类型选内容（lib/viewRule）：点云场景还是值的表格。
// 纯逻辑；连线查看器按端口选视图的那半（defaultViewFor）由 e2e peek.mjs / measure-build.mjs 走真界面。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Color, type BufferGeometry, type Line, type LineBasicMaterial } from 'three';

import {
  formatOutputValue,
  readingsOf,
  sortSummaryOutputs,
  verdictTally,
  worstTone,
} from '../src/lib/outputs.ts';
import { compareContentFor, viewerContentFor, type ViewerContent } from '../src/lib/viewRule.ts';
import { poseLines } from '../src/lib/resultShapes.ts';
import { RAMPS, type RampName } from '../src/lib/ramps.ts';
import type { ViewPreset } from '../src/lib/viewFit.ts';
import type { ManualRanges, ViewerPrefs } from '../src/lib/viewPrefs.ts';
import type { GraphDoc } from '../src/types/graph.ts';
import type {
  CloudPayload,
  OutputState,
  OutputStat,
  OutputValue,
  SummaryOutput,
} from '../src/types/execution.ts';
import { decodeIndices } from '../src/types/execution.ts';
import type { OperatorDesc, Port } from '../src/types/manifest.ts';

const bundles = [
  {
    kind: 't.ScanPair',
    fields: [
      { name: 'primary', type: 'PointCloud' },
      { name: 'meta', type: 'Record' },
      { name: 'merged', type: 'PointCloud' },
    ],
  },
  {
    kind: 't.Info',
    fields: [
      { name: 'info', type: 'Record' },
      { name: 'm', type: 'Measurement' },
    ],
  },
  {
    kind: 't.Rois',
    fields: [
      { name: 'datum', type: 'Box2D' },
      { name: 'info', type: 'Record' },
    ],
  },
];

test('预览内容与底图选择：可画端口、Bundle 字段、上游连线和报错端口优先级', async () => {
  const cases: [string, string[], ViewerContent, string[]?][] = [
    // [说明, 输出类型, 期望, 输入类型（可选）]
    ['点云', ['PointCloud'], 'cloud'],
    ['只有 2D 几何：叠在上游借来的底图上', ['Box2D', 'Line2D'], 'cloud'],
    ['Indices 指向一片云，底图有意义', ['Indices', 'Plane'], 'cloud'],
    ['点云 + 量测：点云优先', ['PointCloud', 'Measurement'], 'cloud'],
    ['只有 Record（字符串 / JSON）', ['Record'], 'value'],
    ['量测与平面', ['Measurement', 'Plane'], 'value'],
    ['张量在主预览里只看得到值', ['Tensor'], 'value'],
    ['输出图像：图像模式', ['Image'], 'image'],
    [
      '图像域的像素几何（找圆 / 区域统计）：画在输入那张图上',
      ['Measurement', 'Box2D'],
      'image',
      ['Image', 'Image'],
    ],
    ['输入是图像、输出是点云（深度图转点云）：点云优先', ['PointCloud'], 'cloud', ['Image']],
    ['没有图像的 2D 几何照旧叠在点云底图上', ['Box2D'], 'cloud', ['PointCloud']],
    ['Bundle 里有点云字段', ['Bundle<t.ScanPair>'], 'cloud'],
    ['Bundle 里有 2D 几何字段', ['Bundle<t.Rois>'], 'cloud'],
    ['Bundle 里全是值', ['Bundle<t.Info>'], 'value'],
    ['不认识的 Bundle 按老行为走点云场景', ['Bundle<t.Unknown>'], 'cloud'],
    ['Any 还没跑过，类型未知：按老行为', ['Any', 'Record'], 'cloud'],
    ['没有输出端口', [], 'cloud'],
  ];
  const wrong = cases
    .map(([name, types, want, inputs]) => [name, viewerContentFor(types, bundles, inputs), want])
    .filter(([, got, want]) => got !== want);
  assert.deepEqual(wrong, [], '说明 / 实际 / 期望');

  const got = (
    [
      ['cloud', 'cloud'],
      ['cloud', 'value'],
      ['value', 'cloud'],
      ['value', 'value'],
    ] satisfies [ViewerContent, ViewerContent][]
  ).map(([a, b]) => compareContentFor(a, b));
  assert.deepEqual(got, ['cloud', 'cloud', 'cloud', 'value']);
  const pose: OutputStat = {
    port: 'instances',
    type: 'Record',
    elementCount: 1,
    value: {
      kind: 'Record',
      type: 'vision.Pose3D.v1',
      data: {
        id: 'fixture',
        frame: 'world',
        unit: 'm',
        position: [1024, 0, 0],
        size: [0.001, 0.002, 0.003],
        rotation: [0, 0, 0, 1],
      },
    },
  };
  assert.equal(viewerContentFor(['Record'], undefined, [], [pose]), 'cloud');
  assert.equal(viewerContentFor(['Record'], undefined, ['Image'], [pose]), 'image');
  const lines = poseLines([pose], null) as Line<BufferGeometry, LineBasicMaterial>[];
  assert.equal(lines.length, 4);
  const x = lines[0]!.geometry.getAttribute('position');
  assert.ok(
    Math.abs(x.getX(1) - x.getX(0) - 0.001) < 1e-9,
    'local geometry retains mm extent at a 1024 m origin',
  );
  assert.equal(lines[0]!.userData.frame, 'world');
  assert.equal(
    poseLines([pose], { sourceCloudId: '1' } as CloudPayload).length,
    0,
    'unframed clouds cannot silently align poses',
  );
  for (const line of lines) {
    line.geometry.dispose();
    line.material.dispose();
  }
  const buffer = new ArrayBuffer(24);
  const header = new DataView(buffer);
  header.setUint32(0, 0x5849594c, true);
  header.setBigUint64(16, 18446744073709551614n, true);
  assert.equal(decodeIndices(buffer).sourceCloudIdString, '18446744073709551614');
  await checkCloudPorts();
});

// 换了一片云要不要重新取景（lib/viewFit）。修前每片新云都取景：重跑、在链上逐个点节点都把视角拉回斜 45°
test('取景几何：坐标系变化、网格档位与标准视角保持转心和距离', async () => {
  const { sameFrame, gridSpec, ISO_DIR, presetPosition } = await import('../src/lib/viewFit.ts');
  const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => [
    x0,
    y0,
    z0,
    x1,
    y1,
    z1,
  ];
  const base = box(0, 0, 0, 10, 10, 2);
  const frameCases: [string, number[], boolean][] = [
    ['同一片', base, true],
    ['抽稀之后小一圈', box(0.2, 0.1, 0, 9.8, 9.9, 1.9), true],
    ['只截了一部分（大小差 3 倍）', box(0, 0, 0, 3.5, 3.5, 1), true],
    ['平移 100 m', box(100, 0, 0, 110, 10, 2), false],
    ['放大 1000 倍', box(0, 0, 0, 10000, 10000, 2000), false],
    ['小到 1/10（差 10 倍）', box(0, 0, 0, 1, 1, 0.2), false],
    ['退化成一个点、与一片云', box(5, 5, 1, 5, 5, 1), false],
  ];
  for (const [name, other, want] of frameCases) assert.equal(sameFrame(base, other), want, name);

  const gridCases: [string, ArrayLike<number>, number | null, number, string][] = [
    // [说明, 包围盒, 上一次的格子, 期望的格子, 期望的文字]
    ['1.2 m 的云', [0, 0, 0, 1.2, 0.5, 0.25], null, 0.1, '格 100 mm'],
    [
      '±5 cm（Float32 的尾巴不露出来）',
      Float32Array.from([-0.05, -0.05, 0, 0.05, 0.05, 0.02]),
      null,
      0.01,
      '格 10 mm',
    ],
    [
      'x≈1000 处的 12 mm 小零件',
      Float32Array.from([1000, 0, 0, 1000.012, 0.008, 0.003]),
      null,
      0.001,
      '格 1 mm',
    ],
    ['12 km', [0, 0, 0, 12000, 500, 30], null, 1000, '格 1000 m'],
    ['一个点', [1, 2, 3, 1, 2, 3], null, 0.001, '格 1 mm'],
    ['竖着的一条线（XY 没有跨度）', [0, 0, 0, 0, 0, 2], null, 0.2, '格 200 mm'],
    ['没重新取景：云上还有 6–40 格就不换档', [0, 0, 0, 0.0999, 0.05, 0], 0.01, 0.01, '格 10 mm'],
    ['没重新取景：差太远了照样换档', [0, 0, 0, 0.8, 0.5, 0], 0.01, 0.05, '格 50 mm'],
  ];
  const wrong: unknown[] = [];
  for (const [name, b, keep, cell, text] of gridCases) {
    const g = gridSpec(b, keep);
    if (!g || Math.abs(g.cell - cell) > cell * 1e-9 || g.text !== text) {
      wrong.push([name, g && { cell: g.cell, text: g.text }, { cell, text }]);
      continue;
    }
    // 中心落在整格上、格数是偶数（每条线都在整格坐标上）、四周至少多出一格、铺在最低点下面一丝
    const onCell = g.center.every((c) => Math.abs(c / g.cell - Math.round(c / g.cell)) < 1e-6);
    const half = (g.cell * g.divisions) / 2;
    const covers =
      g.center[0] - half <= b[0]! - g.cell + 1e-9 &&
      g.center[0] + half >= b[3]! + g.cell - 1e-9 &&
      g.center[1] - half <= b[1]! - g.cell + 1e-9 &&
      g.center[1] + half >= b[4]! + g.cell - 1e-9;
    const under = g.z <= b[2]! && g.z >= b[2]! - g.cell / 100;
    if (!onCell || g.divisions % 2 !== 0 || !covers || !under) wrong.push([name, g, '不变式']);
  }
  assert.deepEqual(wrong, [], '说明 / 实际 / 期望');
  assert.equal(gridSpec([NaN, 0, 0, 1, 1, 1]), null, 'NaN：不动');

  const target: [number, number, number] = [1, 2, 3];
  const from: [number, number, number] = [4, -2, 3]; // 离转心 5
  const unit = (v: readonly number[]) => {
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const iso = unit(ISO_DIR);
  const presetCases: [ViewPreset, number[]][] = [
    // [视角, 期望的方向（从转心指向相机）]
    ['front', [0, -1, 0]],
    ['side', [1, 0, 0]],
    ['iso', iso],
  ];
  for (const [view, dir] of presetCases) {
    const p = presetPosition(view, target, from);
    const got = unit([p[0] - target[0], p[1] - target[1], p[2] - target[2]]);
    assert.ok(
      got.every((v, i) => Math.abs(v - dir[i]!) < 1e-9),
      `${view}：${got.join(',')}`,
    );
    assert.ok(Math.abs(Math.hypot(p[0] - 1, p[1] - 2, p[2] - 3) - 5) < 1e-9, `${view}：距离不变`);
  }
  const top = presetPosition('top', target, from);
  assert.ok(
    top[0] === 1 && top[1] < 2 && top[1] > 1.99 && top[2] > 7.99,
    `俯视：正上方、往 −Y 偏一丝（屏幕上方 = +Y）：${top.join(',')}`,
  );
});

// 预览的显示设置（lib/viewPrefs）：读回存着的那一份时逐项校验；手动着色范围按着色模式分开记
test('显示偏好：损坏项和读写失败回退、着色范围隔离、色带处理 NaN', async () => {
  const {
    DEFAULT_VIEWER_PREFS: d,
    parseViewerPrefs,
    loadViewerPrefs,
    rangeFor,
    withRangeAuto,
    withRangeEnd,
    rangeDigits,
    roundTo,
    VIEWER_PREFS_KEY,
  } = await import('../src/lib/viewPrefs.ts');
  const good: ViewerPrefs = { shading: 'height', ramp: 'jet', pointSize: 2.4, maxPoints: 500_000 };
  const cases: [string, unknown, ViewerPrefs][] = [
    ['没存过', null, d],
    ['是数组', [1, 2], d],
    ['全对', good, good],
    ['未知的着色名', { ...good, shading: 'rainbow' }, { ...good, shading: d.shading }],
    ['原型链上的名字不算', { ...good, ramp: 'toString' }, { ...good, ramp: d.ramp }],
    ['点大小越界：夹到 0.5–6', { ...good, pointSize: 40 }, { ...good, pointSize: 6 }],
    ['点大小不是数', { ...good, pointSize: 'big' }, { ...good, pointSize: d.pointSize }],
    ['显示点数不在可选项里', { ...good, maxPoints: 123 }, { ...good, maxPoints: d.maxPoints }],
  ];
  for (const [name, stored, want] of cases) assert.deepEqual(parseViewerPrefs(stored), want, name);

  for (const name of Object.keys(RAMPS) as RampName[]) {
    const prefs = parseViewerPrefs({ ...good, ramp: name });
    assert.equal(prefs.ramp, name);
    const low = new Color();
    const nan = new Color();
    RAMPS[prefs.ramp](0, low);
    RAMPS[prefs.ramp](Number.NaN, nan);
    assert.deepEqual(nan.toArray(), low.toArray(), name + '：空像素或缺测槽用色带低端颜色');
  }
  const autoI: [number, number] = [0, 255];
  const autoH: [number, number] = [-1, 3];
  let m: ManualRanges = {};
  assert.deepEqual(rangeFor(m, 'intensity', autoI), { range: autoI, auto: true });
  m = withRangeEnd(m, 'intensity', 1, 100, autoI);
  assert.deepEqual(
    rangeFor(m, 'intensity', autoI),
    { range: [0, 100], auto: false },
    '填上界：下界取当时的自动值',
  );
  assert.deepEqual(
    rangeFor(m, 'height', autoH),
    { range: autoH, auto: true },
    '切到高度：还是高度自己的自动范围',
  );
  m = withRangeEnd(m, 'height', 0, 0.5, autoH);
  m = withRangeAuto(m, 'height');
  assert.deepEqual(
    [rangeFor(m, 'height', autoH).auto, rangeFor(m, 'intensity', autoI).range],
    [true, [0, 100]],
    '高度回到自动，强度那一份还在',
  );
  assert.equal(withRangeAuto(m, 'normal'), m, '本来就是自动：原样返回');

  // 范围框的小数位随跨度走（米为单位）：亚毫米的高度范围两端不能显示成同一个数，取整差不过跨度的千分之一
  for (const [lo, hi, want] of [
    [0, 255, 3],
    [0, 1, 3],
    [0.0101, 0.0104, 7],
    [-0.0003, 0.0004, 7],
    [5, 5, 3],
    [0, Infinity, 3],
  ] satisfies [number, number, number][]) {
    assert.equal(rangeDigits(lo, hi), want, `${lo}–${hi}`);
  }
  const digits = rangeDigits(0.0101, 0.0104);
  assert.ok(roundTo(0.0101, digits) < roundTo(0.0104, digits), '两端显示得出差别');

  const { readStoredBool, writeStoredBool } = await import('../src/lib/prefs.ts');
  const stored = { shading: 'height', ramp: 'gray', pointSize: 3, maxPoints: 500_000 };
  const mem = new Map([[VIEWER_PREFS_KEY, JSON.stringify(stored)]]);
  const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let restoreUi = () => {};
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: unknown) => mem.set(k, String(v)),
      removeItem: (k: string) => mem.delete(k),
    },
    configurable: true,
    writable: true,
  });
  try {
    // 这个文件里别处没引过 ui store：这里才第一次加载，初值就从上面这份存储里读
    const { useUiStore } = await import('../src/store/ui.ts');
    const uiBefore = useUiStore.getState();
    restoreUi = () => useUiStore.setState(uiBefore, true);
    assert.deepEqual(useUiStore.getState().viewerPrefs, stored);
    useUiStore.getState().setViewerPrefs({ pointSize: 2 });
    assert.deepEqual(JSON.parse(mem.get(VIEWER_PREFS_KEY)!), { ...stored, pointSize: 2 });
    mem.set(VIEWER_PREFS_KEY, '{oops');
    assert.deepEqual(loadViewerPrefs(), d, '存着的不是 JSON：整份当没有');

    assert.equal(readStoredBool('k'), null, '没存过');
    writeStoredBool('k', false);
    assert.deepEqual([mem.get('k'), readStoredBool('k')], ['0', false]);
    writeStoredBool('k', true);
    assert.equal(readStoredBool('k'), true);
    for (const bad of ['true', '', '2']) {
      mem.set('k', bad);
      assert.equal(readStoredBool('k'), null, `存的是 ${JSON.stringify(bad)}`);
    }
    Object.assign(globalThis.localStorage, {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    });
    assert.equal(readStoredBool('k'), null, '读不到');
    writeStoredBool('k', true); // 写不进：不抛
    assert.deepEqual(loadViewerPrefs(), d, '无法访问存储时使用默认显示设置');
  } finally {
    restoreUi();
    if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

async function checkCloudPorts() {
  const { cloudPortsOf, findBaseCloud } = await import('../src/lib/basecloud.ts');
  const port = (name: string, type: string): Port => ({ name, type });
  const op = (id: string, inputs: Port[], outputs: Port[]): OperatorDesc => ({
    id,
    version: '1',
    label: id,
    category: 'test',
    inputs,
    outputs,
    params: [],
  });
  const ops = new Map(
    [
      op(
        'seg.extract',
        [port('cloud', 'PointCloud')],
        [port('selected', 'PointCloud'), port('rest', 'PointCloud')],
      ),
      op('io.pair', [], [port('info', 'Record'), port('pair', 'Bundle<t.ScanPair>')]),
      op('fit.line', [port('cloud', 'PointCloud')], [port('line', 'Line2D')]),
      op(
        'm.flush',
        [port('base', 'PointCloud'), port('ref', 'PointCloud'), port('hint', 'Line2D')],
        [port('value', 'Measurement')],
      ),
    ].map((o) => [o.id, o] as const),
  );
  for (const [opId, want] of [
    ['seg.extract', ['selected', 'rest']],
    ['io.pair', ['pair.primary', 'pair.merged']],
    ['fit.line', []],
    ['no.such', []],
  ] satisfies [string, string[]][]) {
    assert.deepEqual(cloudPortsOf(ops, opId, bundles), want, opId);
  }

  const doc = (fromPort: string, source = 'seg.extract'): GraphDoc => ({
    schemaVersion: 1,
    id: 'g',
    nodes: [
      { id: 'x', op: source, params: {} },
      { id: 'f', op: 'fit.line', params: {} },
    ],
    edges: [{ id: 'e', from: { node: 'x', port: fromPort }, to: { node: 'f', port: 'cloud' } }],
  });
  for (const [source, port, expected] of [
    ['seg.extract', 'rest', 'rest'],
    ['seg.extract', 'selected', 'selected'],
    ['io.pair', 'pair', 'pair.merged'],
  ] as const) {
    const outputTypes = ops.get(source)!.outputs.map((p) => p.type);
    assert.equal(viewerContentFor(outputTypes, bundles), 'cloud', source);
    const hit = findBaseCloud(doc(port, source), [], 'f', ops, bundles);
    assert.deepEqual([hit?.resolved.port, hit?.direct], [expected, true], source + '.' + port);
  }

  // 两个点云输入的量测节点出错：报错指着哪个口就画那个口接的云；没指、指的口没接东西都照旧按声明顺序取第一个
  const two: GraphDoc = {
    schemaVersion: 1,
    id: 'g',
    nodes: [
      { id: 'a', op: 'seg.extract', params: {} },
      { id: 'b', op: 'seg.extract', params: {} },
      { id: 'm', op: 'm.flush', params: {} },
    ],
    edges: [
      { id: 'e1', from: { node: 'a', port: 'selected' }, to: { node: 'm', port: 'base' } },
      { id: 'e2', from: { node: 'b', port: 'rest' }, to: { node: 'm', port: 'ref' } },
    ],
  };
  for (const [via, want] of [
    [undefined, 'a.selected'],
    ['ref', 'b.rest'],
    ['base', 'a.selected'],
    ['hint', 'a.selected'],
    ['nope', 'a.selected'],
  ] satisfies [string | undefined, string][]) {
    const hit = findBaseCloud(two, [], 'm', ops, bundles, via)?.resolved;
    assert.equal(hit ? `${hit.nodeId}.${hit.port}` : null, want, `viaPort=${via}`);
  }
  // 直接接在输入口上的才叫「它的输入」：几何节点隔一跳借来的是上游的云（栏上写「上游」不写「输入」）
  assert.equal(
    findBaseCloud(two, [], 'm', ops, bundles)?.direct,
    true,
    'm 的 base 口直接接着 a.selected',
  );
  const hop: GraphDoc = {
    schemaVersion: 1,
    id: 'g',
    nodes: [
      { id: 'x', op: 'seg.extract', params: {} },
      { id: 'f', op: 'fit.line', params: {} },
      { id: 'g', op: 'fit.line', params: {} },
    ],
    edges: [
      { id: 'e1', from: { node: 'x', port: 'selected' }, to: { node: 'f', port: 'cloud' } },
      { id: 'e2', from: { node: 'f', port: 'line' }, to: { node: 'g', port: 'cloud' } },
    ],
  };
  const upstream = findBaseCloud(hop, [], 'g', ops, bundles);
  assert.deepEqual(
    [upstream?.localId, upstream?.direct],
    ['x', false],
    'g 的输入是 f 的直线：找到的 x 的云隔了一跳',
  );
}

test('量测读数：节点底栏写四位有效数字 + 单位与判定，悬停有全文；运行收尾里有问题的在上', () => {
  const m = (port: string, value: number | null, extra: Partial<OutputValue> = {}): OutputStat => ({
    port,
    type: 'Measurement',
    elementCount: 1,
    value: { kind: 'Measurement', value, unit: 'mm', ok: true, ...extra },
  });
  const outputs: OutputStat[] = [
    { port: 'cloud', type: 'PointCloud', elementCount: 1200 },
    m('gap', 3.78381, { verdict: 'ok', nominal: 3.5, lower: 3, upper: 4 }),
    m('flush', 9.25, { verdict: 'high' }),
    m('angle', null, { ok: false, message: '两侧交叉' }),
    m('raw', 0.12345),
  ];
  const got = readingsOf(outputs).map((r) => [r.port, r.text, r.verdict, r.tone]);
  assert.deepEqual(got, [
    ['gap', '3.784 mm', 'ok', 'ok'],
    ['flush', '9.25 mm', 'high', 'ng'],
    ['angle', '未测出', null, null],
    ['raw', '0.1235 mm', null, null],
  ]);
  assert.equal(
    readingsOf(outputs)[0]!.title,
    'gap = 3.78381 mm（ok）；标称 3.5，下限 3，上限 4',
    '悬停是六位有效数字与上下限',
  );
  assert.deepEqual(
    readingsOf([{ port: 'cloud', type: 'PointCloud', elementCount: 5 }]),
    [],
    '没有量测输出：底栏照旧写元素数',
  );
  assert.equal(
    formatOutputValue({ value: undefined }),
    '0 个元素',
    '运行收尾里的输出可能不带元素数',
  );

  const summary = (state: OutputState, verdict?: string): SummaryOutput => ({
    state,
    node: 'n',
    port: 'p',
    ...(verdict ? { value: { kind: 'Measurement', value: 1, verdict } } : {}),
  });
  const order = sortSummaryOutputs([
    ['a', summary('value', 'ok')],
    ['b', summary('value', 'margin')],
    ['c', summary('inactive')],
    ['d', summary('value', 'low')],
    ['e', summary('failed')],
    ['f', summary('value', 'fail')],
    ['g', summary('value')],
  ]).map(([name]) => name);
  assert.deepEqual(
    order,
    ['d', 'e', 'f', 'b', 'a', 'c', 'g'],
    '崩了的与判不合格的在最上，其次接近边界，其余照原样',
  );

  // 工具栏的判定计数与查找节点的 is:ng：一个节点取最差的那个判定
  const rd = (value: number | null, verdict: string | null) => ({ value, verdict });
  assert.deepEqual(
    verdictTally([
      rd(1, 'ok'),
      rd(2, 'high'),
      rd(3, 'fail'),
      rd(4, 'margin'),
      rd(null, null),
      rd(5, null),
    ]),
    { ng: 2, margin: 1, ok: 1, unmeasured: 1 },
    '没判定但测出来了的不算进哪一类',
  );
  assert.deepEqual(
    [
      worstTone(outputs),
      worstTone([m('a', 1, { verdict: 'ok' }), m('b', 2, { verdict: 'margin' })]),
      worstTone([outputs[0]!]),
    ],
    ['ng', 'margin', null],
  );
});

test('点云场景：拿不到 WebGL 上下文时返回原因，不抛错', async (t) => {
  const { createScene } = await import('../src/lib/cloudScene.ts');
  const canvas = {
    style: {},
    addEventListener() {},
    removeEventListener() {},
    getContext: () => null,
  };
  Object.assign(globalThis, { document: { createElementNS: () => canvas } });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  // three 抛错之前自己先往控制台写一条
  t.mock.method(console, 'error', () => {});
  const created = createScene({} as HTMLDivElement);
  assert.match('error' in created ? created.error : '', /WebGL/);
});
