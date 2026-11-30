// 一级图像按段取齐（lib/imageFetch）：桥接层按 16 MB 收行数，大图要分几段取。
// 这条路以前没有测试覆盖（image-acceptance「留到以后」）—— 真 app 里的图都一段取完。这里用假的取数函数，
// 每段只给 4 行，验拼接位置、类型化数组的位深与「照帧头的 rowCount 接着要」。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  bindImageResults,
  FetchAbandoned,
  fetchImageLevel,
  imageEpochReady,
} from '../src/lib/imageFetch.ts';
import { IMAGE_HEADER_BYTES, IMAGE_MAGIC } from '../src/types/execution.ts';

interface Spec {
  width: number;
  height: number;
  channels: number;
  depth: 1 | 2 | 4;
  level?: number;
}

/** 一段 LYIM 载荷：值 = 行号 × 100 + 列号 × channels + 通道（与像素位置一一对应，拼错一行就对不上）。 */
function segment(
  { width, height, channels, depth, level = 0 }: Spec,
  rowOffset: number,
  rowCount: number,
): ArrayBuffer {
  const rows = Math.max(0, Math.min(rowCount, height - rowOffset));
  const rowBytes = width * channels * depth;
  const padded = (rows * rowBytes + 3) & ~3;
  const buffer = new ArrayBuffer(IMAGE_HEADER_BYTES + padded);
  const head = new DataView(buffer);
  [
    IMAGE_MAGIC,
    width,
    height,
    channels,
    depth,
    level,
    width,
    height,
    rowOffset,
    rows,
    rowBytes,
    0,
  ].forEach((v, i) => head.setUint32(i * 4, v, true));
  const n = rows * width * channels;
  const Typed = depth === 1 ? Uint8Array : depth === 2 ? Uint16Array : Float32Array;
  const px = new Typed(buffer, IMAGE_HEADER_BYTES, n);
  for (let i = 0; i < n; i += 1) {
    const y = rowOffset + Math.floor(i / (width * channels));
    px[i] = (y * 100 + (i % (width * channels))) % (depth === 1 ? 256 : 65536);
  }
  return buffer;
}

function expected({ width, height, channels, depth }: Spec): number[] {
  return Array.from({ length: width * height * channels }, (_, i) => {
    const y = Math.floor(i / (width * channels));
    return (y * 100 + (i % (width * channels))) % (depth === 1 ? 256 : 65536);
  });
}

/** 假的 getOutputImage：每次最多给 maxRows 行，记下被要了哪几段。 */
function fakeGet(spec: Spec, maxRows: number) {
  const asked: { row: number; rows: number; level: number }[] = [];
  const get = async (
    _runId: string,
    _nodeId: string,
    _port: string,
    level: number,
    row: number,
    rows: number,
  ) => {
    asked.push({ row, rows, level });
    return segment(spec, row, maxRows);
  };
  return { get, asked };
}

test('图像分段载荷：u8/u16/f32逐通道拼接、按帧头行数续取及实际级别回退', async () => {
  const cases: [string, Spec, number, number, number[]][] = [
    ['u8单通道分三段', { width: 5, height: 10, channels: 1, depth: 1 }, 4, 0, [0, 4, 8]],
    ['u16三通道分三段', { width: 3, height: 10, channels: 3, depth: 2 }, 4, 0, [0, 4, 8]],
    ['f32单通道分三段', { width: 4, height: 10, channels: 1, depth: 4 }, 4, 0, [0, 4, 8]],
    [
      '一段取完并采用帧头级别',
      { width: 2, height: 3, channels: 1, depth: 1, level: 7 },
      100,
      9,
      [0],
    ],
  ];
  for (const [name, spec, maxRows, requestedLevel, rows] of cases) {
    const { get, asked } = fakeGet(spec, maxRows);
    const img = await fetchImageLevel(get, 'r', 'n', 'image', requestedLevel);
    assert.deepEqual(
      {
        size: [img.width, img.height, img.channels],
        rows: asked.map((a) => a.row),
        level: img.level,
        firstLevel: asked[0]!.level,
        type: img.pixels.constructor.name,
      },
      {
        size: [spec.width, spec.height, spec.channels],
        rows,
        level: spec.level ?? 0,
        firstLevel: requestedLevel,
        type: spec.depth === 1 ? 'Uint8Array' : spec.depth === 2 ? 'Uint16Array' : 'Float32Array',
      },
      name,
    );
    assert.deepEqual(Array.from(img.pixels), expected(spec), name);
  }
});

test('作废了就不再要后面几段：取第一段之后作废，抛 FetchAbandoned、只要过一次', async () => {
  // review 修正：从预览切回正式结果时，旧的那次取图（二十兆像素的 RGB 原图要四段）不该把剩下几段也要完
  const spec: Spec = { width: 5, height: 10, channels: 1, depth: 1 };
  const { get, asked } = fakeGet(spec, 4);
  let gone = false;
  const pending = fetchImageLevel(
    async (...args) => {
      const buf = await get(...args);
      gone = true;
      return buf;
    },
    'r',
    'n',
    'image',
    0,
    () => gone,
  );
  await assert.rejects(pending, FetchAbandoned);
  assert.equal(asked.length, 1);
  const first = [{ id: 'A', position: [1, 2], encoding: 'rgb' }];
  const second = [{ id: 'B', position: [6, 7], encoding: 'camera-unit-vector-xyz' }];
  let metadata = bindImageResults('A|node|image', 'node', first, true, null);
  let rendered = metadata.key;
  let releaseMetadata!: () => void;
  let releasePixels!: () => void;
  const metadataB = new Promise<void>((resolve) => {
    releaseMetadata = resolve;
  }).then(() => {
    metadata = bindImageResults('B|node|image', 'node', second, true, metadata);
  });
  const pixelsB = new Promise<void>((resolve) => {
    releasePixels = resolve;
  }).then(() => {
    rendered = 'B|node|image';
  });
  metadata = bindImageResults(metadata.key, 'node', second, false, metadata);
  assert.equal(
    metadata.outputs,
    first,
    'B has finished, but delayed metadata keeps A results with A pixels',
  );
  assert.equal(imageEpochReady(metadata.key, rendered), true);
  releaseMetadata();
  await metadataB;
  assert.equal(metadata.outputs, second);
  assert.equal(
    imageEpochReady(metadata.key, rendered),
    false,
    'B metadata cannot authorize A pixels for overlays, encoding or PNG',
  );
  releasePixels();
  await pixelsB;
  assert.equal(imageEpochReady(metadata.key, rendered), true);
  assert.equal(
    bindImageResults(metadata.key, 'other-node', second, false, metadata).outputs,
    undefined,
  );
});
