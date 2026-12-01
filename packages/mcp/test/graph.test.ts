import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { envelopeGraphPath, resolveGraph } from '../src/graph.ts';
import type { GraphDoc } from '../src/types.ts';

function doc(): GraphDoc {
  return {
    schemaVersion: 1,
    id: 'g',
    nodes: [
      { id: 'gen', op: 'gen.synthetic', params: { pointCount: 100, seed: 1 } },
      { id: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
    ],
    edges: [],
  };
}

test('resolveGraph：内联图或 graphPath 二选一，按 <节点>.<参数> 改参数，信封 graphPath 只定基准目录；入参不成立当场报错', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-mcp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'g.lyflow.json');
  fs.writeFileSync(file, JSON.stringify(doc()), 'utf8');
  const original = doc();

  const ok: {
    name: string;
    input: Parameters<typeof resolveGraph>[0];
    params: Record<string, unknown>[];
    graphPath: string | null;
  }[] = [
    {
      name: '内联图改两个节点，别的参数留着；调用方的图不被改',
      input: {
        graph: original,
        set: { 'gen.pointCount': 5, 'voxel.leafSize': [0.01, 0.01, 0.01] },
      },
      params: [{ pointCount: 5, seed: 1 }, { leafSize: [0.01, 0.01, 0.01] }],
      graphPath: null,
    },
    {
      name: '节点 id 里带点时按最后一个点切；baseDir 定信封里的 graphPath',
      input: {
        graph: {
          schemaVersion: 1,
          id: 'g',
          nodes: [{ id: 'a.b', op: 'x', params: {} }],
          edges: [],
        },
        set: { 'a.b.leaf': 3 },
        baseDir: 'configs/R1/',
      },
      params: [{ leaf: 3 }],
      graphPath: 'configs/R1/graph.lyflow.json',
    },
    {
      name: '从磁盘读 graphPath；绝对路径不进信封',
      input: { graphPath: file },
      params: doc().nodes.map((n) => n.params ?? {}),
      graphPath: null,
    },
  ];
  for (const { name, input, params, graphPath } of ok) {
    const resolved = resolveGraph(input);
    assert.deepEqual(
      resolved.doc.nodes.map((n) => n.params),
      params,
      name,
    );
    assert.equal(resolved.graphPath, graphPath, name);
  }
  assert.deepEqual(original, doc());
  assert.equal(envelopeGraphPath('sub\\g.lyflow.json', undefined), 'sub/g.lyflow.json');

  const bad: [input: Parameters<typeof resolveGraph>[0], error: RegExp][] = [
    [{ graph: doc(), set: { 'nope.x': 1 } }, /没有节点 nope/],
    [{ graph: doc(), set: { gen: 1 } }, /<nodeId>\.<param>/],
    [{ graph: doc(), set: { 'gen.': 1 } }, /<nodeId>\.<param>/],
    [{ graph: doc(), graphPath: file }, /只能给一个/],
    [{}, /graph/],
    [{ graph: { nodes: [] } }, /schemaVersion、id、edges/],
  ];
  for (const [input, error] of bad)
    assert.throws(() => resolveGraph(input), error, JSON.stringify(input));
});
