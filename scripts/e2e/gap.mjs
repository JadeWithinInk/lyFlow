// 非点云输出的展示：3D 叠画 2D 几何、2D 剖面相机、底图、工具栏判定计数。
// 值从**执行事件**灌进去而不是靠某个算子：前端不该知道算子的名字（ADR-0003）。

import { sleep } from './cdp.mjs';
import {
  buildGraph,
  centerOf,
  clickAt,
  lit,
  pressKey,
  mustOk,
  newDoc,
  pressF5,
  runAndWait,
  select,
  selectAndReadViewer,
  settleViewport,
  viewerBounds,
} from './page.mjs';

/** 两个包围盒在 XY 上有没有交集。任一为空算不相交。 */
function overlapsXY(a, b) {
  if (!a || !b || a.length !== 6 || b.length !== 6) return false;
  return a[0] <= b[3] && b[0] <= a[3] && a[1] <= b[4] && b[1] <= a[4];
}

/** 把一条带几何输出的 node_state 灌进执行 store。走的是 transport 用的同一条 apply()。 */
function feedOutputs(cdp, nodeId, seq) {
  return cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    e.apply({
      schemaVersion: 1,
      runId: e.runId,
      seq: ${seq},
      kind: 'node_state',
      nodeId: ${lit(nodeId)},
      state: 'done',
      durationMs: 1,
      stats: { elementCount: 1, byteSize: 64, outputs: ${lit(fakeOutputs())} },
    });
    return true;
  `);
}

/** 等 `.lyflow-viewer` 上某个属性变成期望值，返回它最后读到的值。 */
async function waitAttr(cdp, name, want, tries = 50) {
  let got = null;
  for (let i = 0; i < tries; i += 1) {
    got = await cdp.eval(`
      const v = document.querySelector('.lyflow-viewer');
      return v ? v.getAttribute(${lit(name)}) : null;
    `);
    if (String(got) === String(want)) break;
    await sleep(120);
  }
  return got;
}

/** 主预览的视图下拉框：3d / 2d / value。不等结果 —— 各处等的属性不一样。 */
function pickView(cdp, view) {
  return cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-camera"]');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, ${lit(view)});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `);
}

/** 造一条 node_state 事件，端口上挂四种几何。 */
function fakeOutputs() {
  return [
    {
      port: 'box',
      type: 'Box2D',
      elementCount: 1,
      value: { kind: 'Box2D', min: [-0.02, 0.16], max: [0.02, 0.18] },
    },
    {
      port: 'line',
      type: 'Line2D',
      elementCount: 1,
      value: {
        kind: 'Line2D',
        point: [0, 0.17],
        dir: [1, 0],
        hasSegment: true,
        start: [-0.02, 0.17],
        end: [0.02, 0.17],
      },
    },
    {
      port: 'circle',
      type: 'Circle2D',
      elementCount: 1,
      value: { kind: 'Circle2D', center: [0.005, 0.171], radius: 0.002 },
    },
    {
      port: 'point',
      type: 'Point2D',
      elementCount: 1,
      value: { kind: 'Point2D', p: [0.012, 0.1725] },
    },
  ];
}

/** 叠画几何、2D 剖面、底图、工具栏判定计数。 */
async function suiteMeasurementOutputs(cdp, report) {
  report.section('量测输出：3D 叠画 + 2D 剖面 + 底图 + 判定计数');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 5000, seed: 3 } },
      // 只输出 Indices/Plane，没有点云 —— 底图规则的最小复现
      { key: 'plane', op: 'segment.ransac_plane', params: { distanceThreshold: 0.02 } },
    ],
    [{ from: ['gen', 'cloud'], to: ['plane', 'cloud'] }],
  );
  // 跑一次给后面的底图垫上上游的云；跑没跑通由「底图真的画出了点」兜住
  await runAndWait(cdp, () => pressF5(cdp));

  await select(cdp, ids.gen);

  await feedOutputs(cdp, ids.gen, 100000);

  let overlay = 0;
  for (let i = 0; i < 50; i += 1) {
    overlay = await cdp.eval(`
      const v = document.querySelector('.lyflow-viewer');
      return v ? Number(v.getAttribute('data-overlay') || 0) : -1;
    `);
    if (overlay === 4) break;
    await sleep(100);
  }
  await pickView(cdp, '2d');
  const camera = await waitAttr(cdp, 'data-camera', '2d', 30);
  await pickView(cdp, '3d');
  report.ok(
    '四个几何输出都叠上了，并能切到 2D 剖面相机',
    overlay === 4 && camera === '2d',
    `overlay=${overlay} camera=${camera}`,
  );

  // 几何输出灌到没有点云输出的节点上：底图借上游最近的那片云
  await feedOutputs(cdp, ids.plane, 100001);
  const planeView = await selectAndReadViewer(cdp, ids.plane);
  const planeOverlay = Number(await waitAttr(cdp, 'data-overlay', 4));
  report.ok(
    '无点云的几何节点：底图取自上游 gen、真的画出了点，几何仍叠在上面',
    planeView.base === ids.gen && planeView.count > 0 && planeOverlay === 4,
    `base=${planeView.base} count=${planeView.count} overlay=${planeOverlay} status=${planeView.status}`,
  );

  // 工具栏的判定计数：plane 判了 high → 「NG 1」；点它打开查找节点（is:ng），回车打开到那个节点
  await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    e.apply({ schemaVersion: 1, runId: e.runId, seq: 100002, kind: 'node_state', nodeId: ${lit(ids.plane)}, state: 'done', durationMs: 1,
              stats: { elementCount: 1, byteSize: 64, outputs: [{ port: 'value', type: 'Measurement', elementCount: 1,
                value: { kind: 'Measurement', value: 9.1, unit: 'mm', ok: true, verdict: 'high', nominal: 6.4, lower: 5.4, upper: 7.4 } }] } });
    return true;
  `);
  await cdp
    .waitFor(`!!document.querySelector('[data-testid="run-tally-ng"]')`, {
      timeoutMs: 5000,
      what: '工具栏出现 NG 计数',
    })
    .catch(() => {});
  const ng = await cdp.eval(
    `return document.querySelector('[data-testid="run-tally-ng"]')?.textContent ?? null;`,
  );
  await clickAt(cdp, await centerOf(cdp, '[data-testid="run-tally-ng"]'));
  await cdp
    .waitFor(`document.querySelectorAll('[data-testid="node-finder-row"]').length > 0`, {
      timeoutMs: 5000,
      what: '查找节点列出结果',
    })
    .catch(() => {});
  const rows = await cdp.eval(`
    return [...document.querySelectorAll('[data-testid="node-finder-row"]')].map((r) => r.dataset.id);
  `);
  await pressKey(cdp, 'Enter', 13);
  await cdp
    .waitFor(`window.__lyflow.stores.ui.getState().selectedNodes.has(${lit(ids.plane)})`, {
      timeoutMs: 5000,
      what: '回车打开到判了 NG 的节点',
    })
    .catch(() => {});
  const picked = await cdp.eval(`return [...window.__lyflow.stores.ui.getState().selectedNodes];`);
  // 回车打开到节点时视口带过渡移过去，播完再交给下一组
  await settleViewport(cdp);
  report.ok(
    '工具栏写着「NG 1」；点它列出判了 NG 的 plane，回车打开到它',
    ng === 'NG 1' &&
      JSON.stringify(rows) === JSON.stringify([ids.plane]) &&
      JSON.stringify(picked) === JSON.stringify([ids.plane]),
    JSON.stringify({ ng, rows, picked }),
  );
}

/** 可选：打开一张真实的 gap 图跑一遍，看 ROI 框有没有画出来。图用
 *  `lyflow import --fine` 生成（细粒度图：这一组看的是 business_rois 这类单步节点；
 *  solutions/gap/README.md「导入器」）；不设 LYFLOW_GAP_GRAPH 时整组跳过。 */
async function suiteRealGapGraph(cdp, report) {
  const graphPath = process.env.LYFLOW_GAP_GRAPH;
  if (!graphPath) return;
  report.section('真实 gap 图：ROI 框叠在上游的云上');

  const run = await openAndRun(cdp, graphPath);
  const failed = Object.entries(run.nodes ?? {})
    .filter(([, n]) => n.state === 'error')
    .map(([id, n]) => `${id}: ${(n.errors?.[0] ?? {}).message ?? ''}`);
  mustOk(
    run.status === 'ok' || run.status === 'error',
    '跑完了（R1 那张图 gap 节点会红，属于预期）',
    `${run.status} ${failed.join(' | ')}`,
  );

  const rois = await nodeOfOp(cdp, 'gap.business_rois');
  mustOk(typeof rois === 'string', '图里有 business_rois 节点', String(rois));
  const view = await selectAndReadViewer(cdp, rois);
  const overlay = Number(await waitAttr(cdp, 'data-overlay', 4));
  // business_rois 只输出 Box2D，底图应当落在上游最近的那片云上
  const upstreamCloud = await nodeOfOp(cdp, 'filter.radius_outlier');
  report.ok(
    '四个业务 ROI 框都叠上了，底图是上游 filter.radius_outlier 的云且画出了点',
    overlay === 4 && view.base === upstreamCloud && view.count > 0,
    `overlay=${overlay} base=${view.base} upstream=${upstreamCloud} count=${view.count} status=${view.status}`,
  );
}

/** 打开一张真实的图并跑一遍，返回 run 结果。 */
async function openAndRun(cdp, graphPath) {
  await newDoc(cdp);
  const loaded = await cdp
    .eval(
      `
    const b = window.__lyflow;
    // 前面的分组可能停在某个子图里；层级不回到顶层的话，选中的节点在
    // aggregatedNodes 的前缀过滤里根本找不到（F2）
    b.stores.ui.getState().setPath([]);
    const loaded = await b.transport.loadGraph(${lit(graphPath)});
    b.stores.graph.getState().loadDoc(loaded.doc, ${lit(graphPath)});
    return true;
  `,
    )
    .catch((e) => String(e));
  mustOk(loaded === true, '打开图', String(loaded));
  return runAndWait(cdp, () => pressF5(cdp));
}

/** 图里第一个用某个算子的节点 id。没有返回 null。 */
function nodeOfOp(cdp, op) {
  return cdp.eval(`
    const nodes = window.__lyflow.stores.graph.getState().doc.nodes;
    return nodes.find((n) => n.op === ${lit(op)})?.id ?? null;
  `);
}

/** 模型 ROI 路径的图。`LYFLOW_GAP_GRAPH_MODEL` 指向 R1 的模型图（`--fine` 导入）；
 *  未设时整组跳过。怎么生成那张图见 solutions/gap/README.md「模型 ROI 路径」。 */
async function suiteModelGapGraph(cdp, report) {
  const graphPath = process.env.LYFLOW_GAP_GRAPH_MODEL;
  if (!graphPath) return;
  report.section('模型 ROI 图：跑通、四框叠在剖面上、按类着色');

  const run = await openAndRun(cdp, graphPath);
  const failed = Object.entries(run.nodes ?? {})
    .filter(([, n]) => n.state === 'error')
    .map(([id, n]) => `${id}: ${(n.errors?.[0] ?? {}).message ?? ''}`);
  report.ok(
    '模型路径整张图跑通（一个红框都不该有）',
    run.status === 'ok',
    `${run.status} ${failed.join(' | ')}`,
  );

  const rois = await nodeOfOp(cdp, 'gap.roi_from_labels');
  mustOk(typeof rois === 'string', '图里有 roi_from_labels 节点', String(rois));
  const view = await selectAndReadViewer(cdp, rois);
  const overlay = Number(await waitAttr(cdp, 'data-overlay', 4));
  const bounds = await viewerBounds(cdp);
  report.ok(
    '四个模型 ROI 框叠在一片真实的剖面上（底图与框在 XY 上相交）',
    overlay === 4 && view.count > 0 && overlapsXY(bounds.cloud, bounds.overlay),
    `overlay=${overlay} count=${view.count} cloud=${JSON.stringify(bounds.cloud)} overlay=${JSON.stringify(bounds.overlay)}`,
  );

  // 3D 视图没有 rgb 着色模式，所以算子把类 id 也写进 intensity：
  // 「强度」这一项没被禁用，就说明逐点的类别通道确实到了前端
  const colored = await nodeOfOp(cdp, 'gap.labels_to_cloud');
  mustOk(typeof colored === 'string', '图里有 labels_to_cloud 节点', String(colored));
  const coloredView = await selectAndReadViewer(cdp, colored);
  const shading = await cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-shading"]');
    if (!sel) return null;
    const opt = [...sel.options].find((o) => o.value === 'intensity');
    return { disabled: opt ? opt.disabled : null, value: sel.value };
  `);
  report.ok(
    '着色后的剖面画出了点，逐点的类别通道到了前端（强度可选）',
    coloredView.count > 0 && shading?.disabled === false,
    `count=${coloredView.count} shading=${JSON.stringify(shading)}`,
  );
}

export const gapSuites = [suiteMeasurementOutputs, suiteRealGapGraph, suiteModelGapGraph];
