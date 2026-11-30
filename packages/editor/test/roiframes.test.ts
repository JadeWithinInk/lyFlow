// m8-plan L20 / L21：2D 拖框按底图分组（一次只处理一个模板槽）、「复制到其它槽」、标签互不遮挡。
// 纯逻辑；画布上的真实切换与拖动在 scripts/e2e/multi-template.mjs 里走。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  copyFrameWrites,
  frameKeyOfGroup,
  pickFrame,
  placeLabels,
  roiFramesOf,
  resolveBackdropInputs,
  type LabelBox,
} from '../src/lib/roiFrames.ts';
import type { GraphDoc, GraphNode } from '../src/types/graph.ts';
import type { BundleDesc, OperatorDesc, Param } from '../src/types/manifest.ts';

// locate_template 的参数形状，缩到两个槽、每槽两个框
const roi = (name: string, slot: number, extra: Partial<Param> = {}): Param => ({
  name,
  type: 'vec4f',
  unit: 'mm',
  semantic: 'roi',
  group: `模板槽 ${slot}`,
  default: [0, 0, 0, 0],
  roiBackdrop: {
    dir: 'templateDir',
    files: [`t${slot}Left`, `t${slot}Right`],
    label: `模板 ${slot}`,
    labelParam: `t${slot}Id`,
  },
  ...extra,
});
const text = (name: string, def: string): Param => ({ name, type: 'string', default: def });
const shown = (slot: number): Partial<Param> => ({
  visibleWhen: { param: `t${slot}Enabled`, eq: true },
});
const op: OperatorDesc = {
  id: 't.locate',
  version: '2.0.0',
  label: 'locate',
  category: 't',
  inputs: [],
  outputs: [],
  params: [
    { name: 'templateDir', type: 'path', default: '' },
    text('t1Id', 'f1'),
    text('t1Left', 'l1.pcd'),
    text('t1Right', 'r1.pcd'),
    roi('t1Datum', 1),
    roi('t1Target', 1),
    { name: 't2Enabled', type: 'bool', default: false, group: '模板槽 2' },
    text('t2Id', 'f2'),
    text('t2Left', 'l2.pcd'),
    text('t2Right', 'r2.pcd'),
    roi('t2Datum', 2, shown(2)),
    roi('t2Target', 2, shown(2)),
    { name: 'overall', type: 'vec4f', unit: 'mm', semantic: 'roi', default: [-1, -1, 1, 1] },
  ],
};
const node = (params: Record<string, unknown>): GraphNode => ({ id: 'n', op: 't.locate', params });

test('ROI分组与选择生命周期：只列启用槽、保留选择或回退、检查器识别底图键', () => {
  const bundles: BundleDesc[] = [
    {
      kind: 'test.Template',
      fields: [
        { name: 'left', type: 'Profile' },
        { name: 'right', type: 'PointCloud' },
        { name: 'info', type: 'Record' },
      ],
    },
  ];
  const target: GraphNode = { id: 'target', op: 'align', params: {} };
  const declared: OperatorDesc = {
    ...op,
    inputs: [
      { name: 'templates', type: 'Bundle<test.Template>' },
      { name: 'profile', type: 'Profile' },
      { name: 'cloud', type: 'PointCloud' },
    ],
  };
  const doc: GraphDoc = {
    schemaVersion: 1,
    id: 'g',
    nodes: [{ id: 'source', op: 'load' }, target],
    edges: [
      {
        id: 'e',
        from: { node: 'source', port: 'pair' },
        to: { node: 'target', port: 'templates' },
      },
    ],
  };
  const resolved = resolveBackdropInputs(
    doc,
    [],
    target,
    declared,
    ['templates.left', 'templates.right'],
    bundles,
  );
  assert.equal(resolved.error, null);
  assert.deepEqual(resolved.sources, [
    { nodeId: 'source', port: 'pair.left', type: 'Profile' },
    { nodeId: 'source', port: 'pair.right', type: 'PointCloud' },
  ]);
  assert.deepEqual(resolveBackdropInputs(doc, [], target, declared, ['profile'], bundles).sources, [
    null,
  ]);
  for (const path of [
    'templates',
    'templates.info',
    'templates.unknown',
    'templates.left.nested',
    'templates.',
    'absent',
  ])
    assert.match(
      resolveBackdropInputs(doc, [], target, declared, [path], bundles).error!,
      /底图声明/,
    );
  const subgraph: GraphDoc = {
    ...doc,
    nodes: [{ id: 'instance', op: 'sub:pair' }, target],
    edges: [
      {
        id: 'e',
        from: { node: 'instance', port: 'out' },
        to: { node: 'target', port: 'templates' },
      },
    ],
    subgraphs: {
      pair: {
        nodes: [{ id: 'inner', op: 'load' }],
        edges: [],
        inputs: [],
        outputs: [
          { name: 'out', type: 'Bundle<test.Template>', from: { node: 'inner', port: 'samples' } },
        ],
        params: [],
      },
    },
  };
  assert.equal(
    resolveBackdropInputs(subgraph, [], target, declared, ['templates.left'], bundles).sources[0]!
      .port,
    'samples.left',
  );
  assert.equal(
    resolveBackdropInputs(subgraph, [], target, declared, ['templates.left'], bundles).sources[0]!
      .nodeId,
    'instance/inner',
  );
  const one = roiFramesOf(op, node({ templateDir: 'D:/tpl' }));
  assert.equal(one.length, 1, '槽 2 没启用：只有槽 1 一组');
  assert.equal(one[0]!.label, '模板 1 · f1');
  assert.deepEqual(
    one[0]!.params.map((p) => p.name),
    ['t1Datum', 't1Target'],
  );
  assert.deepEqual(one[0]!.files, ['D:/tpl/l1.pcd', 'D:/tpl/r1.pcd']);

  const two = roiFramesOf(op, node({ templateDir: 'D:/tpl', t2Enabled: true, t2Id: 'big' }));
  assert.deepEqual(
    two.map((f) => f.label),
    ['模板 1 · f1', '模板 2 · big'],
  );
  assert.deepEqual(
    two[1]!.params.map((p) => p.name),
    ['t2Datum', 't2Target'],
  );
  assert.ok(two.every((f) => f.params.every((p) => p.name !== 'overall')));

  // 底图是输入端口的那一种（gap.align_template 的模板从 tplLeft / tplRight 进来）：一组、没有文件
  const byPort = (name: string): Param => ({
    ...roi(name, 0),
    roiBackdrop: { inputs: ['tplLeft', 'tplRight'] },
  });
  const align: OperatorDesc = { ...op, id: 't.align', params: [byPort('base'), byPort('gap')] };
  const frames = roiFramesOf(align, { id: 'a', op: 't.align', params: {} });
  assert.deepEqual(
    frames.map((f) => ({
      key: f.key,
      files: f.files,
      inputs: f.inputs,
      params: f.params.map((p) => p.name),
    })),
    [
      {
        key: 'inputs|tplLeft,tplRight',
        files: [],
        inputs: ['tplLeft', 'tplRight'],
        params: ['base', 'gap'],
      },
    ],
  );

  assert.equal(pickFrame(two, two[1]!.key)!.label, '模板 2 · big', '保留仍启用的槽选择');
  assert.equal(pickFrame(one, two[1]!.key)!.label, '模板 1 · f1', '关闭所选槽后退回第一组');
  assert.equal(pickFrame([], 'x'), null);

  const slot2 = op.params.filter((p) => p.group === '模板槽 2');
  const key = frameKeyOfGroup(slot2);
  assert.equal(key, two[1]!.key, '检查器识别槽的底图键');
  assert.equal(frameKeyOfGroup([op.params[0]!]), null);
});

test('复制到其它槽：按组内顺序一一对应、值取当前组的有效值，只写启用的槽', () => {
  const n = node({ t2Enabled: true, t1Datum: [-15, 163, -5, 167] });
  const frames = roiFramesOf(op, n);
  const writes = copyFrameWrites(op, n, frames[0]!, frames);
  assert.deepEqual(writes, [
    { param: 't2Datum', value: [-15, 163, -5, 167] },
    { param: 't2Target', value: [0, 0, 0, 0] },
  ]);
  assert.deepEqual(
    copyFrameWrites(op, node({}), roiFramesOf(op, node({}))[0]!, roiFramesOf(op, node({}))),
    [],
  );
});

type LabelSpot = ReturnType<typeof placeLabels>[number];
type Rect = { x0: number; y0: number; x1: number; y1: number };
const intersects = (a: Rect, b: Rect) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const labelRect = (box: LabelBox, spot: LabelSpot): Rect => ({
  x0: box.left + spot.dx,
  y0: box.top + spot.dy,
  x1: box.left + spot.dx + box.labelWidth,
  y1: box.top + spot.dy + box.labelHeight,
});

// 每行都要求标签两两不相交；`where` 给出时再逐个核对位置（"!above" 表示「不在框上方」）。
const LABEL_CASES: { name: string; boxes: LabelBox[]; where?: string[] }[] = [
  {
    // 截图里的情形：Seam Right 窄、紧挨着右边的 Target，标签比框宽，默认都放在框上方就会压住
    name: 'L21 截图：两个挨着的框、标签比框宽时，第二个挪开',
    boxes: [
      { left: 100, top: 50, width: 30, height: 40, labelWidth: 80, labelHeight: 14 },
      { left: 132, top: 60, width: 120, height: 40, labelWidth: 60, labelHeight: 14 },
    ],
    where: ['above', '!above'],
  },
  {
    name: '四个框挤在一起',
    boxes: [0, 1, 2, 3].map((i) => ({
      left: 100 + i * 20,
      top: 80,
      width: 18,
      height: 12,
      labelWidth: 70,
      labelHeight: 14,
    })),
  },
  {
    name: '三个框离得远，都在框上方',
    boxes: [0, 1, 2].map((i) => ({
      left: i * 200,
      top: 80,
      width: 50,
      height: 30,
      labelWidth: 60,
      labelHeight: 14,
    })),
    where: ['above', 'above', 'above'],
  },
];

test('标签互不遮挡（L21）', () => {
  for (const { name, boxes, where } of LABEL_CASES) {
    const spots = placeLabels(boxes);
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        assert.ok(
          !intersects(labelRect(boxes[i]!, spots[i]!), labelRect(boxes[j]!, spots[j]!)),
          `${name}：${i}-${j} 相交`,
        );
      }
    }
    where?.forEach((w, i) => {
      if (w.startsWith('!')) assert.notEqual(spots[i]!.where, w.slice(1), `${name}：第 ${i} 个`);
      else assert.equal(spots[i]!.where, w, `${name}：第 ${i} 个`);
    });
  }
});
