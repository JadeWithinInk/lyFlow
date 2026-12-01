// 非点云输出的展示：3D 叠画 2D 几何、2D 剖面相机、Inspector 里的数值。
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

/** 等 `.viewer` 上某个属性变成期望值，返回它最后读到的值。 */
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

/** 造一条 node_state 事件，端口上挂四种几何 + 一个 Measurement。 */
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
    {
      port: 'value',
      type: 'Measurement',
      elementCount: 1,
      value: {
        kind: 'Measurement',
        value: 6.4138,
        ok: true,
        unit: 'mm',
        verdict: 'ok',
        nominal: 6.4,
        upper: 7.4,
        lower: 5.4,
      },
    },
  ];
}

/** 叠画几何、2D 剖面模式、Inspector 数值显示各至少一条断言。 */
async function suiteMeasurementOutputs(cdp, report) {
  report.section('量测输出：3D 叠画 + 2D 剖面 + Inspector 数值');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 5000, seed: 3 } },
      // 只输出 Indices/Plane，没有点云 —— 底图规则的最小复现
      { key: 'plane', op: 'segment.ransac_plane', params: { distanceThreshold: 0.02 } },
      // 只输出 Transform：主预览该直接换成值的表格（lib/viewRule）
      { key: 'pose', op: 'transform.make' },
    ],
    [{ from: ['gen', 'cloud'], to: ['plane', 'cloud'] }],
  );
  // 跑一次给后面的底图垫上上游的云；跑没跑通由末尾「底图真的画出了点」兜住
  await runAndWait(cdp, () => pressF5(cdp));

  await select(cdp, ids.gen);

  await feedOutputs(cdp, ids.gen, 100000);

  // -- 3D 叠画 -------------------------------------------------------------
  let overlay = 0;
  for (let i = 0; i < 50; i += 1) {
    overlay = await cdp.eval(`
      const v = document.querySelector('.lyflow-viewer');
      return v ? Number(v.getAttribute('data-overlay') || 0) : -1;
    `);
    if (overlay === 4) break;
    await sleep(100);
  }
  report.eq('四个几何输出都叠上了（Box2D/Line2D/Circle2D/Point2D）', overlay, 4);

  // -- 2D 剖面相机 ---------------------------------------------------------
  await pickView(cdp, '2d');
  let camera = '';
  for (let i = 0; i < 30; i += 1) {
    camera = await cdp.eval(
      `const v = document.querySelector('.lyflow-viewer'); return v ? v.getAttribute('data-camera') : '';`,
    );
    if (camera === '2d') break;
    await sleep(80);
  }
  report.eq('切到 2D 剖面相机', camera, '2d');

  await pickView(cdp, '3d');

  // -- Inspector 数值 -------------------------------------------------------
  const inspector = await cdp.eval(`
    const section = document.querySelector('[data-testid="inspector-outputs"]');
    if (!section) return null;
    const row = section.querySelector('[data-testid="output-value"]');
    const box = section.querySelector('[data-testid="output-box"]');
    return {
      rows: section.querySelectorAll('.lyflow-insp-out').length,
      valueText: row ? row.querySelector('.lyflow-insp-out__value').textContent : null,
      verdict: row ? row.getAttribute('data-verdict') : null,
      boxText: box ? box.querySelector('.lyflow-insp-out__value').textContent : null,
    };
  `);
  // 没有「输出」一栏时 inspector 是 null，下面几条各自读到 undefined 失败
  report.eq('五个非点云输出都列出来了', inspector?.rows, 5);
  report.eq('Measurement 显示成数值 + 单位', inspector?.valueText, '6.4138 mm');
  report.eq('判定字段显示出来了', inspector?.verdict, 'ok');
  report.ok(
    'Box2D 显示成两个角点',
    typeof inspector?.boxText === 'string' && inspector.boxText.includes('→'),
    JSON.stringify(inspector),
  );

  // 节点底栏写量测读数与判定（以前写元素数「1」，读数要一个个点开节点在检查器里看）
  const reading = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-readings-' + ${lit(ids.gen)} + '"] .lyflow-node__reading');
    return el ? { text: el.querySelector('.lyflow-node__reading-value').textContent, port: el.dataset.port, tone: el.dataset.tone ?? null,
                  verdict: el.querySelector('.lyflow-insp-out__verdict')?.textContent ?? null, title: el.getAttribute('title') } : null;
  `);
  report.ok(
    '节点底栏写着量测读数与判定（6.414 mm · ok，不再是元素数），悬停有全文与上下限',
    reading?.text === '6.414 mm' &&
      reading.port === 'value' &&
      reading.verdict === 'ok' &&
      reading.tone === 'ok' &&
      reading.title === 'value = 6.4138 mm（ok）；标称 6.4，下限 5.4，上限 7.4',
    JSON.stringify(reading),
  );

  // -- 底图：几何节点借上游最近的那片云 ---------------------------------------
  // 几何输出灌到没有点云输出的节点上
  await feedOutputs(cdp, ids.plane, 100001);

  const planeView = await selectAndReadViewer(cdp, ids.plane);
  report.eq('底图取自上游的 gen', planeView.base, ids.gen);
  report.ok(
    '底图标签写明是谁的云',
    /^底图：/.test(planeView.baseText ?? ''),
    `baseText=${planeView.baseText} status=${planeView.status}`,
  );
  report.ok('底图真的画出了点', planeView.count > 0, `count=${planeView.count}`);

  const planeOverlay = await waitAttr(cdp, 'data-overlay', 4);
  report.eq('几何仍然叠在底图上', Number(planeOverlay), 4);

  // -- 只有值的节点：主预览按输出类型换成表格；手动选的只对当时那个节点有效 --------------
  const pose = await selectAndReadViewer(cdp, ids.pose);
  const posePorts = await cdp.eval(`
    return [...document.querySelectorAll('[data-testid="viewer-values"] [data-port]')]
      .map((s) => s.getAttribute('data-port'));
  `);
  report.eq(
    '只输出 Transform 的节点直接显示值的表格',
    { view: pose.view, ports: posePorts },
    { view: 'value', ports: ['transform'] },
  );

  await selectAndReadViewer(cdp, ids.gen);
  await pickView(cdp, 'value');
  const picked = await waitAttr(cdp, 'data-content', 'value');
  await selectAndReadViewer(cdp, ids.plane);
  const back = await selectAndReadViewer(cdp, ids.gen);
  report.eq(
    '手动选「值」只对当时的节点有效，换走再回来又按类型显示点云',
    { picked, back: back.view },
    { picked: 'value', back: 'cloud' },
  );

  // -- 运行收尾：图级输出写读数与判定，有问题的排在上面，节点写名字、点一下打开到它 -----------------
  // 收尾也从执行事件灌（同上：前端不该知道哪个算子出 Measurement）
  const drawerBefore = await cdp.eval(`return window.__lyflow.stores.ui.getState().drawer;`);
  await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    const meas = (value, verdict) => ({ kind: 'Measurement', value, unit: 'mm', ok: true, verdict, nominal: 6.4, lower: 5.4, upper: 7.4 });
    e.apply({
      schemaVersion: 1, runId: e.runId, seq: 100002, kind: 'run_finished', status: 'ok', durationMs: 5,
      summary: {
        runId: e.runId, status: 'ok', durationMs: 5, nodes: {}, decisions: {}, contractViolations: [],
        outputs: {
          gap: { state: 'value', node: ${lit(ids.gen)}, port: 'value', type: 'Measurement', elementCount: 1, value: meas(6.4138, 'ok') },
          flush: { state: 'value', node: ${lit(ids.pose)}, port: 'value', type: 'Measurement', elementCount: 1, value: meas(7.9, 'high') },
          cloud: { state: 'value', node: ${lit(ids.gen)}, port: 'cloud', type: 'PointCloud', elementCount: 5000 },
          // gap 的结果包这类 Record 展开是几 KB 的 JSON：收尾里照旧只写个数
          bundle: { state: 'value', node: ${lit(ids.gen)}, port: 'value', type: 'Record', elementCount: 1,
                    value: { kind: 'Record', type: 'GapResultBundle', data: { gap: { value_mm: 3.78 }, fits: new Array(40).fill({ a: 1, b: 2 }) } } },
        },
      },
    });
    window.__lyflow.stores.ui.setState({ drawer: 'diagnostics' });
    return true;
  `);
  await cdp
    .waitFor(`document.querySelectorAll('[data-testid="summary-outputs"] > li').length > 0`, {
      timeoutMs: 5000,
      what: '诊断抽屉列出运行收尾的输出',
    })
    .catch(() => {});
  const summaryRows = await cdp.eval(`
    return [...document.querySelectorAll('[data-testid="summary-outputs"] > li')].map((li) => ({
      name: li.dataset.testid.replace('summary-output-', ''),
      value: li.querySelector('.lyflow-drawer__summary-value')?.textContent ?? null,
      verdict: li.querySelector('.lyflow-insp-out__verdict')?.textContent ?? null,
      node: li.querySelector('.lyflow-drawer__summary-node')?.textContent ?? null,
      count: li.querySelector('.lyflow-drawer__summary-from')?.textContent ?? null,
    }));
  `);
  const poseLabel = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.get('transform.make').label;`,
  );
  report.ok(
    '运行收尾：量测输出写着读数与判定，判 high 的排在最上；节点写名字；点云、Record 照旧写个数（Record 不展开成一大串）',
    JSON.stringify(summaryRows.map((r) => r.name)) ===
      JSON.stringify(['flush', 'gap', 'cloud', 'bundle']) &&
      summaryRows[3].value === null &&
      summaryRows[3].count === '1 个' &&
      summaryRows[0].value === '7.9 mm' &&
      summaryRows[0].verdict === 'high' &&
      summaryRows[0].node === `${poseLabel}.value` &&
      summaryRows[1].value === '6.4138 mm' &&
      summaryRows[1].verdict === 'ok' &&
      summaryRows[2].value === null &&
      summaryRows[2].count === '5000 个',
    JSON.stringify({ poseLabel, summaryRows }),
  );
  await select(cdp, ids.gen);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="summary-node-flush"]'));
  await cdp
    .waitFor(`window.__lyflow.stores.ui.getState().selectedNodes.has(${lit(ids.pose)})`, {
      timeoutMs: 5000,
      what: '点收尾里的节点名后选中它',
    })
    .catch(() => {});
  report.eq(
    '点收尾里的节点名：打开到它（选中它）',
    await cdp.eval(`return [...window.__lyflow.stores.ui.getState().selectedNodes];`),
    [ids.pose],
  );
  await cdp.eval(
    `window.__lyflow.stores.ui.setState({ drawer: ${lit(drawerBefore)} }); return true;`,
  );

  // 再跑一次出了错（单节点运行不清节点表，出错的事件不带 stats）：底栏不再挂着上一次的读数与判定
  await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    e.apply({ schemaVersion: 1, runId: e.runId, seq: 100003, kind: 'node_state', nodeId: ${lit(ids.gen)}, state: 'error',
              errors: [{ code: 'insufficient_points', message: '点太少', portName: 'cloud' }] });
    return true;
  `);
  await cdp
    .waitFor(`!document.querySelector('[data-testid="node-readings-' + ${lit(ids.gen)} + '"]')`, {
      timeoutMs: 5000,
      what: '出错之后底栏的读数撤掉',
    })
    .catch(() => {});
  report.eq(
    '出错之后底栏不写上一次的读数（不再挂着「6.414 mm OK」）',
    await cdp.eval(
      `return !!document.querySelector('[data-testid="node-readings-' + ${lit(ids.gen)} + '"]');`,
    ),
    false,
  );

  // 工具栏的判定计数：plane 判了 high → 「NG 1」（gen 出错了，它留着的上一次的 ok 不算）；点它打开查找节点（is:ng），
  // 回车打开到那个节点
  await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    e.apply({ schemaVersion: 1, runId: e.runId, seq: 100004, kind: 'node_state', nodeId: ${lit(ids.plane)}, state: 'done', durationMs: 1,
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
  const tally = await cdp.eval(`
    const t = (id) => document.querySelector('[data-testid="' + id + '"]')?.textContent ?? null;
    return { ng: t('run-tally-ng'), ok: t('run-tally-ok') };
  `);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="run-tally-ng"]'));
  await cdp
    .waitFor(`document.querySelectorAll('[data-testid="node-finder-row"]').length > 0`, {
      timeoutMs: 5000,
      what: '查找节点列出结果',
    })
    .catch(() => {});
  const listedNg = await cdp.eval(`
    return { query: document.querySelector('[data-testid="node-finder-input"]')?.value ?? null,
             rows: [...document.querySelectorAll('[data-testid="node-finder-row"]')]
               .map((r) => ({ id: r.dataset.id, tone: r.querySelector('.lyflow-finder__tone')?.dataset.tone ?? null })) };
  `);
  await pressKey(cdp, 'Enter', 13);
  await cdp
    .waitFor(`window.__lyflow.stores.ui.getState().selectedNodes.has(${lit(ids.plane)})`, {
      timeoutMs: 5000,
      what: '回车打开到判了 NG 的节点',
    })
    .catch(() => {});
  const ngPicked = await cdp.eval(
    `return [...window.__lyflow.stores.ui.getState().selectedNodes];`,
  );
  report.ok(
    '工具栏写着「NG 1」（出错的 gen 留着的 ok 不算）；点它列出判了 NG 的 plane（行上标 NG），回车打开到它',
    tally.ng === 'NG 1' &&
      tally.ok === null &&
      listedNg.query === 'is:ng ' &&
      JSON.stringify(listedNg.rows) === JSON.stringify([{ id: ids.plane, tone: 'ng' }]) &&
      JSON.stringify(ngPicked) === JSON.stringify([ids.plane]),
    JSON.stringify({ tally, listedNg, ngPicked }),
  );

  // 拖参数的预览运行不算：预览里 plane 判了 ok，工具栏照旧是上一次正式运行的「NG 1」，查找节点的 is:ng 也还是它
  await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    e.beginRun('preview-tally', [${lit(ids.plane)}], true);
    e.apply({ schemaVersion: 1, runId: 'preview-tally', seq: 0, kind: 'run_started', plan: [${lit(ids.plane)}], targets: [${lit(ids.plane)}], nodes: [], outputs: [] });
    e.apply({ schemaVersion: 1, runId: 'preview-tally', seq: 1, kind: 'node_state', nodeId: ${lit(ids.plane)}, state: 'done', durationMs: 1,
              stats: { elementCount: 1, byteSize: 64, outputs: [{ port: 'value', type: 'Measurement', elementCount: 1,
                value: { kind: 'Measurement', value: 6.4, unit: 'mm', ok: true, verdict: 'ok', nominal: 6.4, lower: 5.4, upper: 7.4 } }] } });
    return true;
  `);
  // 反向断言：预览运行灌进来之后 200 ms 内工具栏的计数不该变
  await sleep(200);
  const duringPreview = await cdp.eval(`
    return { ng: document.querySelector('[data-testid="run-tally-ng"]')?.textContent ?? null,
             ok: document.querySelector('[data-testid="run-tally-ok"]')?.textContent ?? null };
  `);
  await cdp.eval(
    `window.__lyflow.stores.execution.getState().apply({ schemaVersion: 1, runId: 'preview-tally', seq: 2, kind: 'run_finished', status: 'ok', durationMs: 1 }); return true;`,
  );
  report.eq('拖参数的预览运行不算：预览里判了 ok，工具栏照旧「NG 1」', duringPreview, {
    ng: 'NG 1',
    ok: null,
  });
}

/** 可选：打开一张真实的 gap 图跑一遍，看 ROI 框有没有画出来。图用
 *  `lyflow import --fine` 生成（细粒度图：这一组看的是 business_rois 这类单步节点；
 *  solutions/gap/README.md「导入器」）；不设 LYFLOW_GAP_GRAPH 时整组跳过。 */
async function suiteRealGapGraph(cdp, report) {
  const graphPath = process.env.LYFLOW_GAP_GRAPH;
  if (!graphPath) return;
  report.section('真实 gap 图：ROI 框 / 基准线 / 圆');

  const run = await openAndRun(cdp, report, graphPath);
  if (!run) return;
  const failed = Object.entries(run.nodes ?? {})
    .filter(([, n]) => n.state === 'error')
    .map(([id, n]) => `${id}: ${(n.errors?.[0] ?? {}).message ?? ''}`);
  mustOk(
    run.status === 'ok' || run.status === 'error',
    '跑完了（R1 那张图 gap 节点会红，属于预期）',
    `${run.status} ${failed.join(' | ')}`,
  );

  const rois = await cdp.eval(`
    const nodes = window.__lyflow.stores.graph.getState().doc.nodes;
    return nodes.find((n) => n.op === 'gap.business_rois')?.id ?? null;
  `);
  mustOk(typeof rois === 'string', '图里有 business_rois 节点', String(rois));
  const view = await selectAndReadViewer(cdp, rois);
  const overlay = Number(await waitAttr(cdp, 'data-overlay', 4));
  // 失败时把节点的输出一并打出来 —— 光看 0 猜不出是没跑还是没选中
  const detail = await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    const n = e.nodes.get(${lit(rois)});
    const u = window.__lyflow.stores.ui.getState();
    return JSON.stringify({
      path: u.path.length,
      selected: [...u.selectedNodes],
      state: n ? n.state : null,
      errors: n ? n.errors.map((x) => x.code + ':' + x.message) : null,
      outputs: n ? (n.stats?.outputs ?? []).map((o) => o.type + (o.value ? '+value' : '')) : null,
    });
  `);
  report.ok('四个业务 ROI 框都叠上了', overlay === 4, `overlay=${overlay} ${detail}`);

  // business_rois 只输出 Box2D，底图应当落在上游最近的那片云上
  const upstreamCloud = await cdp.eval(`
    const doc = window.__lyflow.stores.graph.getState().doc;
    const n = doc.nodes.find((x) => x.op === 'filter.radius_outlier');
    return n ? n.id : null;
  `);
  report.eq('底图落在上游的 filter.radius_outlier 上', view.base, upstreamCloud);
  report.ok(
    '底图标签写明是谁的云',
    /^底图：/.test(view.baseText ?? ''),
    `baseText=${view.baseText} status=${view.status}`,
  );
  report.ok('底图真的画出了点', view.count > 0, `count=${view.count} view=${view.view}`);

  const circles = await cdp.eval(`
    const nodes = window.__lyflow.stores.graph.getState().doc.nodes;
    return nodes.find((n) => n.op === 'gap.fit_gap_circles')?.id ?? null;
  `);
  if (typeof circles === 'string') {
    await select(cdp, circles);
    const state = await cdp.eval(`
      const e = window.__lyflow.stores.execution.getState();
      const n = e.nodes.get(${lit(circles)});
      return n ? { state: n.state, outputs: (n.stats?.outputs ?? []).map((o) => o.type) } : null;
    `);
    mustOk(state !== null, '圆拟合节点有结果或红框', JSON.stringify(state));
  }
}

/** 打开一张真实的图并跑一遍。返回 run 结果；打不开返回 null。 */
async function openAndRun(cdp, report, graphPath) {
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
  report.ok('打开图', loaded === true, String(loaded));
  if (loaded !== true) return null;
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
  report.section('模型 ROI 图：四框 / 按类着色 / 裁剪窗状态');

  const run = await openAndRun(cdp, report, graphPath);
  if (!run) return;
  const failed = Object.entries(run.nodes ?? {})
    .filter(([, n]) => n.state === 'error')
    .map(([id, n]) => `${id}: ${(n.errors?.[0] ?? {}).message ?? ''}`);
  report.ok(
    '模型路径整张图跑通（一个红框都不该有）',
    run.status === 'ok',
    `${run.status} ${failed.join(' | ')}`,
  );

  // -- roi_from_labels：四框叠在底图上 --------------------------------------
  const rois = await nodeOfOp(cdp, 'gap.roi_from_labels');
  mustOk(typeof rois === 'string', '图里有 roi_from_labels 节点', String(rois));
  const view = await selectAndReadViewer(cdp, rois);
  const overlay = Number(await waitAttr(cdp, 'data-overlay', 4));
  report.eq('四个模型 ROI 框都叠上了', overlay, 4, `view=${view.view} count=${view.count}`);
  report.ok('框叠在一片真实的剖面上', view.count > 0, `count=${view.count} base=${view.base}`);
  // 底图走自己的 backdrop 输出，不再靠底图规则往上游借传感器帧的云
  report.eq('底图是节点自己的输出（不借上游）', view.base, '');
  const bounds = await viewerBounds(cdp);
  report.ok(
    '底图与四框在同一平面（XY 上相交）',
    overlapsXY(bounds.cloud, bounds.overlay),
    `cloud=${JSON.stringify(bounds.cloud)} overlay=${JSON.stringify(bounds.overlay)}`,
  );
  report.ok(
    '底图是测量帧的剖面（y 有跨度，不是一条线）',
    bounds.cloud !== null && bounds.cloud[4] - bounds.cloud[1] > 0,
    JSON.stringify(bounds.cloud),
  );

  // -- labels_to_cloud：有点，且类别是逐点的一个通道 --------------------------
  const colored = await nodeOfOp(cdp, 'gap.labels_to_cloud');
  mustOk(typeof colored === 'string', '图里有 labels_to_cloud 节点', String(colored));
  const coloredView = await selectAndReadViewer(cdp, colored);
  report.ok(
    '着色后的剖面有点',
    coloredView.count > 0,
    `count=${coloredView.count} view=${coloredView.view}`,
  );
  report.eq('1280 个槽一个不少', coloredView.total, 1280, `count=${coloredView.count}`);
  // 接的是测量帧的云：俯视 XY 才看得出剖面形状，接传感器帧的话 y 恒为 0
  const shape = await viewerBounds(cdp);
  report.ok(
    '着色剖面在测量帧里（y 有跨度，不是一条线）',
    shape.cloud !== null && shape.cloud[4] - shape.cloud[1] > 0,
    JSON.stringify(shape.cloud),
  );
  // 3D 视图没有 rgb 着色模式，所以算子把类 id 也写进 intensity：
  // 「强度」这一项没被禁用，就说明逐点的类别通道确实到了前端
  const shading = await cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-shading"]');
    if (!sel) return null;
    const opt = [...sel.options].find((o) => o.value === 'intensity');
    return { disabled: opt ? opt.disabled : null, value: sel.value };
  `);
  report.ok(
    '逐点的类别通道到了前端（强度可选）',
    shading !== null && shading.disabled === false,
    JSON.stringify(shading),
  );

  // -- roll_anchored_crop：status 显示在 Inspector ---------------------------
  const roll = await nodeOfOp(cdp, 'gap.roll_anchored_crop');
  mustOk(typeof roll === 'string', '图里有 roll_anchored_crop 节点', String(roll));
  await selectAndReadViewer(cdp, roll);
  const status = await cdp.eval(`
    const row = document.querySelector('[data-testid="output-status"]');
    if (!row) return null;
    return {
      type: row.getAttribute('data-type'),
      text: row.querySelector('.lyflow-insp-out__value').textContent,
    };
  `);
  report.ok('Inspector 里有 status 这一行', status !== null, JSON.stringify(status));
  if (status) {
    report.eq('status 是个 Record', status.type, 'Record');
    report.ok(
      'status 写明了裁剪窗的结局与前后点数',
      /GapRollCrop/.test(status.text) &&
        /"status":"(applied|reverted:min_points|disabled|rejected:[a-z_]+)"/.test(status.text) &&
        /beforePrimary/.test(status.text),
      status.text,
    );
  }
  const windowRow = await cdp.eval(`
    const row = document.querySelector('[data-testid="output-window"]');
    return row ? row.querySelector('.lyflow-insp-out__value').textContent : null;
  `);
  report.ok(
    '窗本身也列出来了',
    typeof windowRow === 'string' && windowRow.includes('→'),
    String(windowRow),
  );

  // -- 读数：gap 与 flush 都出了有限值 ------------------------------------------
  const values = await cdp.eval(`
    const e = window.__lyflow.stores.execution.getState();
    const doc = window.__lyflow.stores.graph.getState().doc;
    const pick = (op) => {
      const n = doc.nodes.find((x) => x.op === op && x.id.startsWith('n_'));
      return n ? n.id : null;
    };
    const read = (id, port) => {
      const n = id ? e.nodes.get(id) : null;
      const o = n ? (n.stats?.outputs ?? []).find((x) => x.port === port) : null;
      return o && o.value ? o.value.value : null;
    };
    return { gap: read('n_gap', 'value'), flush: read('n_flush', 'value') };
  `);
  // 读数的数值判据在 solutions/gap/tests 里；这里只看两个读数都在
  report.ok(
    'gap 与 flush 都出了数',
    Number.isFinite(values.gap) && Number.isFinite(values.flush),
    JSON.stringify(values),
  );
}

export const gapSuites = [suiteMeasurementOutputs, suiteRealGapGraph, suiteModelGapGraph];
