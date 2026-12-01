// 编辑器核心与交互的分组：缓存复用、并行、静音与 reroute、迁移、参数联动、连线手感、布局、编辑与输入、
// 面板与备份、3D 视图、测量、精确运行。与 run.mjs 的分组共用一个 app 实例，helper 在 ./page.mjs。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import { UNTITLED_BACKUP } from './harness.mjs';
import {
  buildGraph,
  centerOf,
  clickAt,
  clickUntilPicked,
  pressKey,
  openInspectorAdvanced,
  dragMouse,
  inspectorShows,
  dragSelection,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  pressCtrl,
  pressEscape,
  pressF5,
  pressQuestion,
  canvasBox,
  normalizeZoom,
  placeAtScreen,
  rightPaneFill,
  viewportScale,
  pressShiftF5,
  replan,
  restoreClipboard,
  runAndWait,
  saveGraphTo,
  select,
  settle,
  setViewport,
  selectAndReadViewer,
  viewerBounds,
  stubClipboard,
  answerPickPath,
  pickRequests,
} from './page.mjs';

/** 一条三节点直链：生成 → 体素 → 透传。缓存与 stale 的分组都用它。 */
const CHAIN_NODES = [
  { key: 'gen', op: 'gen.synthetic', params: { pointCount: 30000, seed: 3 } },
  { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
  { key: 'tail', op: 'util.reroute' },
];
const CHAIN_EDGES = [
  { from: ['gen', 'cloud'], to: ['voxel', 'cloud'] },
  { from: ['voxel', 'cloud'], to: ['tail', 'in'] },
];

/** 等画布上正好剩下这些节点。不等的话拖动会抓到上一组留下的旧 handle。 */
async function waitForNodes(cdp, ids) {
  const list = Object.values(ids);
  await cdp.waitFor(
    `(() => {
       const rendered = [...document.querySelectorAll('[data-testid^="node-n_"]')]
         .map(el => el.getAttribute('data-testid').slice(5));
       return rendered.length === ${list.length} &&
              ${lit(list)}.every(id => rendered.includes(id)) && ${shown(list)};
     })()`,
    { timeoutMs: 8000, what: '画布重建完成' },
  );
  await nextFrames(cdp);
}

const domOf = (cdp, selector, expr) =>
  cdp.eval(`
    const el = document.querySelector(${lit(selector)});
    if (!el) return null;
    return (${expr});
  `);

const PAST = 'window.__lyflow.stores.graph.getState().past.length';
const SELECTED = 'window.__lyflow.stores.ui.getState().selectedNodes';
// 搜索弹层开着、拿到焦点、查询已清空（弹层重开时先按上次的查询画一遍，再在 effect 里清空）
const SEARCH_READY =
  "document.activeElement?.classList.contains('lyflow-search-popup__input') === true && document.activeElement.value === '' && !!document.querySelector('.lyflow-search-popup__row')";
const NODE_MENU = 'document.querySelector(\'[data-testid="node-context-menu"]\')';

/** 这些节点都画出来了：React Flow 量出尺寸之前节点是 visibility: hidden。 */
function shown(ids) {
  return `${lit(ids)}.every((id) => { const el = document.querySelector('[data-testid="node-' + id + '"]');
    return !!el && getComputedStyle(el).visibility === 'visible'; })`;
}

/** 做一个改图的动作（按键、点菜单、拖动），等撤销栈长度变了、界面画完。 */
async function edited(cdp, act, what) {
  const before = await cdp.eval(`return ${PAST};`);
  await act();
  const ok = await settle(cdp, `${PAST} !== ${before}`, what);
  await nextFrames(cdp);
  return ok;
}

/** 等元素停稳（隔两帧位置不变）、中心点上点到的就是它，返回中心点。 */
async function steadyCenter(cdp, selector, what) {
  await settle(
    cdp,
    `(async () => {
    const at = () => { const el = document.querySelector(${lit(selector)}); if (!el) return null; const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), el }; };
    const a = at();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const b = at();
    return !!a && !!b && a.x === b.x && a.y === b.y && b.el.contains(document.elementFromPoint(b.x, b.y)); })()`,
    what,
  );
  return centerOf(cdp, selector);
}

/** 往搜索弹层里打字，等结果列表换成这次查询的、第一行是高亮行（回车选的就是它）。
 *  firstOp 给了就等第一行正是这个算子：列表会先渲染一版再按排序换一版，只看「变了」会落在前一版上。 */
async function typeQuery(cdp, text, firstOp = null) {
  const rows = `[...document.querySelectorAll('.lyflow-search-popup__row')].map((r) => r.dataset.opId ?? r.dataset.snippetId).join(',')`;
  await settle(cdp, SEARCH_READY, '搜索弹层就绪');
  await nextFrames(cdp);
  const before = await cdp.eval(`return ${rows};`);
  await cdp.send('Input.insertText', { text });
  const listed =
    firstOp === null
      ? `${rows} !== ${lit(before)}`
      : `document.querySelector('.lyflow-search-popup__row')?.dataset.opId === ${lit(firstOp)}`;
  await settle(
    cdp,
    `document.querySelector('.lyflow-search-popup__input')?.value === ${lit(text)} && ${listed} &&
    document.querySelector('.lyflow-search-popup__row')?.classList.contains('lyflow-is-active') === true`,
    `搜索「${text}」的结果列表更新`,
  );
  await nextFrames(cdp);
}

// ------------------------------------------------------------- 缓存复用

async function suiteCache(cdp, report) {
  report.section('缓存复用：重跑全 skipped、改中间节点只重算下游');

  await cdp.eval(`await window.__lyflow.transport.clearCache(); return true;`);
  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);

  const cold = await replan(cdp);
  report.eq(
    '冷启动时没有节点被判为已缓存',
    Object.values(cold.plan).filter((n) => n.cached).length,
    0,
  );
  report.ok(
    'plan_graph 给出了 32 位 cacheKey',
    Object.values(cold.plan).every(
      (n) => typeof n.cacheKey === 'string' && n.cacheKey.length === 32,
    ),
    JSON.stringify(cold.plan),
  );
  report.eq(
    '工具栏提示将重算 3 个节点',
    await domOf(cdp, '[data-testid="recompute-hint"]', "el.getAttribute('data-count')"),
    '3',
  );

  const first = await runAndWait(cdp, () => pressF5(cdp));
  report.eq(
    '第一次全部真算',
    Object.values(first.nodes).filter((n) => n.state === 'done').length,
    3,
  );

  // 预测集合必须与实际 skipped 集合完全一致
  const warm = await replan(cdp);
  const predicted = Object.entries(warm.plan)
    .filter(([, n]) => n.cached)
    .map(([id]) => id)
    .sort();
  report.eq(
    '工具栏改口说全部命中缓存',
    await domOf(cdp, '[data-testid="recompute-hint"]', "el.getAttribute('data-count')"),
    '0',
  );

  const second = await runAndWait(cdp, () => pressF5(cdp));
  const skipped = Object.entries(second.nodes)
    .filter(([, n]) => n.state === 'skipped')
    .map(([id]) => id)
    .sort();
  report.eq('原图重跑全部 skipped', skipped.length, 3);
  report.eq('plan_graph 的预测集合与实际 skipped 完全一致', predicted, skipped);
  report.ok(
    'skipped 的原因标成了「缓存」而不是「静音」，且输出可取（outputsAvailable）',
    Object.values(second.nodes).every(
      (n) => n.cached === true && n.bypassed === false && n.outputsAvailable === true,
    ),
    JSON.stringify(second.nodes),
  );
  report.ok(
    '重跑总耗时 < 50 ms',
    second.durationMs != null && second.durationMs < 50,
    `${second.durationMs} ms`,
  );

  // 改中间节点参数 → 只重算它和它的下游
  await cdp.eval(`
    window.__lyflow.stores.graph.getState()
      .setParam(${lit(ids.voxel)}, 'leafSize', [0.05, 0.05, 0.05]);
    return true;
  `);
  const afterEdit = await replan(cdp);
  report.eq(
    '改完之后 stale 精确到那两个节点',
    afterEdit.stale.sort(),
    [ids.tail, ids.voxel].sort(),
  );
  report.eq(
    '画布上恰好两个节点是虚线框',
    await cdp.eval(`return document.querySelectorAll('.lyflow-node.lyflow-is-stale').length;`),
    2,
  );
  report.eq(
    '上游那个没有被连坐',
    await domOf(cdp, `[data-testid="node-${ids.gen}"]`, "el.getAttribute('data-stale')"),
    '0',
  );
  // 原 run.mjs 的 suiteStale 并到这里：运行后改参数，工具栏摘要要挂出「已过时」
  report.ok(
    '工具栏显示「已过时」',
    await cdp.eval(`return !!document.querySelector('.lyflow-toolbar__stat--stale');`),
  );

  const third = await runAndWait(cdp, () => pressF5(cdp));
  report.eq('上游 gen 命中缓存', third.nodes[ids.gen]?.state, 'skipped');
  report.eq('改过的 voxel 重算了', third.nodes[ids.voxel]?.state, 'done');
  report.eq('下游 tail 跟着重算', third.nodes[ids.tail]?.state, 'done');

  // 抽屉里的缓存统计 + 清空缓存
  await cdp.eval(`window.__lyflow.stores.ui.getState().toggleDrawer('cache'); return true;`);
  await settle(
    cdp,
    `Number(document.querySelector('[data-testid="cache-entries"]')?.textContent) > 0 &&
    !!document.querySelector('[data-testid="statusbar-cache"]')?.textContent`,
    '抽屉里读到缓存统计',
    10_000,
  );
  const entries = await domOf(cdp, '[data-testid="cache-entries"]', 'el.textContent');
  report.ok('抽屉里的缓存条目数 > 0', Number(entries) > 0, `entries=${entries}`);
  report.ok(
    '状态栏显示缓存占用',
    Boolean(await domOf(cdp, '[data-testid="statusbar-cache"]', 'el.textContent')),
  );

  await cdp.eval(`document.querySelector('[data-testid="cache-clear"]').click(); return true;`);
  await settle(
    cdp,
    `document.querySelector('[data-testid="cache-entries"]')?.textContent === '0'`,
    '清空缓存后条目归零',
    10_000,
  );
  report.eq(
    '清空缓存之后条目归零',
    await domOf(cdp, '[data-testid="cache-entries"]', 'el.textContent'),
    '0',
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().toggleDrawer('cache'); return true;`);

  return ids;
}

// ------------------------------------------------------------- 并行执行

async function suiteParallel(cdp, report) {
  report.section('并行执行：菱形图跑通、事件不重不漏');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 40000, seed: 11 } },
      { key: 'a', op: 'filter.voxel_grid', params: { leafSize: [0.01, 0.01, 0.01] }, row: 0 },
      { key: 'b', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] }, row: 1 },
      { key: 'c', op: 'filter.statistical_outlier', params: { meanK: 12 }, row: 2 },
      { key: 'd', op: 'filter.radius_outlier', row: 3 },
      { key: 'm1', op: 'util.merge', row: 0 },
      { key: 'm2', op: 'util.merge', row: 2 },
      { key: 'm', op: 'util.merge', row: 1 },
    ],
    [
      { from: ['gen', 'cloud'], to: ['a', 'cloud'] },
      { from: ['gen', 'cloud'], to: ['b', 'cloud'] },
      { from: ['gen', 'cloud'], to: ['c', 'cloud'] },
      { from: ['gen', 'cloud'], to: ['d', 'cloud'] },
      { from: ['a', 'cloud'], to: ['m1', 'a'] },
      { from: ['b', 'cloud'], to: ['m1', 'b'] },
      { from: ['c', 'cloud'], to: ['m2', 'a'] },
      { from: ['d', 'cloud'], to: ['m2', 'b'] },
      { from: ['m1', 'cloud'], to: ['m', 'a'] },
      { from: ['m2', 'cloud'], to: ['m', 'b'] },
    ],
  );

  const run = await runAndWait(cdp, () => pressF5(cdp));

  // 每个节点恰好走一遍 pending → running → done。并行下最容易坏的就是这个：
  // 事件顺序乱了、或者同一个节点被两个 worker 领走。序列走到 done，运行也就是 ok 的；
  // 头一条 idle 是 run_started 播下的占位。seq 的连续性由 execution store 的
  // console.warn 兜底，控制台分组会捕获它。
  const transitions = await cdp.eval(`return window.__lyflow.transitions;`);
  const expected = ['idle', 'pending', 'running', 'done'];
  const badSeq = [];
  for (const key of Object.keys(ids)) {
    const seq = transitions.filter((t) => t.nodeId === ids[key]).map((t) => t.state);
    if (JSON.stringify(seq) !== JSON.stringify(expected)) badSeq.push(`${key}=${seq.join('→')}`);
  }
  report.ok(
    `${Object.keys(ids).length} 个节点的序列全是 idle→pending→running→done`,
    run.status === 'ok' && badSeq.length === 0,
    `run.status=${run.status} 不对的：${badSeq.join('; ')}`,
  );
}

// --------------------------------------------------- bypass 与 reroute

async function suiteBypassReroute(cdp, report) {
  report.section('静音透传、reroute 串联与类型推导');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await waitForNodes(cdp, ids);
  const before = await runAndWait(cdp, () => pressF5(cdp));
  const rawCount = before.nodes[ids.gen]?.elementCount;
  mustOk(rawCount > 0, '先跑一次拿到原始点数', String(rawCount));
  report.ok(
    '体素确实降了采样',
    before.nodes[ids.voxel]?.elementCount < rawCount,
    `${before.nodes[ids.voxel]?.elementCount} < ${rawCount}`,
  );

  // Ctrl+M 静音。这是 change 动作，要进撤销栈。
  await select(cdp, ids.voxel);
  await pressCtrl(cdp, 'M');
  await settle(
    cdp,
    `document.querySelector('[data-testid="node-${ids.voxel}"]')?.getAttribute('data-bypass') === '1'`,
    'Ctrl+M 之后节点标成静音',
  );
  report.eq(
    '静音写进了 doc 的 bypass 字段',
    await cdp.eval(
      `return window.__lyflow.snapshot().doc.nodes.find(n => n.id === ${lit(ids.voxel)}).bypass;`,
    ),
    true,
  );
  report.eq(
    '画布上的节点标了静音',
    await domOf(cdp, `[data-testid="node-${ids.voxel}"]`, "el.getAttribute('data-bypass')"),
    '1',
  );
  report.eq(
    '静音进了撤销栈',
    await cdp.eval(`return window.__lyflow.snapshot().undoLabel;`),
    '静音节点',
  );

  const muted = await runAndWait(cdp, () => pressF5(cdp));
  report.eq('静音的节点标 skipped', muted.nodes[ids.voxel]?.state, 'skipped');
  report.eq('原因是静音而不是缓存', muted.nodes[ids.voxel]?.bypassed, true);
  report.eq('下游拿到的是原始点数', muted.nodes[ids.tail]?.elementCount, rawCount);

  await cdp.eval(`window.__lyflow.stores.graph.getState().undo(); return true;`);
  await nextFrames(cdp);
  report.ok(
    '撤销把静音撤掉了',
    !(await cdp.eval(
      `return window.__lyflow.snapshot().doc.nodes.find(n => n.id === ${lit(ids.voxel)}).bypass === true;`,
    )),
  );

  // 在边的右键菜单里插入 reroute（双击已让给连线查看器）。
  // 摆成一条水平线，路径包围盒的中心才落在线上；
  // 命中要用 edge-interaction 那条粗路径，edge-path 的 pointer-events 是关的。
  await normalizeZoom(cdp, 0.6);
  const rerouteBox = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 16, y: 60 },
    [ids.voxel]: { x: Math.round(rerouteBox.w * 0.4), y: 60 },
    [ids.tail]: { x: Math.round(rerouteBox.w * 0.75), y: 60 },
  });
  const edgeId = await cdp.eval(`return window.__lyflow.snapshot().doc.edges[0].id;`);
  const point = await centerOf(
    cdp,
    `.react-flow__edge[data-id="${edgeId}"] .react-flow__edge-interaction`,
  );
  mustOk(Boolean(point), '拿到了连线中点', JSON.stringify(point));
  const pastBeforeReroute = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  const menu = await cdp.eval(`
    const el = document.elementFromPoint(${point.x}, ${point.y});
    if (!el) return 'no-element';
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: ${point.x}, clientY: ${point.y},
    }));
    await new Promise((done) => setTimeout(done, 200));
    const btn = document.querySelector('[data-testid="edge-ctx-reroute"]');
    if (!btn) return 'no-menu';
    btn.click();
    return 'ok';
  `);
  mustOk(menu === 'ok', '边的右键菜单里有「在此插入 Reroute」', menu);
  await settle(
    cdp,
    `(() => { const r = window.__lyflow.snapshot().doc.nodes.filter((n) => n.op === 'util.reroute' && n.id !== ${lit(ids.tail)});
    return r.length > 0 && r.every((n) => !!document.querySelector('[data-testid="port-' + n.id + '-out"] .react-flow__handle')); })()`,
    '插进去的 reroute 画出来了',
  );
  await nextFrames(cdp);
  const doc = await cdp.eval(`return window.__lyflow.snapshot().doc;`);
  const reroutes = doc.nodes.filter((n) => n.op === 'util.reroute');
  report.ok(
    '右键菜单插入了一个 reroute',
    reroutes.length === 2,
    `${reroutes.length} 个 reroute 节点`,
  );
  report.ok(
    '原来那条边被拆成了两条',
    doc.edges.length === 3 && !doc.edges.some((e) => e.id === edgeId),
    JSON.stringify(doc.edges.map((e) => `${e.from.node}.${e.from.port}→${e.to.node}.${e.to.port}`)),
  );

  // Any 端口的实际类型由连线推导，端口着色跟着源走
  const inserted = reroutes.find((n) => n.id !== ids.tail);
  if (inserted) {
    const color = await domOf(
      cdp,
      `[data-testid="port-${inserted.id}-out"] .react-flow__handle`,
      'getComputedStyle(el).backgroundColor',
    );
    const source = await domOf(
      cdp,
      `[data-testid="port-${ids.gen}-cloud"] .react-flow__handle`,
      'getComputedStyle(el).backgroundColor',
    );
    report.eq('reroute 的端口颜色随源类型变化', color, source);
  }

  // 加 reroute 与插进连线一条撤销：以前两条，Ctrl+Z 一次连线回来了、reroute 还孤零零地留着
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉插入的 reroute');
  const undoneReroute = await cdp.eval(`
    const d = window.__lyflow.snapshot().doc;
    return { reroutes: d.nodes.filter((n) => n.op === 'util.reroute').length, edge: d.edges.some((e) => e.id === ${lit(edgeId)}),
             past: window.__lyflow.stores.graph.getState().past.length };
  `);
  report.eq(
    'Ctrl+Z 一次：插进去的 reroute 没了、原来那条边回来，撤销栈回到插入之前',
    undoneReroute,
    { reroutes: 1, edge: true, past: pastBeforeReroute },
  );
  await edited(cdp, () => pressCtrl(cdp, 'y'), 'Ctrl+Y 重做插入 reroute');

  // 接不兼容的类型要被拒
  const verdict = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const plane = g.addNode('segment.ransac_plane', { x: 900, y: 400 });
    const v = g.connect(
      { node: ${lit(ids.tail)}, port: 'out' },
      { node: plane, port: 'cloud' },
    );
    const bad = window.__lyflow.stores.graph.getState().connect(
      { node: plane, port: 'inliers' },
      { node: ${lit(ids.tail)}, port: 'in' },
    );
    return { good: v.ok, bad: bad.ok, reason: bad.reason ?? '' };
  `);
  report.ok('推导成 PointCloud 之后能接到 PointCloud 端口', verdict.good, JSON.stringify(verdict));
  report.ok('接不兼容类型被拒', !verdict.bad, verdict.reason);

  // 在连线上插入算子：连线右键「插入算子…」、只选中一条连线时按 Tab，都打开算子搜索 —— 插得进的排前面、写着进出用
  // 哪两个端口；选中后插到线中间，一条撤销。以前右键只能插 reroute；Tab 加的节点按类型接到链尾，再拖到线上也插不进
  await newDoc(cdp);
  const ins = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 2000 } },
      { key: 'sor', op: 'filter.statistical_outlier' },
    ],
    [{ from: ['gen', 'cloud'], to: ['sor', 'cloud'] }],
  );
  await normalizeZoom(cdp, 0.6);
  const insBox = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ins.gen]: { x: 16, y: 60 },
    [ins.sor]: { x: Math.round(insBox.w * 0.7), y: 60 },
  });
  await nextFrames(cdp);
  const chainOf = () =>
    cdp.eval(`
    const d = window.__lyflow.snapshot().doc;
    const op = (id) => d.nodes.find((n) => n.id === id)?.op;
    return d.edges.map((e) => op(e.from.node) + '>' + op(e.to.node)).sort();
  `);
  const pastNow = () => cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`);
  const insEdge = await cdp.eval(`return window.__lyflow.snapshot().doc.edges[0].id;`);
  const mid = await centerOf(
    cdp,
    `.react-flow__edge[data-id="${insEdge}"] .react-flow__edge-interaction`,
  );
  mustOk(Boolean(mid), '拿到了 gen → sor 那条线的中点', mid);
  const insertedChain = [
    'filter.voxel_grid>filter.statistical_outlier',
    'gen.synthetic>filter.voxel_grid',
  ];
  // 1) 真右键连线 → 插入算子…
  const pastMenu = await pastNow();
  await clickAt(cdp, mid, { button: 'right' });
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="edge-ctx-insert"]')`,
    '连线右键菜单弹出来',
  );
  const insertItem = await centerOf(cdp, '[data-testid="edge-ctx-insert"]');
  mustOk(Boolean(insertItem), '连线右键菜单里有「插入算子…」', insertItem);
  await clickAt(cdp, insertItem);
  await settle(cdp, SEARCH_READY, '「插入算子…」打开搜索弹层');
  const offered = await cdp.eval(`
    const r = document.querySelector('.lyflow-search-popup__row');
    return { note: r?.querySelector('.lyflow-search-popup__port')?.textContent ?? null,
             placeholder: document.querySelector('.lyflow-search-popup__input')?.placeholder ?? null };
  `);
  await typeQuery(cdp, 'voxel', 'filter.voxel_grid');
  await edited(cdp, () => pressKey(cdp, 'Enter', 13), '回车把体素插到线上');
  const viaMenu = { chain: await chainOf(), steps: (await pastNow()) - pastMenu };
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉插入');
  const undoneInsert = await chainOf();
  // 2) 真点选连线 → Tab
  await clickAt(cdp, mid);
  await settle(
    cdp,
    `window.__lyflow.stores.ui.getState().selectedEdges.size === 1`,
    '真点选中了那条连线',
  );
  await pressKey(cdp, 'Tab', 9);
  await settle(cdp, SEARCH_READY, 'Tab 打开搜索弹层');
  await typeQuery(cdp, 'voxel', 'filter.voxel_grid');
  await edited(cdp, () => pressKey(cdp, 'Enter', 13), '回车把体素插到选中的线上');
  report.eq(
    '连线右键「插入算子…」与选中连线按 Tab：搜索里插得进的排前面并写着进出端口，选体素插到 gen 与 sor 中间，一条撤销',
    {
      note: offered.note !== null,
      between: /之间/.test(offered.placeholder ?? ''),
      viaMenu,
      undoneInsert,
      viaTab: await chainOf(),
    },
    {
      note: true,
      between: true,
      viaMenu: { chain: insertedChain, steps: 1 },
      undoneInsert: ['gen.synthetic>filter.statistical_outlier'],
      viaTab: insertedChain,
    },
  );

  // Ctrl+Delete：删掉中间的体素、gen 接回 sor（规则与静音透传一致），一条撤销。以前只能 Delete，上下游全断开
  const voxId = await cdp.eval(
    `return window.__lyflow.snapshot().doc.nodes.find((n) => n.op === 'filter.voxel_grid')?.id ?? null;`,
  );
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${voxId}"] .lyflow-node__head`));
  await settle(cdp, `${SELECTED}.has(${lit(voxId)})`, '真点选中了体素');
  const pastHeal = await pastNow();
  await edited(cdp, () => pressKey(cdp, 'Delete', 46, ['ctrl']), 'Ctrl+Delete 删掉体素');
  const healed = { chain: await chainOf(), steps: (await pastNow()) - pastHeal };
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回 Ctrl+Delete');
  report.eq(
    '选中中间的体素按 Ctrl+Delete：删掉它、gen 接回 sor，一条撤销；Ctrl+Z 一次回来',
    { ...healed, undone: await chainOf() },
    { chain: ['gen.synthetic>filter.statistical_outlier'], steps: 1, undone: insertedChain },
  );

  // 节点右键「换成别的算子…」：搜索里不列它自己、占位字写着换谁；选随机采样之后进出两条线照旧、id 不变，一条撤销
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${voxId}"] .lyflow-node__head`), {
    button: 'right',
  });
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="ctx-replace-op"]')`,
    '节点右键菜单弹出来',
  );
  const replaceItem = await centerOf(cdp, '[data-testid="ctx-replace-op"]');
  mustOk(Boolean(replaceItem), '节点右键菜单里有「换成别的算子…」', replaceItem);
  await clickAt(cdp, replaceItem);
  await settle(cdp, SEARCH_READY, '「换成别的算子…」打开搜索弹层');
  const replacing = await cdp.eval(`
    return { self: !!document.querySelector('.lyflow-search-popup__row[data-op-id="filter.voxel_grid"]'),
             named: /换成/.test(document.querySelector('.lyflow-search-popup__input')?.placeholder ?? '') };
  `);
  // 鼠标停在列表上、按 ↓ 让列表滚动：滚过来的行从静止的鼠标底下经过，高亮只跟键盘走
  const rowSel = (i) => `.lyflow-search-popup__item:nth-child(${i + 1}) .lyflow-search-popup__row`;
  const hover = await centerOf(cdp, rowSel(1));
  mustOk(hover !== null, '搜索弹层列着不止一行', hover);
  for (const dx of [-4, 0]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: hover.x + dx,
      y: hover.y,
      buttons: 0,
    });
  }
  await settle(
    cdp,
    `document.querySelector(${lit(rowSel(1))})?.classList.contains('lyflow-is-active') === true`,
    '鼠标移到第二行，高亮跟过去',
  );
  const keyedTo = await cdp.eval(
    `return Math.min(16, document.querySelectorAll('.lyflow-search-popup__row').length - 1);`,
  );
  for (let i = 1; i < keyedTo; i += 1) await pressKey(cdp, 'ArrowDown', 40);
  await nextFrames(cdp, 4);
  const keyNav = await cdp.eval(`
    const rows = [...document.querySelectorAll('.lyflow-search-popup__row')];
    const list = document.querySelector('.lyflow-search-popup__list');
    return { active: rows.findIndex((r) => r.classList.contains('lyflow-is-active')), scrolled: list.scrollTop > 0 };
  `);
  report.eq(
    '鼠标停在搜索列表上按 ↓：列表滚动后高亮仍是键盘选的那一行，不被鼠标底下滚过来的行抢走',
    keyNav,
    { active: keyedTo, scrolled: true },
  );
  const pastReplace = await pastNow();
  await typeQuery(cdp, '随机采样', 'filter.random_sample');
  await edited(cdp, () => pressKey(cdp, 'Enter', 13), '回车换成随机采样');
  const replaced = {
    chain: await chainOf(),
    steps: (await pastNow()) - pastReplace,
    kept: await cdp.eval(
      `return window.__lyflow.snapshot().doc.nodes.find((n) => n.id === ${lit(voxId)})?.op ?? null;`,
    ),
  };
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 换回体素');
  report.eq(
    '节点右键「换成别的算子…」：搜索不列它自己、占位字写着换谁；选随机采样后进出两条线照旧、id 不变，一条撤销；Ctrl+Z 换回体素',
    { ...replacing, ...replaced, undone: await chainOf() },
    {
      self: false,
      named: true,
      chain: [
        'filter.random_sample>filter.statistical_outlier',
        'gen.synthetic>filter.random_sample',
      ],
      steps: 1,
      kept: 'filter.random_sample',
      undone: insertedChain,
    },
  );

  // 选中一个节点按 Tab：新算子接在它的输出后面、放在它右边（右边已经有下游就往下让，并出一条分支），选中新节点、
  // 焦点给它；接着按 Tab 从新节点再接一个。以前 Tab 不管选中的节点：放在鼠标处，自动连线在几个来源之间挑不出就不接
  const genId = await cdp.eval(
    `return window.__lyflow.snapshot().doc.nodes.find((n) => n.op === 'gen.synthetic').id;`,
  );
  const boxOf = (id) =>
    cdp.eval(`
    const r = document.querySelector('[data-testid="node-' + ${lit(id)} + '"]')?.getBoundingClientRect();
    return r ? { l: r.left, t: r.top, r: r.right, b: r.bottom } : null;
  `);
  const tabState = () =>
    cdp.eval(`
    const s = window.__lyflow.snapshot();
    const id = s.selected.length === 1 ? s.selected[0] : null;
    const into = s.doc.edges.find((e) => e.to.node === id);
    return { id, op: s.doc.nodes.find((n) => n.id === id)?.op ?? null,
             from: into ? into.from.node + '.' + into.from.port : null,
             focused: document.activeElement?.closest('.react-flow__node')?.getAttribute('data-id') ?? null };
  `);
  const overlaps = (a, b) => a && b && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  // 新节点选中了、焦点给了它（编辑器在取景动画播完之后才给焦点）
  const tabPicked = (prev) =>
    settle(
      cdp,
      `(() => { const s = window.__lyflow.snapshot();
    const id = s.selected.length === 1 ? s.selected[0] : null;
    return id !== null && id !== ${lit(prev)} && document.activeElement?.closest('.react-flow__node')?.getAttribute('data-id') === id; })()`,
      '回车加的新节点选中并拿到焦点',
    );
  const pastBranch = await pastNow();
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${genId}"] .lyflow-node__head`));
  await settle(cdp, `${SELECTED}.has(${lit(genId)})`, '真点选中了 gen');
  await pressKey(cdp, 'Tab', 9);
  await settle(cdp, SEARCH_READY, 'Tab 打开搜索弹层');
  const branchNote = await cdp.eval(
    `return document.querySelector('.lyflow-search-popup__input')?.placeholder ?? null;`,
  );
  const moreBefore = await cdp.eval(
    `return document.querySelector('[data-testid="search-more"]')?.textContent ?? null;`,
  );
  await typeQuery(cdp, '随机采样', 'filter.random_sample');
  // 搜索弹层底下写着当前那一行的算子说明与进出端口；列不下的写「还有 N 个」
  const detail = await cdp.eval(`
    const d = document.querySelector('[data-testid="search-detail"]');
    const op = window.__lyflow.stores.manifest.getState().operatorsById.get('filter.random_sample');
    return { op: d?.dataset.opId ?? null, doc: d?.querySelector('.lyflow-search-popup__doc')?.textContent ?? null, want: op?.doc ?? null,
             io: d?.querySelector('.lyflow-search-popup__io')?.textContent ?? null,
             more: document.querySelector('[data-testid="search-more"]')?.textContent ?? null };
  `);
  report.ok(
    '搜索弹层：空查询时列不下的写「还有 N 个」；打字之后底下写着当前那一行（随机采样）的说明与进出端口',
    /^还有 \d+ 个/.test(moreBefore ?? '') &&
      detail.op === 'filter.random_sample' &&
      detail.doc === detail.want &&
      !!detail.want &&
      /^输入 .*（PointCloud）.*→输出 .*（PointCloud）/.test(detail.io ?? '') &&
      detail.more === null,
    JSON.stringify({ moreBefore, detail }),
  );
  await pressKey(cdp, 'Enter', 13);
  await tabPicked(genId);
  const t1 = await tabState();
  const [genBox, voxBox, t1Box] = [await boxOf(genId), await boxOf(voxId), await boxOf(t1.id)];
  report.ok(
    '选中 gen 按 Tab 选随机采样：接在 gen.cloud 后面，放在 gen 右边、不压着已有的体素（并出一条分支），选中它、焦点在它上面',
    t1.op === 'filter.random_sample' &&
      t1.from === `${genId}.cloud` &&
      t1.focused === t1.id &&
      t1Box &&
      genBox &&
      t1Box.l > genBox.r &&
      !overlaps(t1Box, voxBox) &&
      /^接到 .+ 的算子/.test(branchNote ?? ''),
    JSON.stringify({ branchNote, t1, genBox, voxBox, t1Box }),
  );
  await pressKey(cdp, 'Tab', 9);
  await settle(cdp, SEARCH_READY, 'Tab 打开搜索弹层');
  await typeQuery(cdp, 'voxel', 'filter.voxel_grid');
  await pressKey(cdp, 'Enter', 13);
  await tabPicked(t1.id);
  const t2 = await tabState();
  const t2Box = await boxOf(t2.id);
  report.ok(
    '接着按 Tab 选体素：从刚加的随机采样接出、放在它右边，选中它、焦点在它上面',
    t2.op === 'filter.voxel_grid' &&
      t2.from === `${t1.id}.cloud` &&
      t2.focused === t2.id &&
      t2Box &&
      t1Box &&
      t2Box.l > t1Box.r,
    JSON.stringify({ t2, t2Box }),
  );
  // 回到随机采样再按 Tab：它右边已经是刚接的体素，新节点往下让、不压着它（并出第二条分支）。这次真框选它 ——
  // 框选会把相连的线一起选上，照样算「只选中了一个节点」
  const t1Now = await boxOf(t1.id);
  await dragSelection(
    cdp,
    { x: t1Now.l - 10, y: t1Now.t - 10 },
    { x: t1Now.r + 10, y: t1Now.b + 10 },
    { steps: 8 },
  );
  await settle(
    cdp,
    `${SELECTED}.size === 1 && ${SELECTED}.has(${lit(t1.id)}) && window.__lyflow.stores.ui.getState().selectedEdges.size >= 1`,
    '框选选上了随机采样',
  );
  const boxed = await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    return { nodes: [...ui.selectedNodes], edges: ui.selectedEdges.size };
  `);
  await pressKey(cdp, 'Tab', 9);
  await settle(cdp, SEARCH_READY, 'Tab 打开搜索弹层');
  await typeQuery(cdp, 'voxel', 'filter.voxel_grid');
  await pressKey(cdp, 'Enter', 13);
  await tabPicked(t1.id);
  const t3 = await tabState();
  const t3Box = await boxOf(t3.id);
  const branchSteps = (await pastNow()) - pastBranch;
  for (let i = 0; i < 3; i += 1) {
    await edited(cdp, () => pressCtrl(cdp, 'z'), `Ctrl+Z 第 ${i + 1} 下`);
  }
  report.ok(
    '框选随机采样（连着的线一起选上）再按 Tab：照样从它接出；右边已有下游，新节点往下让到它下面、不压着；三次各一条撤销，Ctrl+Z 三下回到原样',
    boxed.nodes.length === 1 &&
      boxed.nodes[0] === t1.id &&
      boxed.edges >= 1 &&
      t3.from === `${t1.id}.cloud` &&
      t3Box &&
      t2Box &&
      t3Box.l > t1Box.r &&
      t3Box.t >= t2Box.b &&
      !overlaps(t3Box, t2Box) &&
      branchSteps === 3 &&
      JSON.stringify(await chainOf()) === JSON.stringify(insertedChain),
    JSON.stringify({ boxed, t3, t3Box, branchSteps }),
  );
}

// ------------------------------------------------------------- 迁移

async function suiteMigration(cdp, report, ws) {
  report.section('迁移：旧图原样打开、节点标红、运行被拒');

  const fixture = path.join(ws.dir, '老版本 随机抽样.lyflow.json');
  fs.writeFileSync(
    fixture,
    JSON.stringify(
      {
        schemaVersion: 1,
        id: '01J8XQZ4K7N3M2R5V8W1YB6TCD',
        name: '迁移 fixture',
        nodes: [
          {
            id: 'g',
            op: 'gen.synthetic',
            opVersion: '1.0.0',
            params: { pointCount: 5000 },
            ui: { position: { x: 40, y: 80 } },
          },
          {
            id: 's',
            op: 'filter.random_sample',
            opVersion: '1.0.0',
            params: { count: 777, seed: 4 },
            ui: { position: { x: 300, y: 80 } },
          },
        ],
        edges: [{ id: 'e1', from: { node: 'g', port: 'cloud' }, to: { node: 's', port: 'cloud' } }],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const before = fs.readFileSync(fixture, 'utf8');
  const loaded = await cdp.eval(`
    const b = window.__lyflow;
    b.stores.ui.getState().closeSearch();
    const out = await b.transport.loadGraph(${lit(fixture)});
    b.stores.graph.getState().loadDoc(out.doc, ${lit(fixture)});
    await b.validate();
    const s = b.snapshot();
    return { keys: Object.keys(out).sort(), node: out.doc.nodes.find(x => x.id === 's'),
             dirty: b.stores.graph.getState().dirty, undo: s.undoLabel,
             diags: (s.validation['s'] ?? []).map(d => ({ kind: d.kind, severity: d.severity, notes: d.notes?.length ?? 0 })) };
  `);
  report.eq('load_graph 只回 doc', JSON.stringify(loaded.keys), JSON.stringify(['doc']));
  report.eq('旧参数原样保留', loaded.node?.params?.count, 777);
  report.eq('旧 opVersion 原样保留', loaded.node?.opVersion, '1.0.0');
  report.ok(
    '打开后不标脏、没有撤销记录',
    loaded.dirty === false && loaded.undo === null,
    JSON.stringify(loaded),
  );
  report.ok(
    '节点 s 带一条 error 级迁移诊断，附手动修改说明',
    loaded.diags.some((d) => d.kind === 'migration' && d.severity === 'error' && d.notes > 0),
    JSON.stringify(loaded.diags),
  );

  await cdp.waitFor(`!!document.querySelector('[data-testid="node-invalid-s"]')`, {
    timeoutMs: 5000,
    what: '旧节点在画布上标红',
  });
  report.ok(
    '画布上旧节点标红，码是 migration',
    ((await domOf(cdp, '[data-testid="node-invalid-s"]', "el.getAttribute('data-codes')")) ?? '')
      .split(',')
      .includes('migration'),
  );
  await select(cdp, 's');
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="inspector-migration-notes"] li')`,
    '检查器列出手动修改说明',
  );
  report.eq(
    '检查器的校验栏逐条列出手动修改说明',
    await domOf(
      cdp,
      '[data-testid="inspector-migration-notes"]',
      "el.querySelectorAll('li').length",
    ),
    loaded.diags.find((d) => d.kind === 'migration')?.notes,
  );

  const run = await cdp.eval(`
    const b = window.__lyflow;
    b.stores.execution.getState().reset();
    await b.run();
    return true;
  `);
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState().runStatus; return s !== 'idle' && s !== 'running'; })()`,
    { timeoutMs: 30_000, what: '运行结束或被拒' },
  );
  const after = await cdp.eval(`
    const s = window.__lyflow.snapshot();
    return { status: s.run.status, sState: s.run.nodes['s']?.state ?? null, dirty: window.__lyflow.stores.graph.getState().dirty };
  `);
  report.ok(
    '运行被拒：状态是 error，节点 s 没有跑完',
    run === true && after.status === 'error' && after.sState !== 'done',
    JSON.stringify(after),
  );
  report.ok('拒绝运行后图仍未改动', after.dirty === false, JSON.stringify(after));
  report.eq('磁盘上的旧图一个字节都没变', fs.readFileSync(fixture, 'utf8'), before);

  // 顶层图参数：编辑器只原样保留，经 Tauri 后端保存再打开也不能丢。
  // 绑定目标 s.seed 从节点上拿掉 —— 同一个参数两处定义是 param_conflict。
  const graphParams = { seedAll: { type: 'int', default: 4, binds: ['s.seed'], doc: '抽样种子' } };
  const kept = await cdp.eval(`
    const b = window.__lyflow;
    const doc = structuredClone(b.stores.graph.getState().doc);
    doc.params = ${lit(graphParams)};
    delete doc.nodes.find(x => x.id === 's').params.seed;
    await b.transport.saveGraph(${lit(fixture)}, doc);
    const out = await b.transport.loadGraph(${lit(fixture)});
    b.stores.graph.getState().loadDoc(out.doc, ${lit(fixture)});
    await b.transport.saveGraph(${lit(fixture)}, b.stores.graph.getState().doc);
    const back = await b.transport.loadGraph(${lit(fixture)});
    return JSON.stringify(back.doc.params);
  `);
  report.eq('顶层 params 经后端保存、打开、再保存原样保留', kept, JSON.stringify(graphParams));
}

// ---------------------------------------------------------- 热重载装置

async function suiteHotReload(cdp, report) {
  report.section('热重载：开发期装置已就位');

  const info = await cdp.eval(`return await window.__lyflow.transport.getCoreInfo();`);
  // 安装包里不开（release 构建，bridge/src/core_ffi.rs 的 watch_source），那一条在 run.mjs 的「安装包」组里验
  const packaged = process.env.LYFLOW_E2E_PACKAGED === '1';
  report.ok(
    packaged ? '安装包：core 报告了代数，热重载关着' : 'core 报告了热重载能力与代数',
    info?.hotReload === !packaged,
    JSON.stringify(info),
  );
  report.eq('启动时是第 0 代', info?.generation, 0);
  // 状态栏的「热重载 · 第 N 代」只在开着时出现
  report.eq(
    packaged ? '状态栏没有热重载角标' : '状态栏的代数与 core 一致',
    await domOf(cdp, '[data-testid="statusbar-generation"]', "el.getAttribute('data-generation')"),
    packaged ? null : String(info?.generation ?? 0),
  );
  // 换代本身在 cargo test 里验（hot_reload_swaps_in_a_fresh_generation）：
  // CDP 没法在一次会话里重编 C++。
}

// ------------------------------------------------------------- 参数联动

async function suiteParamLinkage(cdp, report) {
  report.section('参数联动：visibleWhen 隐藏的参数不渲染也不校验必填');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 2000 } },
      { key: 'rs', op: 'filter.random_sample' },
    ],
    [{ from: ['gen', 'cloud'], to: ['rs', 'cloud'] }],
  );
  await select(cdp, ids.rs);
  await settle(cdp, inspectorShows(ids.rs), '检查器换成随机采样');

  const byMode = async () =>
    cdp.eval(`
      return {
        keepCount: !!document.querySelector('[data-testid="param-keepCount"]'),
        keepRatio: !!document.querySelector('[data-testid="param-keepRatio"]'),
      };
    `);

  report.eq('mode=count 时只显示 keepCount', await byMode(), { keepCount: true, keepRatio: false });

  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.rs)}, 'mode', 'ratio');
    return true;
  `);
  await settle(
    cdp,
    `!document.querySelector('[data-testid="param-keepCount"]') && !!document.querySelector('[data-testid="param-keepRatio"]')`,
    '换成 ratio 后检查器重画',
  );
  report.eq('换成 ratio 后只显示 keepRatio', await byMode(), { keepCount: false, keepRatio: true });

  // C++ 侧：隐藏的 path 参数不报「还没有选择文件」
  const diags = await cdp.eval(`
    const b = window.__lyflow;
    const g = b.stores.graph.getState();
    return await b.transport.validateGraph(g.doc, g.filePath);
  `);
  report.eq('隐藏参数没有把图判成非法', diags.filter((d) => d.severity === 'error').length, 0);

  // enabledWhen：passthrough 选了 intensity 时 keepOrganized 该禁用
  const pass = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const id = g.addNode('filter.passthrough', { x: 600, y: 80 });
    window.__lyflow.stores.graph.getState().setParam(id, 'field', 'intensity');
    window.__lyflow.stores.ui.getState().setSelection([id], []);
    return id;
  `);
  await settle(cdp, inspectorShows(pass), '检查器换成直通滤波');
  // keepOrganized 在「高级」组里：Inspector 默认收起（与参数面板同一规则），展开才看得到
  const folded = await cdp.eval(`
    return {
      collapsed: !!document.querySelector('.lyflow-insp__group--advanced[data-open="0"]'),
      rowShown: !!document.querySelector('[data-testid="param-keepOrganized"]'),
    };
  `);
  report.eq('高级组默认收起，里面的参数行不渲染', folded, { collapsed: true, rowShown: false });
  await openInspectorAdvanced(cdp);
  const disabled = await domOf(
    cdp,
    '[data-testid="param-keepOrganized"] input[type="checkbox"]',
    'el.disabled',
  );
  report.ok('enabledWhen 不满足时控件被禁用', disabled === true, `disabled=${disabled}`);
  void pass;
}

// ----------------------------------------------- 连线手感

/** 落点偏离端口中心 16 px 仍然能连上（connectionRadius = 24）。 */
async function suiteSnap(cdp, report) {
  report.section('连线端口吸附');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 3000 } },
      { key: 'voxel', op: 'filter.voxel_grid' },
    ],
    [],
  );
  await waitForNodes(cdp, ids);
  await normalizeZoom(cdp);
  await placeAtScreen(cdp, { [ids.gen]: { x: 20, y: 40 }, [ids.voxel]: { x: 300, y: 40 } });

  const source = await centerOf(cdp, `[data-testid="port-${ids.gen}-cloud"] .react-flow__handle`);
  const target = await centerOf(cdp, `[data-testid="port-${ids.voxel}-cloud"] .react-flow__handle`);
  mustOk(Boolean(source && target), '拿到了两个端口的位置', JSON.stringify({ source, target }));

  // connectionRadius 的单位是**画布坐标**，所以屏幕上的偏移量要乘缩放
  const k = await viewportScale(cdp);
  await dragMouse(cdp, source, {
    x: target.x - Math.round(16 * k),
    y: target.y - Math.round(10 * k),
  });
  const edges = await cdp.eval(`return window.__lyflow.snapshot().doc.edges;`);
  report.ok(
    '落点偏 16 个画布像素仍然吸附上了',
    edges.length === 1 && edges[0].to.node === ids.voxel,
    JSON.stringify(edges),
  );
}

/** 拖线中兼容端口高亮、不兼容端口置灰。 */
async function suitePortHints(cdp, report) {
  report.section('拖线时的端口兼容性可视化');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 1000 } },
      { key: 'voxel', op: 'filter.voxel_grid' },
      { key: 'crop', op: 'filter.crop_box', row: 1 },
    ],
    [],
  );
  await waitForNodes(cdp, ids);

  const highlight = await cdp.eval(`
    const b = window.__lyflow;
    b.stores.ui.getState().beginConnection(
      { node: ${lit(ids.gen)}, port: 'cloud', side: 'output' },
      new Set([${lit(`${ids.crop}:cloud`)}]),
    );
    await new Promise(r => setTimeout(r, 200));
    const ok = document.querySelector('[data-testid="port-${ids.crop}-cloud"]');
    const bad = document.querySelector('[data-testid="port-${ids.voxel}-cloud"]');
    const out = {
      compatible: ok ? ok.getAttribute('data-port-verdict') : null,
      incompatible: bad ? bad.getAttribute('data-port-verdict') : null,
      faded: bad ? Number(getComputedStyle(bad).opacity) : null,
    };
    b.stores.ui.getState().endConnection();
    await new Promise(r => setTimeout(r, 150));
    out.after = ok ? ok.getAttribute('data-port-verdict') : null;
    return out;
  `);
  report.eq('兼容端口被标成 compatible', highlight.compatible, 'compatible');
  report.eq('不兼容端口被标成 incompatible', highlight.incompatible, 'incompatible');
  report.ok('不兼容端口真的被压暗了', (highlight.faded ?? 1) < 0.5, String(highlight.faded));
  report.eq('松手之后标记清掉', highlight.after, null);
}

/** 拖离输入端 → 另一端跟着鼠标 → 落到别的兼容端口上。 */
async function suiteReconnect(cdp, report) {
  report.section('拖离输入端连线，另一端跟着鼠标');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 1000 } },
      { key: 'voxel', op: 'filter.voxel_grid' },
      { key: 'crop', op: 'filter.crop_box', row: 1 },
    ],
    [{ from: ['gen', 'cloud'], to: ['voxel', 'cloud'] }],
  );
  await waitForNodes(cdp, ids);
  // 两端拉够远：重连端点在端口外侧 reconnectRadius 处，离上游节点太近就会
  // 落在它的方块上，一按下去变成拖节点。缩放先压下去，否则塞不下两个节点。
  await normalizeZoom(cdp, 0.6);
  const box = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 16, y: 40 },
    [ids.voxel]: { x: Math.round(box.w * 0.62), y: 40 },
    [ids.crop]: { x: Math.round(box.w * 0.62), y: Math.round(box.h * 0.55) },
  });

  // React Flow 把可重连的端点画成一个 circle.react-flow__edgeupdater-target，
  // 位置在端口外侧 reconnectRadius 处 —— 从端口中心起手会被当成「新建连线」。
  const anchor = await centerOf(cdp, '.react-flow__edgeupdater-target');
  mustOk(Boolean(anchor), '连线的可重连端点存在', JSON.stringify(anchor));
  const hit = await cdp.eval(`
    const el = document.elementFromPoint(${anchor.x}, ${anchor.y});
    return el ? String(el.getAttribute('class') ?? el.tagName) : null;
  `);
  report.ok('重连端点没有被上游节点盖住', String(hit).includes('edgeupdater'), `点上是 ${hit}`);

  const newTarget = await centerOf(
    cdp,
    `[data-testid="port-${ids.crop}-cloud"] .react-flow__handle`,
  );
  if (!newTarget) {
    report.fail('找不到新的落点端口', '');
    return;
  }
  await edited(cdp, () => dragMouse(cdp, anchor, newTarget, { steps: 18 }), '拖线头改接');

  const after = await cdp.eval(`
    const s = window.__lyflow.snapshot();
    return { edges: s.doc.edges, undoLabel: s.undoLabel };
  `);
  report.ok(
    '拖离输入端后改接到了另一个端口',
    after.edges.length === 1 && after.edges[0].to.node === ids.crop,
    JSON.stringify(after.edges),
  );
  report.eq('改接是一条撤销记录', after.undoLabel, '改接连线');

  // 线头松在节点的身子上（没对准端口）：改接到它唯一能接的那个输入，一条撤销、不弹搜索面板。以前当成松在空白处：
  // 断开、弹「添加算子」。React Flow 改接时也调 onConnectEnd，两边都接的话会接出两条一样的线
  const anchor2 = await centerOf(cdp, '.react-flow__edgeupdater-target');
  const voxelBody = await cdp.eval(`
    const r = document.querySelector('[data-testid="node-${ids.voxel}"]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width * 0.6), y: Math.round(r.top + r.height * 0.6) };
  `);
  const pastBeforeBody = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await edited(
    cdp,
    () => dragMouse(cdp, anchor2, voxelBody, { steps: 18 }),
    '线头松在体素的身子上',
  );
  const onBody = await cdp.eval(`
    const s = window.__lyflow.snapshot();
    return { edges: s.doc.edges.map((e) => e.from.node + '>' + e.to.node + '.' + e.to.port), undoLabel: s.undoLabel,
             added: window.__lyflow.stores.graph.getState().past.length - ${pastBeforeBody}, search: !!document.querySelector('.lyflow-search-popup') };
  `);
  report.eq('线头松在节点身子上：改接到它唯一的输入，一条撤销，不弹搜索面板', onBody, {
    edges: [`${ids.gen}>${ids.voxel}.cloud`],
    undoLabel: '改接连线',
    added: 1,
    search: false,
  });

  // 线头改接到一个已接着线的输入上（crop 已经接着 gen2）：换来源 —— 顶掉 gen2→crop，与改接一起一条撤销
  const gen2 = await cdp.eval(`
    const id = window.__lyflow.stores.graph.getState().addNode('gen.synthetic', { x: 0, y: 0 });
    window.__lyflow.stores.graph.getState().connect({ node: id, port: 'cloud' }, { node: ${lit(ids.crop)}, port: 'cloud' });
    return id;
  `);
  await placeAtScreen(cdp, { [gen2]: { x: 16, y: Math.round(box.h * 0.55) } });
  await settle(cdp, shown([gen2]), '新加的 gen2 画出来了');
  await nextFrames(cdp);
  const genEdge = await cdp.eval(
    `return window.__lyflow.snapshot().doc.edges.find((e) => e.from.node === ${lit(ids.gen)}).id;`,
  );
  const anchor3 = await centerOf(
    cdp,
    `.react-flow__edge[data-id="${genEdge}"] .react-flow__edgeupdater-target`,
  );
  const cropIn = await centerOf(cdp, `[data-testid="port-${ids.crop}-cloud"] .react-flow__handle`);
  mustOk(anchor3 != null && cropIn != null, 'gen→voxel 的线头与 crop 的输入都找得到', {
    anchor3,
    cropIn,
  });
  const pastBeforeSwap = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await edited(cdp, () => dragMouse(cdp, anchor3, cropIn, { steps: 18 }), '线头改接到 crop 上');
  const edgesNow = () =>
    cdp.eval(
      `return window.__lyflow.snapshot().doc.edges.map((e) => e.from.node + '>' + e.to.node + '.' + e.to.port).sort();`,
    );
  const swapped = {
    edges: await edgesNow(),
    added:
      (await cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`)) -
      pastBeforeSwap,
    rejected: await cdp.eval(
      `const t = window.__lyflow.stores.ui.getState().toast; return t && /已有连线/.test(t.text) ? t.text : null;`,
    ),
  };
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回换来源');
  report.eq(
    '线头改接到已接着线的 crop 上：顶掉 gen2→crop、一条撤销、不弹「已有连线」；Ctrl+Z 一次两条都回来',
    { ...swapped, undone: await edgesNow() },
    {
      edges: [`${ids.gen}>${ids.crop}.cloud`],
      added: 1,
      rejected: null,
      undone: [`${gen2}>${ids.crop}.cloud`, `${ids.gen}>${ids.voxel}.cloud`].sort(),
    },
  );
}

/** 把一个孤立节点拖到连线上 → 自动插入到中间。 */
async function suiteInsertOnEdge(cdp, report) {
  report.section('拖节点到连线上自动插入');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 1000 } },
      { key: 'crop', op: 'filter.crop_box' },
      { key: 'free', op: 'filter.voxel_grid', row: 2 },
    ],
    [{ from: ['gen', 'cloud'], to: ['crop', 'cloud'] }],
  );
  await waitForNodes(cdp, ids);
  await normalizeZoom(cdp, 0.6);
  // 摆开：两端拉远、待插入的那个放在**上方**（下方会被抽屉和状态栏盖住），
  // 拖下来正好压在连线中点上
  const insertBox = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 16, y: Math.round(insertBox.h * 0.55) },
    [ids.crop]: { x: Math.round(insertBox.w * 0.62), y: Math.round(insertBox.h * 0.55) },
    [ids.free]: { x: Math.round(insertBox.w * 0.3), y: 30 },
  });
  await cdp.eval(`
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.free)}], []);
    return true;
  `);
  await nextFrames(cdp);

  // 命中判定在**画布坐标**里，用的是直线段而不是渲染出来的贝塞尔。落点按 doc 的
  // 位置 + 量测尺寸算准再换算成屏幕像素 —— 照视觉中点拖会差十几个像素。
  const plan = await cdp.eval(`
    const k = new DOMMatrixReadOnly(
      getComputedStyle(document.querySelector('.react-flow__viewport')).transform).a;
    const doc = window.__lyflow.snapshot().doc;
    const el = (id) => document.querySelector('[data-testid="node-' + id + '"]');
    const box = (id) => {
      const r = el(id).getBoundingClientRect();
      const p = doc.nodes.find(n => n.id === id).ui.position;
      return { x: p.x, y: p.y, w: r.width / k, h: r.height / k };
    };
    const a = box(${lit(ids.gen)}), b = box(${lit(ids.crop)}), me = box(${lit(ids.free)});
    const from = { x: a.x + a.w, y: a.y + a.h / 2 };
    const to = { x: b.x, y: b.y + b.h / 2 };
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    const center = { x: me.x + me.w / 2, y: me.y + me.h / 2 };
    const head = el(${lit(ids.free)}).querySelector('.lyflow-node__head').getBoundingClientRect();
    const grab = { x: Math.round(head.left + head.width / 2), y: Math.round(head.top + head.height / 2) };
    return {
      grab,
      drop: {
        x: Math.round(grab.x + (mid.x - center.x) * k),
        y: Math.round(grab.y + (mid.y - center.y) * k),
      },
    };
  `);
  if (!plan) {
    report.fail('拿不到拖动的起止点', '');
    return;
  }
  const freeAt = await cdp.eval(
    `return window.__lyflow.snapshot().doc.nodes.find((n) => n.id === ${lit(ids.free)}).ui.position;`,
  );
  const pastBeforeDrag = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await edited(cdp, () => dragMouse(cdp, plan.grab, plan.drop, { steps: 20 }), '把节点拖到连线上');

  const edges = await cdp.eval(`return window.__lyflow.snapshot().doc.edges;`);
  const inserted =
    edges.length === 2 &&
    edges.some((e) => e.to.node === ids.free) &&
    edges.some((e) => e.from.node === ids.free);
  report.ok('拖到连线上自动插入到中间', inserted, JSON.stringify(edges));
  report.ok(
    '插入之后原来那条边没了',
    !edges.some((e) => e.from.node === ids.gen && e.to.node === ids.crop),
    JSON.stringify(edges),
  );
  // 拖动与插入一条撤销：以前先记「移动节点」再记一条插入，Ctrl+Z 一次节点还插在线上
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回拖到线上');
  const back = await cdp.eval(`
    const d = window.__lyflow.snapshot().doc;
    return { edges: d.edges.map((e) => e.from.node + '>' + e.to.node), at: d.nodes.find((n) => n.id === ${lit(ids.free)}).ui.position,
             past: window.__lyflow.stores.graph.getState().past.length };
  `);
  report.eq('Ctrl+Z 一次：原来那条边回来、节点回到拖之前的地方，撤销栈回到拖之前', back, {
    edges: [`${ids.gen}>${ids.crop}`],
    at: freeAt,
    past: pastBeforeDrag,
  });
}

// ------------------------------------------------------------ 搜索接上

export async function checkOperatorSearch(cdp, report) {
  const setQuery = (selector, value) =>
    cdp.eval(`
    const input = document.querySelector(${lit(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${lit(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  `);
  if (
    await cdp.eval(
      `return document.querySelector('.lyflow-palette').getClientRects().length === 0;`,
    )
  ) {
    await clickAt(cdp, await centerOf(cdp, '[data-testid="nav-nodes"]'));
  }
  for (const query of ['体素 降采样', 'voxl', 'grid 降采样']) {
    await setQuery('.lyflow-palette__search input', query);
    await nextFrames(cdp);
    const paletteFirst = await cdp.eval(
      `return document.querySelector('.lyflow-palette .lyflow-op-row')?.dataset.opId;`,
    );
    await cdp.eval(
      `window.__lyflow.stores.ui.getState().openSearch({ screen: { x: 500, y: 180 }, flow: { x: 0, y: 0 } });`,
    );
    await settle(
      cdp,
      `!!document.querySelector('.lyflow-search-popup__input')`,
      '画布搜索弹层打开',
    );
    await setQuery('.lyflow-search-popup__input', query);
    await nextFrames(cdp);
    const popupFirst = await cdp.eval(
      `return document.querySelector('.lyflow-search-popup__row')?.dataset.opId;`,
    );
    report.eq(
      `算子库与画布搜索「${query}」返回一致的专业算子`,
      { paletteFirst, popupFirst },
      { paletteFirst: 'filter.voxel_grid', popupFirst: 'filter.voxel_grid' },
    );
    const composition = await cdp.eval(`
      const before = window.__lyflow.stores.graph.getState().doc.nodes.length;
      const event = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true });
      document.querySelector('.lyflow-search-popup__input').dispatchEvent(event);
      return { open: !!document.querySelector('.lyflow-search-popup'), added: window.__lyflow.stores.graph.getState().doc.nodes.length - before, prevented: event.defaultPrevented };
    `);
    report.eq(`搜索「${query}」时输入法确认文字不会误添加节点`, composition, {
      open: true,
      added: 0,
      prevented: false,
    });
    await pressEscape(cdp);
  }
  await setQuery('.lyflow-palette__search input', 'voxel');
  await nextFrames(cdp);
  report.eq(
    '侧栏搜索的输入法确认不会触发算子详情选择',
    await cdp.eval(`
    const before = window.__lyflow.stores.ui.getState().inspectedOperator;
    const event = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true });
    document.querySelector('.lyflow-palette__search input').dispatchEvent(event);
    return { changed: window.__lyflow.stores.ui.getState().inspectedOperator !== before, prevented: event.defaultPrevented };
  `),
    { changed: false, prevented: false },
  );
  await setQuery('.lyflow-palette__search input', '');
}

async function suiteDropToSearch(cdp, report) {
  report.section('连线中途松手 → 搜索面板 → 自动接上');

  await newDoc(cdp);
  await checkOperatorSearch(cdp, report);
  const ids = await buildGraph(
    cdp,
    [{ key: 'gen', op: 'gen.synthetic', params: { pointCount: 1000 } }],
    [],
  );
  await waitForNodes(cdp, ids);
  await normalizeZoom(cdp);
  await placeAtScreen(cdp, { [ids.gen]: { x: 40, y: 60 } });

  const source = await centerOf(cdp, `[data-testid="port-${ids.gen}-cloud"] .react-flow__handle`);
  if (!source) {
    report.fail('找不到源端口', '');
    return;
  }
  const pastBeforePick = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await dragMouse(cdp, source, { x: source.x + 320, y: source.y + 160 }, { steps: 14 });
  await settle(cdp, `!!document.querySelector('.lyflow-search-popup')`, '松手在空白处弹出搜索面板');
  report.ok(
    '松手在空白处弹出了搜索面板',
    await cdp.eval(`return !!document.querySelector('.lyflow-search-popup');`),
  );
  const popup = await cdp.eval(`return window.__lyflow.stores.ui.getState().searchPopup;`);
  report.ok(
    '面板记住了是从哪个端口拖出来的',
    popup?.pendingFrom?.node === ids.gen && popup?.pendingFrom?.port === 'cloud',
    JSON.stringify(popup),
  );

  await cdp.eval(`
    const input = document.querySelector('.lyflow-search-popup__input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'voxel');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  `);
  await nextFrames(cdp);
  await cdp.eval(`
    const row = document.querySelector('.lyflow-search-popup__row');
    if (row) row.click();
    return true;
  `);
  await nextFrames(cdp);

  const doc = await cdp.eval(`return window.__lyflow.snapshot().doc;`);
  report.eq('选中算子后落了一个新节点', doc.nodes.length, 2);
  report.ok(
    '新节点自动接上了拖出的那个端口',
    doc.edges.length === 1 && doc.edges[0].from.node === ids.gen,
    JSON.stringify(doc.edges),
  );
  // 加节点与接线一条撤销：以前两条，Ctrl+Z 一次线没了、节点还在
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉新节点与连线');
  report.eq(
    'Ctrl+Z 一次：新节点与那条线一起撤掉，撤销栈回到加之前',
    await cdp.eval(
      `const d = window.__lyflow.snapshot().doc; return { nodes: d.nodes.length, edges: d.edges.length, past: window.__lyflow.stores.graph.getState().past.length };`,
    ),
    { nodes: 1, edges: 0, past: pastBeforePick },
  );

  // 再打开搜索面板（空查询）：刚用过的那个排在第一，标着「最近」；面板顶上也多了一组
  const added = doc.nodes.find((n) => n.id !== ids.gen)?.op;
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().openSearch({ screen: { x: 300, y: 200 }, flow: { x: 0, y: 0 } }); return true;`,
  );
  await settle(
    cdp,
    `!!document.querySelector('.lyflow-search-popup__row')`,
    '空查询的搜索面板打开',
  );
  const first = await cdp.eval(`
    const row = document.querySelector('.lyflow-search-popup__row');
    return row ? { op: row.dataset.opId, tag: row.querySelector('.lyflow-search-popup__why')?.textContent ?? null } : null;
  `);
  report.eq('空查询时刚用过的算子排第一、标着「最近」', first, { op: added, tag: '最近' });
  await pressEscape(cdp);
  await settle(cdp, `!document.querySelector('.lyflow-search-popup')`, 'Esc 收起搜索面板');
  // 拖线松在节点的身子上（没对准端口）：接上它唯一能接的那个输入，不弹搜索面板；能接的不止一个（合并点云的 a、b）
  // 时提示对准端口、什么也不接。以前两种都当成松在空白处，弹「添加算子」
  const extra = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { voxel: g.addNode('filter.voxel_grid', { x: 0, y: 0 }), merge: window.__lyflow.stores.graph.getState().addNode('util.merge', { x: 0, y: 0 }) };
  `);
  const mergeLabel = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.get('util.merge').label;`,
  );
  const dropBox = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 40, y: 60 },
    [extra.voxel]: { x: Math.round(dropBox.w * 0.5), y: 40 },
    [extra.merge]: { x: Math.round(dropBox.w * 0.5), y: Math.round(dropBox.h * 0.45) },
  });
  await settle(cdp, shown([ids.gen, extra.voxel, extra.merge]), '体素与合并点云画出来了');
  await nextFrames(cdp);
  const bodyOf = (id) =>
    cdp.eval(`
    const r = document.querySelector('[data-testid="node-${id}"]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width * 0.6), y: Math.round(r.top + r.height * 0.6) };
  `);
  const genPort = () => centerOf(cdp, `[data-testid="port-${ids.gen}-cloud"] .react-flow__handle`);
  const wired = () =>
    cdp.eval(
      `return window.__lyflow.snapshot().doc.edges.map((e) => e.from.node + '>' + e.to.node + '.' + e.to.port);`,
    );
  await edited(
    cdp,
    async () => dragMouse(cdp, await genPort(), await bodyOf(extra.voxel), { steps: 14 }),
    '拖线松在体素身子上',
  );
  report.eq(
    '拖线松在体素节点的身子上：接上它唯一的输入，不弹搜索面板',
    {
      edges: await wired(),
      search: await cdp.eval(`return !!document.querySelector('.lyflow-search-popup');`),
    },
    { edges: [`${ids.gen}>${extra.voxel}.cloud`], search: false },
  );
  await dragMouse(cdp, await genPort(), await bodyOf(extra.merge), { steps: 14 });
  await settle(
    cdp,
    `/端口能接/.test(window.__lyflow.stores.ui.getState().toast?.text ?? '')`,
    '松在合并点云身上弹出提示',
  );
  report.eq(
    '松在合并点云的身子上（a、b 都能接）：什么也不接，提示对准端口',
    {
      edges: await wired(),
      search: await cdp.eval(`return !!document.querySelector('.lyflow-search-popup');`),
      toast: await cdp.eval(`return window.__lyflow.stores.ui.getState().toast?.text ?? null;`),
    },
    {
      edges: [`${ids.gen}>${extra.voxel}.cloud`],
      search: false,
      toast: `${mergeLabel} 上有 2 个端口能接，拖到要接的那个端口上`,
    },
  );
  // 长一点的提示停得够读完（按字数算，警告至少 4 秒）。以前一律 2.6 秒，这一句没读完就收了
  // 反向断言：固定等过 3 秒多，看提示还在
  await sleep(3200);
  report.eq(
    '这条提示 3 秒多之后还在（以前 2.6 秒就收了）',
    await cdp.eval(`return document.querySelector('[data-testid="toast"]')?.textContent ?? null;`),
    `${mergeLabel} 上有 2 个端口能接，拖到要接的那个端口上`,
  );

  // 松在一个已接着线的输入上（合并的 a 已经接着 gen）：给它换来源 —— 顶掉 gen→a、接上体素→a，一条撤销；拖到它附近时
  // 端口亮成「替换」。以前当成松在节点身上、在整个节点里另找能接的：体素悄悄接进了隔壁的 b，没有任何提示
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().connect({ node: ${lit(ids.gen)}, port: 'cloud' }, { node: ${lit(extra.merge)}, port: 'a' }); return true;`,
  );
  await nextFrames(cdp);
  const voxOut = await centerOf(
    cdp,
    `[data-testid="port-${extra.voxel}-cloud"].lyflow-node-port--output .react-flow__handle`,
  );
  const mergeA = await centerOf(cdp, `[data-testid="port-${extra.merge}-a"] .react-flow__handle`);
  mustOk(voxOut != null && mergeA != null, '找得到体素的输出端口与合并的 a', { voxOut, mergeA });
  const pastBeforeReplace = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  {
    const held = { button: 'left', buttons: 1, clickCount: 1 };
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: voxOut.x,
      y: voxOut.y,
      buttons: 0,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: voxOut.x,
      y: voxOut.y,
      ...held,
    });
    for (let i = 1; i <= 12; i += 1) {
      const t = i / 12;
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(voxOut.x + (mergeA.x - voxOut.x) * t),
        y: Math.round(voxOut.y + (mergeA.y - voxOut.y) * t),
        ...held,
      });
      // 拖动的节奏：每一步之间留一点间隔，与 dragMouse 一样
      await sleep(15);
    }
  }
  const verdictMid = await cdp.eval(`return {
    a: document.querySelector('[data-testid="port-${extra.merge}-a"]')?.dataset.portVerdict ?? null,
    b: document.querySelector('[data-testid="port-${extra.merge}-b"]')?.dataset.portVerdict ?? null };`);
  await edited(
    cdp,
    () =>
      cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: mergeA.x,
        y: mergeA.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      }),
    '松在合并的 a 上换来源',
  );
  const replaced = {
    edges: (await wired()).filter((e) => e.includes(extra.merge)),
    past: await cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`),
  };
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回换来源');
  report.eq(
    '松在已接着线的合并.a 上：拖到附近时 a 亮成「替换」；松手换成体素→a、b 不碰、一条撤销；Ctrl+Z 一次回到 gen→a',
    {
      verdictMid,
      edges: replaced.edges,
      steps: replaced.past - pastBeforeReplace,
      undone: (await wired()).filter((e) => e.includes(extra.merge)),
    },
    {
      verdictMid: { a: 'replace', b: 'compatible' },
      edges: [`${extra.voxel}>${extra.merge}.a`],
      steps: 1,
      undone: [`${ids.gen}>${extra.merge}.a`],
    },
  );

  report.ok(
    '算子面板顶上有「最近用过」一组，里面有它',
    await cdp.eval(
      `return !!document.querySelector('[data-testid="palette-recent"] [data-op-id=${lit(added ?? '')}]');`,
    ),
  );

  // 从 RANSAC 平面的 inliers（Indices）拖到空白处：搜索里接得上 Indices 的排前面、行尾写接到哪个端口，接不上的置灰
  // 排后面；打「提取」回车 → 接到提取索引的 indices 上，加节点与接线一条撤销。以前固定接新算子的第一个端口（cloud）：
  // 类型不对、线没接上，节点光秃秃地落下，再弹一条「类型不匹配」
  const ransac = await cdp.eval(`
    const id = window.__lyflow.stores.graph.getState().addNode('segment.ransac_plane', { x: 0, y: 0 });
    window.__lyflow.stores.graph.getState().connect({ node: ${lit(ids.gen)}, port: 'cloud' }, { node: id, port: 'cloud' });
    return id;
  `);
  const ransacLabel = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.get('segment.ransac_plane').label;`,
  );
  await placeAtScreen(cdp, { [ransac]: { x: 40, y: Math.round(dropBox.h * 0.6) } });
  await settle(cdp, shown([ransac]), 'RANSAC 平面画出来了');
  await nextFrames(cdp);
  const inliers = await centerOf(cdp, `[data-testid="port-${ransac}-inliers"] .react-flow__handle`);
  mustOk(inliers != null, '找得到 RANSAC 平面的 inliers 端口', inliers);
  const pastBeforeTyped = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await dragMouse(cdp, inliers, { x: inliers.x + 260, y: inliers.y + 40 }, { steps: 14 });
  await settle(cdp, SEARCH_READY, '从 inliers 拖到空白处弹出搜索面板');
  const listed = await cdp.eval(`
    const rows = [...document.querySelectorAll('.lyflow-search-popup__row')];
    const extract = rows.find((r) => r.dataset.opId === 'segment.extract_indices');
    return { firstPort: rows[0]?.dataset.port ?? null,
             extract: extract ? (extract.dataset.port ?? null) : 'missing',
             greyedAfter: rows.findIndex((r) => r.dataset.incompatible === '1') > rows.findIndex((r) => r.dataset.port),
             sep: document.querySelector('[data-testid="search-incompatible-sep"]')?.textContent ?? null,
             placeholder: document.querySelector('.lyflow-search-popup__input')?.placeholder ?? null };
  `);
  await typeQuery(cdp, '提取');
  await edited(cdp, () => pressKey(cdp, 'Enter', 13), '回车接上提取');
  const typedWire = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const t = window.__lyflow.stores.ui.getState().toast;
    return { edges: g.doc.edges.filter((e) => e.from.node === ${lit(ransac)}).map((e) => e.from.port + '>' + e.to.port),
             rejected: t && /类型不匹配|没有能接/.test(t.text) ? t.text : null, past: g.past.length };
  `);
  report.ok(
    '从 inliers 拖到空白处：接得上的排前面、写着接到哪个端口，接不上的置灰在后；打「提取」回车接到提取索引的 indices，一条撤销',
    listed.firstPort !== null &&
      listed.extract === 'indices' &&
      listed.greyedAfter &&
      /接不上 Indices/.test(listed.sep ?? '') &&
      (listed.placeholder ?? '').includes(`${ransacLabel}.Inliers`) &&
      JSON.stringify(typedWire.edges) === JSON.stringify(['inliers>indices']) &&
      typedWire.rejected === null &&
      typedWire.past - pastBeforeTyped === 1,
    JSON.stringify({ listed, typedWire, pastBeforeTyped }),
  );
}

// ------------------------------------------------ 网格吸附与自动布局

async function suiteLayout(cdp, report) {
  report.section('网格吸附、对齐参考线、dagre 自动布局');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await waitForNodes(cdp, ids);
  await normalizeZoom(cdp, 0.6);
  const layoutBox = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 16, y: 40 },
    [ids.voxel]: { x: Math.round(layoutBox.w * 0.35), y: Math.round(layoutBox.h * 0.45) },
    [ids.tail]: { x: Math.round(layoutBox.w * 0.68), y: 40 },
  });

  // 拖一下：落点必须吸到 8 的倍数上
  const head = await centerOf(cdp, `[data-testid="node-${ids.voxel}"] .lyflow-node__head`);
  mustOk(Boolean(head), '拿到了要拖的节点', JSON.stringify(head));
  await edited(
    cdp,
    () => dragMouse(cdp, head, { x: head.x + 61, y: head.y + 37 }, { steps: 14 }),
    '拖动体素',
  );
  const pos = await cdp.eval(`
    return window.__lyflow.snapshot().doc.nodes.find(n => n.id === ${lit(ids.voxel)}).ui.position;
  `);
  report.ok(
    '拖动后位置吸到了 8 px 网格上',
    pos.x % 8 === 0 && pos.y % 8 === 0,
    JSON.stringify(pos),
  );

  // Ctrl+L 整理整图（Ctrl+G 是「合成子图」）
  await cdp.eval(`window.__lyflow.stores.ui.getState().clearSelection(); return true;`);
  await edited(cdp, () => pressCtrl(cdp, 'L'), 'Ctrl+L 整理整图');
  const laid = await cdp.eval(`
    const doc = window.__lyflow.snapshot().doc;
    return {
      undoLabel: window.__lyflow.snapshot().undoLabel,
      positions: doc.nodes.map(n => n.ui.position),
    };
  `);
  const xs = laid.positions.map((p) => p.x).sort((a, b) => a - b);
  report.ok('dagre 把三个节点排成了从左到右', xs[0] < xs[1] && xs[1] < xs[2], JSON.stringify(xs));
  report.ok('整理布局进了撤销栈', String(laid.undoLabel).includes('整理'), String(laid.undoLabel));
  // 文档缺 ui.position 时打开即布局：needsInitialLayout / layoutGraph 是纯逻辑，
  // 在 packages/editor/test/layout.test.ts 里验
}

// ------------------------------------------ 编辑与输入

async function suiteEditing(cdp, report) {
  report.section('折叠重命名、参数右键、拖动改值、快捷键面板；空画布的提示');

  await newDoc(cdp);
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.7 });
  // 空画布的提示：第一次打开就是一片空白时告诉人从哪开始；有了节点就消失
  const hint = () =>
    cdp.eval(
      `return document.querySelector('[data-testid="canvas-empty-hint"]')?.textContent ?? null;`,
    );
  const empty = await hint();
  report.ok(
    '空画布给出添加算子、搜索键和打开快捷键',
    typeof empty === 'string' &&
      empty.includes('添加算子') &&
      empty.includes('Tab') &&
      empty.includes('Ctrl+O'),
    String(empty),
  );
  // 视口刚定死、面板还在重排：按钮位置连续两次读数不变了再点，否则落点会错开按钮
  let addAt = null;
  for (let i = 0; i < 30; i += 1) {
    const now = await centerOf(cdp, '[data-testid="canvas-add-operator"]');
    if (now && addAt && now.x === addAt.x && now.y === addAt.y) break;
    addAt = now;
    await nextFrames(cdp);
  }
  await clickAt(cdp, addAt);
  await settle(
    cdp,
    `!!document.querySelector('.lyflow-search-popup__input')`,
    '空画布的添加按钮打开算子搜索',
  );
  report.ok(
    '真点空画布的添加按钮打开算子搜索',
    await cdp.eval(`return !!document.querySelector('.lyflow-search-popup__input');`),
  );
  await pressEscape(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await settle(
    cdp,
    `!document.querySelector('[data-testid="canvas-empty-hint"]')`,
    '有了节点空画布提示消失',
  );
  report.eq('有了节点提示就消失', await hint(), null);
  await select(cdp, ids.voxel);
  await nextFrames(cdp);

  // 折叠
  await pressCtrl(cdp, 'E');
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="node-collapsed-${ids.voxel}"]')`,
    'Ctrl+E 折叠节点',
  );
  report.ok(
    'Ctrl+E 折叠了节点',
    await cdp.eval(
      `return !!document.querySelector('[data-testid="node-collapsed-${ids.voxel}"]');`,
    ),
  );
  await pressCtrl(cdp, 'E');
  await settle(
    cdp,
    `!document.querySelector('[data-testid="node-collapsed-${ids.voxel}"]')`,
    '再按 Ctrl+E 展开节点',
  );
  report.ok(
    '再按一次展开',
    !(await cdp.eval(
      `return !!document.querySelector('[data-testid="node-collapsed-${ids.voxel}"]');`,
    )),
  );

  // 双击标题重命名
  const head = await steadyCenter(
    cdp,
    `[data-testid="node-${ids.voxel}"] .lyflow-node__head`,
    '展开后的体素标题停稳、点得着',
  );
  if (head) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', {
        type,
        x: head.x,
        y: head.y,
        button: 'left',
        clickCount: 2,
        buttons: 1,
      });
    }
    await settle(
      cdp,
      `!!document.querySelector('[data-testid="node-rename-${ids.voxel}"]')`,
      '双击标题打开改名框',
    );
    const renamed = await cdp.eval(`
      const input = document.querySelector('[data-testid="node-rename-${ids.voxel}"]');
      if (!input) return null;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '粗降采样');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      return window.__lyflow.snapshot().doc.nodes.find(n => n.id === ${lit(ids.voxel)}).ui.title;
    `);
    report.eq('双击标题改名写进了 ui.title', renamed, '粗降采样');
  }

  // F2 也能改名（选中一个节点时，与双击标题同一个改名框）。改名框里什么都不改就回车：不记撤销、标题不变 ——
  // 以前双击标题再点走，节点就被写上一个等于算子名的自定义标题，图标成改过、多一条「重命名节点」
  await select(cdp, ids.gen);
  await nextFrames(cdp);
  const pastBeforeF2 = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await pressKey(cdp, 'F2', 113);
  await settle(
    cdp,
    `document.activeElement?.getAttribute('data-testid') === 'node-rename-${ids.gen}'`,
    'F2 打开改名框并拿到焦点',
  );
  const renameFocus = await cdp.eval(
    `return document.activeElement?.getAttribute('data-testid') ?? null;`,
  );
  await pressKey(cdp, 'Enter', 13);
  await settle(
    cdp,
    `!document.querySelector('[data-testid="node-rename-${ids.gen}"]')`,
    '回车收起改名框',
  );
  const afterF2 = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { past: g.past.length, title: g.doc.nodes.find((n) => n.id === ${lit(ids.gen)}).ui?.title ?? null,
             open: !!document.querySelector('[data-testid="node-rename-${ids.gen}"]') };
  `);
  report.eq(
    '选中节点按 F2：改名框打开并拿到焦点；什么都不改就回车：收起、不记撤销、标题还是跟着算子名',
    {
      focus: renameFocus,
      past: afterF2.past - pastBeforeF2,
      title: afterF2.title,
      open: afterF2.open,
    },
    { focus: `node-rename-${ids.gen}`, past: 0, title: null, open: false },
  );

  // 参数右键菜单
  await select(cdp, ids.voxel);
  await settle(
    cdp,
    `${inspectorShows(ids.voxel)} && !!document.querySelector('[data-testid="param-leafSize"]')`,
    '检查器换成体素',
  );
  const menu = await cdp.eval(`
    const row = document.querySelector('[data-testid="param-leafSize"]');
    if (!row) return 'no-row';
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: r.left + 20, clientY: r.top + 8,
    }));
    await new Promise(r2 => setTimeout(r2, 200));
    return document.querySelector('[data-testid="param-menu"]') ? 'ok' : 'no-menu';
  `);
  report.eq('参数行右键弹出菜单', menu, 'ok');
  // 点「重置」菜单就收起了，所以四项要在点之前数
  report.ok(
    '菜单里四项齐全',
    await cdp.eval(`
      return ['reset','copy','paste','path']
        .every(k => document.querySelector('[data-testid="param-menu-' + k + '"]') !== null);
    `),
  );
  const reset = await cdp.eval(`
    const before = JSON.stringify(window.__lyflow.snapshot().doc.nodes
      .find(n => n.id === ${lit(ids.voxel)}).params.leafSize ?? null);
    document.querySelector('[data-testid="param-menu-reset"]').click();
    await new Promise(r => setTimeout(r, 200));
    const after = window.__lyflow.snapshot().doc.nodes
      .find(n => n.id === ${lit(ids.voxel)}).params.leafSize;
    return { before, after: after ?? null };
  `);
  report.ok('重置为默认把稀疏键删掉了', reset.after === null, JSON.stringify(reset));

  // 数字框拖动改值，整段一条撤销
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'pointCount', 30000);
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []);
    return true;
  `);
  await settle(
    cdp,
    `${inspectorShows(ids.gen)} && document.querySelector('[data-testid="param-drag-pointCount"]')?.value === '30000'`,
    '检查器换成 gen、点数是 30000',
  );
  const dragTarget = await centerOf(cdp, '[data-testid="param-drag-pointCount"]');
  if (dragTarget) {
    const undoBefore = await cdp.eval(
      `return window.__lyflow.stores.graph.getState().past.length;`,
    );
    await edited(
      cdp,
      () => dragMouse(cdp, dragTarget, { x: dragTarget.x + 80, y: dragTarget.y }, { steps: 16 }),
      '拖动数字框改值',
    );
    const after = await cdp.eval(`
      const g = window.__lyflow.stores.graph.getState();
      return {
        value: g.doc.nodes.find(n => n.id === ${lit(ids.gen)}).params.pointCount,
        past: g.past.length,
      };
    `);
    report.ok('水平拖动改了数值', after.value !== 30000, `pointCount=${after.value}`);
    report.eq('整段拖动只记一条撤销', after.past - undoBefore, 1);
    // 拖完紧接着按 Ctrl+Z：撤得掉，框里也回到原值。以前拖完焦点留在框里，Ctrl+Z 落进输入框、什么也没撤
    await edited(cdp, () => pressCtrl(cdp, 'z'), '拖完按 Ctrl+Z');
    const undoneDrag = await cdp.eval(`
      const g = window.__lyflow.stores.graph.getState();
      const el = document.querySelector('[data-testid="param-drag-pointCount"]');
      return { value: g.doc.nodes.find(n => n.id === ${lit(ids.gen)}).params.pointCount, past: g.past.length,
               shown: el?.value ?? null, focused: document.activeElement === el };
    `);
    report.eq('拖完紧接着按 Ctrl+Z：撤掉这一下，框里也回到 30000，焦点不在框里', undoneDrag, {
      value: 30000,
      past: undoBefore,
      shown: '30000',
      focused: false,
    });

    // 数字框里打了字、没失焦就按 F5：先提交再跑（以前跑的是打字之前的值 —— 数字框失焦才提交）
    await cdp.eval(
      `document.querySelector('[data-testid="param-drag-pointCount"]').focus(); return true;`,
    );
    await pressKey(cdp, 'a', 65, ['ctrl']);
    await cdp.send('Input.insertText', { text: '4321' });
    const ranTyped = await runAndWait(cdp, () => pressF5(cdp));
    report.eq(
      '数字框里打了字没失焦就按 F5：跑的是新值，焦点还在框里',
      {
        count: ranTyped.nodes[ids.gen]?.elementCount ?? null,
        focused: await cdp.eval(`return document.activeElement?.dataset?.testid ?? null;`),
      },
      { count: 4321, focused: 'param-drag-pointCount' },
    );
    await cdp.eval(`document.activeElement?.blur(); return true;`);
  } else {
    report.fail('找不到可拖动的数字框', '[data-testid=param-drag-pointCount]');
  }

  // 多选同一种算子：检查器里一起改。值不一样的行标「不同」，拖一下两个节点都变成同一个值，一条撤销
  const twin = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const id = g.addNode('gen.synthetic', { x: 40, y: 400 });
    window.__lyflow.stores.graph.getState().setParam(id, 'pointCount', 12000);
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}, id], []);
    return id;
  `);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="inspector-multi"] [data-testid="multi-param-pointCount"]')`,
    '检查器换成多选表单',
  );
  report.ok(
    '选中两个同算子节点：检查器换成一起改的表单，点数那一行标着「不同」',
    await cdp.eval(
      `return !!document.querySelector('[data-testid="inspector-multi"] [data-testid="multi-param-pointCount"][data-mixed="1"]');`,
    ),
  );

  // 数字框能打算式与相对改法：多选里用输入法打全角的「＊２０００」回车 —— 各乘各的，超上限的夹住并说一声，一条撤销
  const counts = () =>
    cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const of = (id) => g.doc.nodes.find((n) => n.id === id).params.pointCount ?? 30000;
    return { a: of(${lit(ids.gen)}), b: of(${lit(twin)}), past: g.past.length };
  `);
  const n0 = await counts();
  await clickAt(
    cdp,
    await centerOf(
      cdp,
      '[data-testid="multi-param-pointCount"] [data-testid="param-drag-pointCount"]',
    ),
  );
  await settle(
    cdp,
    `document.activeElement?.matches('[data-testid="multi-param-pointCount"] [data-testid="param-drag-pointCount"]') === true`,
    '多选表单的点数框拿到焦点',
  );
  await pressCtrl(cdp, 'a');
  await cdp.send('Input.insertText', { text: '＊２０００' });
  await edited(cdp, () => pressKey(cdp, 'Enter', 13), '回车提交「＊２０００」');
  const n1 = await counts();
  const toastText = await cdp.eval(
    `return window.__lyflow.stores.ui.getState().toast?.text ?? null;`,
  );
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回乘法');
  const n2 = await counts();
  const capped = (n) => Math.min(n * 2000, 20000000);
  report.ok(
    '多选里打全角「＊２０００」回车：各乘各的、超上限的夹住并提示，一条撤销；Ctrl+Z 两个都回去',
    n1.a === capped(n0.a) &&
      n1.b === capped(n0.b) &&
      n1.past - n0.past === 1 &&
      /上限/.test(toastText ?? '') &&
      n2.a === n0.a &&
      n2.b === n0.b,
    JSON.stringify({ n0, n1, toastText, n2 }),
  );
  const multiDrag = await centerOf(
    cdp,
    '[data-testid="multi-param-pointCount"] [data-testid="param-drag-pointCount"]',
  );
  if (multiDrag) {
    const undoBefore = await cdp.eval(
      `return window.__lyflow.stores.graph.getState().past.length;`,
    );
    await edited(
      cdp,
      () => dragMouse(cdp, multiDrag, { x: multiDrag.x + 60, y: multiDrag.y }, { steps: 12 }),
      '多选里拖动数字框',
    );
    const both = await cdp.eval(`
      const g = window.__lyflow.stores.graph.getState();
      const of = (id) => g.doc.nodes.find((n) => n.id === id).params.pointCount;
      return { a: of(${lit(ids.gen)}), b: of(${lit(twin)}), past: g.past.length };
    `);
    report.ok(
      '拖一下两个节点都变成同一个值',
      both.a === both.b && both.a !== 12000,
      JSON.stringify(both),
    );
    report.eq('两个节点一起改只记一条撤销', both.past - undoBefore, 1);
  } else {
    report.fail('多选表单里找不到可拖动的数字框', '[data-testid="multi-param-pointCount"]');
  }

  // F：把视图对准选中的节点 —— 选中的那个落到画布中间附近
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection([${lit(twin)}], []); return true;`,
  );
  await nextFrames(cdp);
  await pressKey(cdp, 'f', 70);
  // 视口动画：F 隔一拍才开始取景动画，没有可等的「播完」信号
  await sleep(600);
  const framed = await cdp.eval(`
    const pane = document.querySelector('.react-flow__pane').getBoundingClientRect();
    const node = document.querySelector('[data-testid="node-${twin}"]')?.getBoundingClientRect();
    if (!node) return null;
    return { dx: Math.round(node.left + node.width / 2 - (pane.left + pane.width / 2)),
             dy: Math.round(node.top + node.height / 2 - (pane.top + pane.height / 2)) };
  `);
  report.ok(
    '按 F：选中的节点落到画布中间',
    framed != null && Math.abs(framed.dx) < 40 && Math.abs(framed.dy) < 40,
    JSON.stringify(framed),
  );

  // 挪节点都进撤销栈：选中节点按方向键（React Flow 的键盘挪动）每按一下一条；拖框选出来的那个选区整段一条。
  // 以前这两种挪动都直接写进 doc、撤销栈里没有 —— Ctrl+Z 撤掉的是上一步
  await pressCtrl(cdp, 'f', ['shift']); // 先看全图：gen 与 voxel 都在屏幕上
  // 视口动画：看全图的取景动画，没有可等的「播完」信号
  await sleep(500);
  const posOf = (id) =>
    cdp.eval(
      `return window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(id)}).ui.position;`,
    );
  const pastLen = () => cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`);
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`));
  const k0 = { pos: await posOf(ids.gen), past: await pastLen() };
  for (let i = 0; i < 2; i += 1) {
    await edited(cdp, () => pressKey(cdp, 'ArrowRight', 39), `第 ${i + 1} 下 →`);
  }
  const k1 = { pos: await posOf(ids.gen), past: await pastLen() };
  report.ok(
    '选中节点按两下 →：挪了，撤销栈多两条',
    k1.pos.x > k0.pos.x && k1.past - k0.past === 2,
    JSON.stringify({ k0, k1 }),
  );
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉最后那一下');
  const k2 = await posOf(ids.gen);
  report.ok(
    'Ctrl+Z 只撤掉最后那一下',
    k2.x < k1.pos.x && k2.x > k0.pos.x,
    JSON.stringify({ k0: k0.pos, k1: k1.pos, k2 }),
  );

  // 撤销历史：撤销 / 重做旁边的 ▾ 列出每一步（写着节点名字，新的在上，还能重做的那一步也在），点一行一次走好几步，Esc 收起
  const histState = () =>
    cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const rows = [...document.querySelectorAll('[data-testid="history-row"]')].map((r) => ({
      kind: r.dataset.kind, steps: Number(r.dataset.steps), text: r.textContent }));
    return { open: !!document.querySelector('[data-testid="history-menu"]'), rows, past: g.past.length, future: g.future.length,
             doc: JSON.stringify(g.doc), toast: window.__lyflow.stores.ui.getState().toast?.text ?? null,
             focused: document.activeElement?.getAttribute('data-testid') ?? null };
  `);
  const genName = await cdp.eval(`
    const n = window.__lyflow.stores.graph.getState().doc.nodes.find((x) => x.id === ${lit(ids.gen)});
    return n.ui?.title ?? window.__lyflow.stores.manifest.getState().operatorsById.get(n.op).label;
  `);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="history-toggle"]'));
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="history-menu"] [data-testid="history-row"]')`,
    '撤销历史菜单展开',
  );
  const h0 = await histState();
  const current = h0.rows.find((r) => r.kind === 'current');
  const redoRow = h0.rows.find((r) => r.kind === 'future');
  await edited(
    cdp,
    async () => clickAt(cdp, await centerOf(cdp, '[data-testid="history-row"][data-steps="-2"]')),
    '点历史一行撤 2 步',
  );
  const h1 = await histState();
  await edited(
    cdp,
    async () => clickAt(cdp, await centerOf(cdp, '[data-testid="history-row"][data-steps="2"]')),
    '点历史一行重做 2 步',
  );
  const h2 = await histState();
  await pressEscape(cdp);
  await settle(
    cdp,
    `!document.querySelector('[data-testid="history-menu"]') && document.activeElement?.getAttribute('data-testid') === 'history-toggle'`,
    'Esc 收起撤销历史、焦点回到 ▾',
  );
  const h3 = await histState();
  report.ok(
    '撤销历史：▾ 列出每一步（现在这步写着「移动 gen」、能重做的那步也在），点一行一次撤 2 步、再点回来一次重做 2 步，Esc 收起回到 ▾',
    h0.open &&
      current?.text === `移动 ${genName}` &&
      redoRow?.text === `移动 ${genName}` &&
      h1.past === h0.past - 2 &&
      h1.future === h0.future + 2 &&
      /^已撤销 2 步/.test(h1.toast ?? '') &&
      h1.open &&
      h2.doc === h0.doc &&
      h2.past === h0.past &&
      !h3.open &&
      h3.focused === 'history-toggle',
    JSON.stringify({
      genName,
      h0: { ...h0, doc: undefined },
      h1: { ...h1, doc: undefined },
      same: h2.doc === h0.doc,
      h3: { open: h3.open, focused: h3.focused },
    }),
  );

  // 框选 gen 与 voxel（从左上角外面的空白处拖到右下角外面），再拖那个选区。
  // 框的两个角都要离画布边 48 px 以上：框选时指针进了离边 40 px 那一圈，React Flow 会自动平移画布
  // （autoPanOnSelection），算好的框就套不住节点了。先缩小一点给四周留出地方
  await normalizeZoom(cdp, 0.7);
  const boxAround = (nodeIds) =>
    cdp.eval(`
    const flow = document.querySelector('.react-flow').getBoundingClientRect();
    const clear = (x, y) => x - flow.left >= 48 && flow.right - x >= 48 && y - flow.top >= 48 && flow.bottom - y >= 48;
    const rects = ${JSON.stringify(nodeIds)}.map((id) => document.querySelector('[data-testid="node-' + id + '"]').getBoundingClientRect());
    const left = Math.min(...rects.map((r) => r.left)), top = Math.min(...rects.map((r) => r.top));
    const right = Math.max(...rects.map((r) => r.right)), bottom = Math.max(...rects.map((r) => r.bottom));
    for (let d = 14; d < 120; d += 6) {
      const x = Math.round(left - d), y = Math.round(top - d), x2 = Math.round(right + d), y2 = Math.round(bottom + d);
      if (clear(x, y) && clear(x2, y2) && document.elementFromPoint(x, y)?.classList.contains('react-flow__pane')) {
        return { from: { x, y }, to: { x: x2, y: y2 } };
      }
    }
    return null;
  `);
  const box = await boxAround([ids.gen, ids.voxel]);
  mustOk(box != null, 'gen 与 voxel 左上角外面有离画布边够远的空白可以开始框选', box);
  // 以前框选只选上先碰到的那一个、选区也不出来：onSelectionChange 与 onNodesChange/onEdgesChange
  // 来回改连线的选中，控制台报 Maximum update depth exceeded（那条红字由 run.mjs 收尾的「控制台无报错」兜住）
  await dragSelection(cdp, box.from, box.to);
  await settle(
    cdp,
    `${SELECTED}.has(${lit(ids.gen)}) && ${SELECTED}.has(${lit(ids.voxel)})`,
    '框选选上 gen 与 voxel',
  );
  const boxed = await cdp.eval(`return [...window.__lyflow.stores.ui.getState().selectedNodes];`);
  report.ok(
    '框选：gen 与 voxel 都选上了',
    boxed.includes(ids.gen) && boxed.includes(ids.voxel),
    JSON.stringify(boxed),
  );
  // 框选之后选中的节点照样点得着：以前 React Flow 的选区框盖在它们上面，端口拖不出线、运行按钮点不着、右键双击都没反应
  const reach = await cdp.eval(`
    const g = '[data-testid="node-${ids.gen}"]';
    const hit = (sel) => { const e = document.querySelector(sel); if (!e) return 'missing'; const b = e.getBoundingClientRect();
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return top?.closest('.react-flow__nodesselection-rect') ? 'selection-rect' : (top?.closest(g) ? 'node' : String(top?.className ?? null)); };
    return { head: hit(g + ' .lyflow-node__head'), port: hit(g + ' .react-flow__handle.source') };
  `);
  report.eq('框选之后选中节点的标题、输出端口照样点得着（不被选区框盖住）', reach, {
    head: 'node',
    port: 'node',
  });
  const genHeadSel = await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`);
  const b0 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel), past: await pastLen() };
  await edited(
    cdp,
    () => dragMouse(cdp, genHeadSel, { x: genHeadSel.x + 48, y: genHeadSel.y + 32 }, { steps: 12 }),
    '拖选中的节点',
  );
  const b1 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel), past: await pastLen() };
  report.ok(
    '拖其中一个选中的节点：两个一起挪了，整段只记一条撤销',
    b1.gen.x !== b0.gen.x && b1.voxel.x !== b0.voxel.x && b1.past - b0.past === 1,
    JSON.stringify({ b0, b1 }),
  );
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回拖动');
  report.eq(
    'Ctrl+Z 一次两个都回去',
    { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) },
    { gen: b0.gen, voxel: b0.voxel },
  );

  // 多选批量删除，真按 Delete（删除只走键表；框选把相连的边也选上了，以前断边、删节点记成两条）
  const docCount = () =>
    cdp.eval(
      `const d = window.__lyflow.stores.graph.getState().doc; return { nodes: d.nodes.length, edges: d.edges.length };`,
    );
  const beforeDel = { ...(await docCount()), past: await pastLen() };
  await edited(cdp, () => pressKey(cdp, 'Delete', 46), 'Delete 删掉框选的节点');
  const del = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { gone: [${lit(ids.gen)}, ${lit(ids.voxel)}].every((id) => !g.doc.nodes.some((n) => n.id === id)),
             edges: g.doc.edges.length, past: g.past.length, selected: window.__lyflow.stores.ui.getState().selectedNodes.size };
  `);
  report.ok(
    'Delete：框选的节点连同相连的边一起删掉，只记一条撤销，选中清空',
    del.gone &&
      del.edges < beforeDel.edges &&
      del.past - beforeDel.past === 1 &&
      del.selected === 0,
    JSON.stringify({ beforeDel, del }),
  );
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回删除');
  report.eq('Ctrl+Z 一次都回来', await docCount(), {
    nodes: beforeDel.nodes,
    edges: beforeDel.edges,
  });

  // Ctrl 框选替换选中，Ctrl+Shift 框选追加；追加后拖节点，原来的选中也一起移动。
  const selectedNow = () =>
    cdp.eval(`return [...window.__lyflow.stores.ui.getState().selectedNodes];`);
  const voxelBox = await boxAround([ids.voxel]);
  mustOk(voxelBox != null, 'voxel 四周有离画布边够远的空白可以开始框选', voxelBox);
  const genHead0 = await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`);
  await clickAt(cdp, genHead0);
  await dragSelection(cdp, voxelBox.from, voxelBox.to);
  await settle(
    cdp,
    `${SELECTED}.has(${lit(ids.voxel)}) && !${SELECTED}.has(${lit(ids.gen)})`,
    'Ctrl 框选换成只选 voxel',
  );
  const replaced = await selectedNow();
  await clickAt(cdp, genHead0);
  await dragSelection(cdp, voxelBox.from, voxelBox.to, { append: true });
  await settle(
    cdp,
    `${SELECTED}.has(${lit(ids.voxel)}) && ${SELECTED}.has(${lit(ids.gen)})`,
    'Ctrl+Shift 框选追加上 voxel',
  );
  const added = await selectedNow();
  const voxelHead = await centerOf(cdp, `[data-testid="node-${ids.voxel}"] .lyflow-node__head`);
  const m0 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) };
  await edited(
    cdp,
    () => dragMouse(cdp, voxelHead, { x: voxelHead.x + 40, y: voxelHead.y + 24 }, { steps: 12 }),
    '拖追加选中的 voxel',
  );
  const m1 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) };
  report.ok(
    'Ctrl+左键框选替换选中；Ctrl+Shift+左键框选追加，拖新框的那个、原来选的跟着走',
    !replaced.includes(ids.gen) &&
      replaced.includes(ids.voxel) &&
      added.includes(ids.gen) &&
      added.includes(ids.voxel) &&
      m1.gen.x !== m0.gen.x &&
      m1.voxel.x !== m0.voxel.x,
    JSON.stringify({ replaced, added, m0, m1 }),
  );
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回拖动');

  // 左键从空白处平移；右键只打开菜单，不移动画布或节点。
  const vpAt = () =>
    cdp.eval(`
    const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.react-flow__viewport')).transform);
    return { x: Math.round(m.e), y: Math.round(m.f) };
  `);
  const anyMenu = () =>
    cdp.eval(
      `return !!document.querySelector('[data-testid="node-context-menu"], [data-testid="edge-context-menu"]');`,
    );
  const blankPan = await cdp.eval(`
    const r = document.querySelector('.react-flow__pane').getBoundingClientRect();
    for (let y = r.top + 64; y < r.bottom - 100; y += 24) {
      for (let x = r.left + 64; x < r.right - 140; x += 24) {
        if (document.elementFromPoint(x, y)?.classList.contains('react-flow__pane')) return { x: Math.round(x), y: Math.round(y) };
      }
    }
    return null;
  `);
  mustOk(blankPan != null, '画布里有空白可以左键平移');
  const v0 = await vpAt();
  const panPositions = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) };
  await dragMouse(cdp, blankPan, { x: blankPan.x + 60, y: blankPan.y + 40 }, { steps: 8 });
  const v1 = await vpAt();
  report.ok(
    '左键从空白处拖：画布平移，不框选或移动节点',
    Math.abs(v1.x - v0.x - 60) <= 2 &&
      Math.abs(v1.y - v0.y - 40) <= 2 &&
      JSON.stringify({ gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) }) ===
        JSON.stringify(panPositions),
    JSON.stringify({ v0, v1 }),
  );
  const genHead = await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`);
  const beforeRight = { viewport: await vpAt(), node: await posOf(ids.gen) };
  await dragMouse(
    cdp,
    genHead,
    { x: genHead.x + 60, y: genHead.y + 40 },
    { steps: 8, button: 'right' },
  );
  // 反向断言：等一会儿确认画布与节点都没动
  await sleep(200);
  report.eq(
    '右键在节点上拖：画布与节点位置都不变',
    { viewport: await vpAt(), node: await posOf(ids.gen) },
    beforeRight,
  );
  await pressEscape(cdp);
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`), {
    button: 'right',
  });
  await settle(cdp, `!!${NODE_MENU}`, '右键单击节点弹出节点菜单');
  report.ok(
    '右键单击节点照样弹节点菜单',
    await cdp.eval(`return !!document.querySelector('[data-testid="node-context-menu"]');`),
  );
  // 右键菜单：Esc 收起；在菜单外面（检查器上）按下鼠标也收起。以前 Esc 不管它，只有点画布才收
  await pressEscape(cdp);
  await settle(cdp, `!${NODE_MENU}`, 'Esc 收起节点菜单');
  const menuAfterEsc = await anyMenu();
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`), {
    button: 'right',
  });
  await settle(cdp, `!!${NODE_MENU}`, '右键单击节点弹出节点菜单');
  const inspCorner = await cdp.eval(
    `const r = document.querySelector('.lyflow-insp').getBoundingClientRect(); return { x: Math.round(r.left + 6), y: Math.round(r.top + 6) };`,
  );
  await clickAt(cdp, inspCorner);
  await settle(cdp, `!${NODE_MENU}`, '在检查器上点一下收起节点菜单');
  report.eq(
    '右键菜单：Esc 收起，在菜单外面（检查器上）点一下也收起',
    { esc: menuAfterEsc, outside: await anyMenu() },
    { esc: false, outside: false },
  );
  // 右键菜单摆进窗口：画布下沿的节点上右键，菜单翻到鼠标上面、整个在窗口里。以前照鼠标位置往下摆，
  // 二十来项的菜单大半截跑到窗口外面点不着。节点放在左下（右下角是小地图，窗口正中下方是提示）
  const flowBox = await cdp.eval(
    `const r = document.querySelector('.react-flow').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) };`,
  );
  await placeAtScreen(cdp, { [ids.gen]: { x: 80, y: flowBox.h - 70 } });
  await nextFrames(cdp);
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`), {
    button: 'right',
  });
  await settle(cdp, `!!${NODE_MENU}`, '画布下沿的节点上右键弹出菜单');
  await nextFrames(cdp);
  const menuBox = await cdp.eval(`
    const m = document.querySelector('[data-testid="node-context-menu"]');
    if (!m) return null;
    const r = m.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw: innerWidth, vh: innerHeight };
  `);
  report.ok(
    '画布下沿的节点上右键：菜单整个在窗口里',
    menuBox != null &&
      menuBox.left >= 0 &&
      menuBox.top >= 0 &&
      menuBox.right <= menuBox.vw &&
      menuBox.bottom <= menuBox.vh,
    JSON.stringify(menuBox),
  );
  await pressEscape(cdp);
  await settle(cdp, `!${NODE_MENU}`, 'Esc 收起节点菜单');

  // 右键菜单的基本编辑（以前二十来项里偏偏没有删除、复制、改名）；混选时检查器里点一种算子收窄选区；空白处右键也有
  // 菜单（以前毫无反应）
  {
    const head = (id) => centerOf(cdp, `[data-testid="node-${id}"] .lyflow-node__head`);
    const rightClickOn = async (id) => {
      await clickAt(cdp, await head(id), { button: 'right' });
      await settle(cdp, `!!${NODE_MENU}`, '节点右键菜单弹出来');
    };
    // until 缺省：点过的那一项（连同菜单）收起来了
    const pick = async (testId, until = `!document.querySelector('[data-testid="${testId}"]')`) => {
      const p = await centerOf(cdp, `[data-testid="${testId}"]`);
      mustOk(p != null, `菜单里有 ${testId}`, p);
      await clickAt(cdp, p);
      await settle(cdp, until, `点了 ${testId} 之后`);
    };
    const graphState = () =>
      cdp.eval(`
      const g = window.__lyflow.stores.graph.getState();
      return { nodes: g.doc.nodes.length, edges: g.doc.edges.length, past: g.past.length,
               selected: [...window.__lyflow.stores.ui.getState().selectedNodes].sort() };
    `);
    const s0 = await graphState();
    await rightClickOn(ids.voxel);
    await edited(cdp, () => pick('ctx-disconnect'), '右键断开全部连线');
    const disc = await graphState();
    await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回断开');
    await rightClickOn(ids.gen);
    await pick('ctx-select-same', `!${NODE_MENU} && ${SELECTED}.has(${lit(twin)})`);
    const same = (await graphState()).selected;
    await rightClickOn(ids.gen);
    await pick(
      'ctx-rename',
      `document.activeElement?.getAttribute('data-testid') === 'node-rename-${ids.gen}'`,
    );
    const renaming = await cdp.eval(
      `return document.activeElement?.getAttribute('data-testid') ?? null;`,
    );
    await pressEscape(cdp);
    await settle(
      cdp,
      `!document.querySelector('[data-testid="node-rename-${ids.gen}"]')`,
      'Esc 收起改名框',
    );
    await rightClickOn(ids.voxel);
    await edited(cdp, () => pick('ctx-delete'), '右键删除');
    const del = await graphState();
    await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回删除');
    // Shift+D / 右键「复制并保留输入」：副本接着 gen 的输出、自己的输出空着（并排调两组参数）
    const wired = () =>
      cdp.eval(`
      const g = window.__lyflow.stores.graph.getState();
      const sel = [...window.__lyflow.stores.ui.getState().selectedNodes];
      const copy = sel.length === 1 && sel[0] !== ${lit(ids.voxel)} ? sel[0] : null;
      const into = g.doc.edges.filter((e) => e.to.node === copy);
      return { copy: copy !== null, into: into.map((e) => e.from.node + '.' + e.from.port + '>' + e.to.port),
               out: g.doc.edges.filter((e) => e.from.node === copy).length,
               drawn: into.length > 0 && into.every((e) => !!document.querySelector('.react-flow__edge[data-id="' + e.id + '"]')),
               steps: g.past.length - ${s0.past} };
    `);
    // 副本选中了、进它的线画出来了
    const copyDrawn = `(() => { const g = window.__lyflow.stores.graph.getState(); const sel = [...${SELECTED}];
      const into = sel.length === 1 && sel[0] !== ${lit(ids.voxel)} ? g.doc.edges.filter((e) => e.to.node === sel[0]) : [];
      return into.length > 0 && into.every((e) => !!document.querySelector('.react-flow__edge[data-id="' + e.id + '"]')); })()`;
    await clickAt(cdp, await head(ids.voxel));
    await settle(
      cdp,
      `${SELECTED}.size === 1 && ${SELECTED}.has(${lit(ids.voxel)})`,
      '真点选中体素',
    );
    await pressKey(cdp, 'D', 68, ['shift']);
    await settle(cdp, copyDrawn, 'Shift+D 的副本画出来了');
    const byKey = await wired();
    await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉副本');
    const undone = (await graphState()).nodes === s0.nodes;
    await rightClickOn(ids.voxel);
    await pick('ctx-duplicate-wired', copyDrawn);
    const byMenu = await wired();
    await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉副本');
    const wiredWant = {
      copy: true,
      into: [`${ids.gen}.cloud>cloud`],
      out: 0,
      drawn: true,
      steps: 1,
    };
    report.eq(
      'Shift+D 与右键「复制并保留输入」：副本接着 gen 的输出、自己的输出空着、画出了那条线、各一条撤销',
      { byKey, undone, byMenu },
      { byKey: wiredWant, undone: true, byMenu: wiredWant },
    );
    // 混选（两个合成点云 + 体素）：检查器里点「2 × 合成点云」→ 只留它们，一起改参数的表单出来
    await cdp.eval(
      `window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}, ${lit(twin)}, ${lit(ids.voxel)}], []); return true;`,
    );
    await settle(
      cdp,
      `!!document.querySelector('[data-testid="multi-pick-gen.synthetic"]')`,
      '混选时检查器列出各种算子',
    );
    await pick(
      'multi-pick-gen.synthetic',
      `${SELECTED}.size === 2 && !${SELECTED}.has(${lit(ids.voxel)}) &&
      !!document.querySelector('[data-testid="inspector-multi"] [data-testid="multi-param-pointCount"]')`,
    );
    const narrowed = {
      selected: (await graphState()).selected,
      form: await cdp.eval(
        `return !!document.querySelector('[data-testid="inspector-multi"] [data-testid="multi-param-pointCount"]');`,
      ),
    };
    // 空白处：在画布上找一块空的（不在节点、连线、按钮、小地图上）
    const blank = await cdp.eval(`
      const r = document.querySelector('.react-flow__pane').getBoundingClientRect();
      for (let y = r.top + 40; y < r.bottom - 160; y += 24) {
        for (let x = r.left + 80; x < r.right - 220; x += 24) {
          if (document.elementFromPoint(x, y)?.classList.contains('react-flow__pane')) return { x: Math.round(x), y: Math.round(y) };
        }
      }
      return null;
    `);
    mustOk(blank != null, '画布上找得到一块空白', blank);
    await clickAt(cdp, blank, { button: 'right' });
    await settle(
      cdp,
      `!!document.querySelector('[data-testid="pane-context-menu"]')`,
      '空白处右键弹出菜单',
    );
    const paneMenu = await cdp.eval(
      `return !!document.querySelector('[data-testid="pane-context-menu"]');`,
    );
    await pick('pane-ctx-add', `!!document.querySelector('.lyflow-search-popup')`);
    const popupAt = await cdp.eval(
      `const b = document.querySelector('.lyflow-search-popup')?.getBoundingClientRect(); return b ? { x: Math.round(b.left), y: Math.round(b.top) } : null;`,
    );
    await pressEscape(cdp);
    await settle(cdp, `!document.querySelector('.lyflow-search-popup')`, 'Esc 收起搜索面板');
    report.eq(
      '右键菜单：断开全部连线、选中同一种算子、改名、删除（各一条撤销）；混选时点检查器里的一种收窄；空白处右键 → 添加算子在右键处开搜索',
      {
        disc: {
          edges: disc.edges < s0.edges,
          nodes: disc.nodes === s0.nodes,
          steps: disc.past - s0.past,
        },
        same,
        renaming,
        del: { nodes: s0.nodes - del.nodes, steps: del.past - s0.past },
        narrowed,
        paneMenu,
        near:
          popupAt != null &&
          Math.abs(popupAt.x - blank.x) <= 30 &&
          Math.abs(popupAt.y - blank.y) <= 30,
      },
      {
        disc: { edges: true, nodes: true, steps: 1 },
        same: [ids.gen, twin].sort(),
        renaming: `node-rename-${ids.gen}`,
        del: { nodes: 1, steps: 1 },
        narrowed: { selected: [ids.gen, twin].sort(), form: true },
        paneMenu: true,
        near: true,
      },
    );

    // 右键「复制参数 / 粘贴参数 / 全部恢复默认」：调好一个，让同类的照着来；粘贴只写同一种算子，各一条撤销
    const paramsOf = (id) =>
      cdp.eval(`
      const p = window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(id)}).params ?? {};
      return Object.fromEntries(Object.entries(p).sort(([a], [b]) => a.localeCompare(b)));
    `);
    await cdp.eval(`
      const g = window.__lyflow.stores.graph.getState();
      g.setParam(${lit(twin)}, 'pointCount', 7777);
      g.setParam(${lit(twin)}, 'seed', 99);
      window.__lyflow.stores.ui.getState().setSelection([${lit(twin)}, ${lit(ids.voxel)}], []);
      return true;
    `);
    await nextFrames(cdp);
    const genParams = await paramsOf(ids.gen);
    const twinBefore = await paramsOf(twin);
    const voxelBefore = await paramsOf(ids.voxel);
    mustOk(
      JSON.stringify(genParams) !== JSON.stringify(twinBefore),
      '两个合成点云的参数本来不一样',
      { genParams, twinBefore },
    );
    await rightClickOn(ids.gen);
    await pick('ctx-copy-params');
    const keptSel = (await graphState()).selected;
    const p0 = (await graphState()).past;
    await rightClickOn(twin);
    await edited(cdp, () => pick('ctx-paste-params'), '右键粘贴参数');
    const pasted = {
      twin: await paramsOf(twin),
      voxel: await paramsOf(ids.voxel),
      steps: (await graphState()).past - p0,
    };
    await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回粘贴参数');
    const pasteUndone = await paramsOf(twin);
    await cdp.eval(`window.__lyflow.stores.ui.getState().clearSelection(); return true;`);
    await nextFrames(cdp);
    const p1 = (await graphState()).past;
    await rightClickOn(twin);
    await edited(cdp, () => pick('ctx-reset-params'), '右键全部恢复默认');
    const reset = { twin: await paramsOf(twin), steps: (await graphState()).past - p1 };
    await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回恢复默认');
    report.eq(
      '右键复制参数（选区不变）→ 在选中的两个上粘贴：同一种算子照着改、体素不动、一条撤销；全部恢复默认：一条撤销',
      { keptSel, pasted, undone: pasteUndone, reset },
      {
        keptSel: [twin, ids.voxel].sort(),
        pasted: { twin: genParams, voxel: voxelBefore, steps: 1 },
        undone: twinBefore,
        reset: { twin: {}, steps: 1 },
      },
    );
  }

  // 复制粘贴走系统剪贴板（另一个窗口、重开之后也粘得进来）。系统剪贴板换成页面里的桩（stubClipboard）：
  // 这里要验的是「写的是什么、粘的是哪一份」，不该动用户真的剪贴板
  await stubClipboard(cdp);
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}, ${lit(twin)}], []);
    return true;
  `);
  await nextFrames(cdp);
  const clipHasNodes = `(() => { try { return JSON.parse(window.__lyClip).kind === 'lyflow.nodes'; } catch { return false; } })()`;
  await pressCtrl(cdp, 'c');
  await settle(cdp, clipHasNodes, 'Ctrl+C 写进剪贴板');
  const copied = await cdp.eval(`
    try { const v = JSON.parse(window.__lyClip); return { kind: v.kind, nodes: v.nodes.length }; } catch { return null; }
  `);
  report.eq('Ctrl+C 往系统剪贴板写了一段带标记的 JSON（两个节点）', copied, {
    kind: 'lyflow.nodes',
    nodes: 2,
  });
  const countNodes = () =>
    cdp.eval(`return window.__lyflow.stores.graph.getState().doc.nodes.length;`);
  const before = await countNodes();
  // 清掉应用内的那一份：粘进来的只能是系统剪贴板里的
  await cdp.eval(`window.__lyflow.stores.ui.setState({ clipboard: null }); return true;`);
  await edited(cdp, () => pressCtrl(cdp, 'v'), 'Ctrl+V 粘回两个节点');
  report.eq(
    'Ctrl+V 从系统剪贴板粘回两个节点（应用内的那份已经清掉）',
    (await countNodes()) - before,
    2,
  );
  // 文本编辑器里复制来的整张图也认
  await cdp.eval(`
    window.__lyClip = JSON.stringify({ schemaVersion: 1, id: 'clip', nodes: [{ id: 'p', op: 'gen.synthetic', ui: { position: { x: 0, y: 0 } } }], edges: [] });
    return true;
  `);
  await edited(cdp, () => pressCtrl(cdp, 'v'), 'Ctrl+V 粘进整张图的 JSON');
  report.eq('整张图的 JSON 也粘得进来', (await countNodes()) - before, 3);
  // 粘进来的那个是选中的；撤销掉这次粘贴，它没了，选中里也不该还挂着它的 id
  const pastedSel = await cdp.eval(
    `return [...window.__lyflow.stores.ui.getState().selectedNodes];`,
  );
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉粘贴');
  const afterUndo = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const stale = [...window.__lyflow.stores.ui.getState().selectedNodes].filter((id) => !g.doc.nodes.some((n) => n.id === id));
    return { added: g.doc.nodes.length - ${before}, stale };
  `);
  report.ok(
    'Ctrl+Z 撤掉粘贴：节点没了，选中里也没留下它的 id',
    pastedSel.length === 1 && afterUndo.added === 2 && afterUndo.stale.length === 0,
    JSON.stringify({ pastedSel, afterUndo }),
  );
  // 内容是从 paste 事件里拿的：readText 在 WebView2 里会弹权限框，没人点就一直挂着，Ctrl+V 什么也粘不上
  report.eq(
    'Ctrl+V 没去调 navigator.clipboard.readText',
    await cdp.eval(`return window.__lyClipReads;`),
    0,
  );
  // 复制了节点之后又去别处复制了一段字（系统剪贴板里是那段字）：Ctrl+V 不再粘出应用内那几个旧节点，提示一句
  await cdp.eval(`
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return true;
  `);
  await pressCtrl(cdp, 'c');
  await settle(cdp, clipHasNodes, 'Ctrl+C 写进剪贴板');
  await cdp.eval(`window.__lyClip = 'D:/scans/frame_0001.pcd'; return true;`);
  const beforeText = await countNodes();
  await pressCtrl(cdp, 'v');
  await settle(
    cdp,
    `window.__lyflow.stores.ui.getState().toast?.text === '剪贴板里不是节点'`,
    'Ctrl+V 提示剪贴板里不是节点',
  );
  report.eq(
    '复制节点之后又复制了一段字：Ctrl+V 不粘旧节点，提示剪贴板里不是节点',
    {
      added: (await countNodes()) - beforeText,
      toast: await cdp.eval(`return window.__lyflow.stores.ui.getState().toast?.text ?? null;`),
    },
    { added: 0, toast: '剪贴板里不是节点' },
  );
  // 鼠标停在检查器上按 Ctrl+V：节点落在画布里（画布中间），不落到检查器底下。以前照鼠标的位置算，粘出来看不见
  await pressCtrl(cdp, 'c');
  await settle(cdp, clipHasNodes, 'Ctrl+C 写进剪贴板');
  const inspAt = await cdp.eval(`
    const r = document.querySelector('.lyflow-insp')?.getBoundingClientRect();
    return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 40) } : null;
  `);
  mustOk(inspAt != null, '检查器在屏幕上', inspAt);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: inspAt.x,
    y: inspAt.y,
    buttons: 0,
  });
  await edited(cdp, () => pressCtrl(cdp, 'v'), '鼠标在检查器上按 Ctrl+V');
  await settle(
    cdp,
    `(() => { const el = document.querySelector('[data-testid="node-' + [...${SELECTED}][0] + '"]');
    return !!el && getComputedStyle(el).visibility === 'visible'; })()`,
    '粘出来的节点画出来了',
  );
  const landed = await cdp.eval(`
    const pane = document.querySelector('.react-flow').getBoundingClientRect();
    const id = [...window.__lyflow.stores.ui.getState().selectedNodes][0];
    const r = document.querySelector('[data-testid="node-' + id + '"]')?.getBoundingClientRect();
    return r ? { insideX: r.left >= pane.left && r.left < pane.right, insideY: r.top >= pane.top && r.top < pane.bottom } : null;
  `);
  report.eq('鼠标停在检查器上按 Ctrl+V：粘出来的节点落在画布里', landed, {
    insideX: true,
    insideY: true,
  });
  await restoreClipboard(cdp);

  // 键盘焦点在控件上：Tab / Space 归控件（挪焦点、按下去），不开算子搜索；空白处 Tab 照样开搜索。焦点在勾选框上
  // Ctrl+Z 照样撤销。以前 Tab / Space 一律开搜索（键盘按不了工具栏的按钮），勾选框、滑块又当成输入框，快捷键全被拦
  await cdp.eval(
    `if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true;`,
  );
  await pressKey(cdp, 'Tab', 9);
  await settle(cdp, `!!document.querySelector('.lyflow-search-popup')`, '空白处 Tab 打开搜索');
  report.ok(
    '空白处按 Tab：开算子搜索',
    await cdp.eval(`return !!document.querySelector('.lyflow-search-popup');`),
  );
  await pressEscape(cdp);
  await settle(cdp, `!document.querySelector('.lyflow-search-popup')`, 'Esc 收起搜索');
  await cdp.eval(`document.querySelector('[data-testid="library-toggle"]').focus(); return true;`);
  await pressKey(cdp, ' ', 32);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="library-menu"]')`,
    'Space 按下工具栏按钮',
  );
  report.eq(
    '焦点在工具栏按钮上按 Space：按下它，不开算子搜索',
    await cdp.eval(
      `return { menu: !!document.querySelector('[data-testid="library-menu"]'), search: !!document.querySelector('.lyflow-search-popup') };`,
    ),
    { menu: true, search: false },
  );
  await cdp.eval(`document.querySelector('[data-testid="library-toggle"]').click(); return true;`);
  await cdp.eval(`
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []);
    return true;
  `);
  await settle(
    cdp,
    `${inspectorShows(ids.gen)} && !document.querySelector('[data-testid="library-menu"]')`,
    '检查器换成 gen、库菜单收起',
  );
  await cdp.eval(`
    for (const el of document.querySelectorAll('[data-testid^="inspector-advanced-"]')) {
      const s = el.matches('summary, button') ? el : el.querySelector('summary, button');
      (s ?? el).click();
    }
    return true;
  `);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="param-withIntensity"] input[type="checkbox"]')`,
    '高级组展开、勾选框出来',
  );
  const checkOf = () =>
    cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { value: g.doc.nodes.find((n) => n.id === ${lit(ids.gen)}).params.withIntensity ?? null, past: g.past.length };
  `);
  const c0 = await checkOf();
  await cdp.eval(
    `document.querySelector('[data-testid="param-withIntensity"] input[type="checkbox"]').focus(); return true;`,
  );
  await edited(cdp, () => pressKey(cdp, ' ', 32), 'Space 勾掉勾选框');
  const c1 = await checkOf();
  await edited(cdp, () => pressKey(cdp, 'z', 90, ['ctrl']), '焦点在勾选框上按 Ctrl+Z');
  const c2 = await checkOf();
  report.ok(
    '焦点在勾选框上：Space 勾掉它，Ctrl+Z 撤回来',
    c1.value === false && c1.past === c0.past + 1 && c2.value === c0.value && c2.past === c0.past,
    JSON.stringify({ c0, c1, c2 }),
  );
  await cdp.eval(
    `if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true;`,
  );

  // 快捷键面板。先移开焦点：上一组把焦点留在了参数输入框里，
  // 而键表里 help 没标 inTextField，会被「打字时不拦键」的铁律挡掉。
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return true;
  `);
  await pressQuestion(cdp);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="shortcut-panel"]')`,
    '? 打开快捷键面板',
  );
  const sheet = await cdp.eval(`
    const el = document.querySelector('[data-testid="shortcut-panel"]');
    if (!el) return null;
    return {
      rows: el.querySelectorAll('[data-testid^="shortcut-"]').length,
      hasRun: !!el.querySelector('[data-testid="shortcut-run"]'),
      hasMute: !!el.querySelector('[data-testid="shortcut-mute"]'),
      hasLayout: !!el.querySelector('[data-testid="shortcut-layout"]'),
      mouse: [...el.querySelectorAll('[data-testid^="mouse-gestures-"]')].map((g) => g.querySelectorAll('li').length),
    };
  `);
  report.ok('? 打开了快捷键面板', Boolean(sheet), JSON.stringify(sheet));
  if (sheet) {
    report.ok('面板从键表生成，条目数与表一致', sheet.rows >= 20, `${sheet.rows} 条`);
    report.ok('表里有 F5 / Ctrl+M / Ctrl+G', sheet.hasRun && sheet.hasMute && sheet.hasLayout);
    // 鼠标用法覆盖画布与预览两组。
    report.ok(
      '面板里还有鼠标的用法：画布、预览两组',
      sheet.mouse.length === 2 && sheet.mouse.every((n) => n >= 4),
      JSON.stringify(sheet.mouse),
    );
  }
  await cdp.eval(`window.__lyflow.stores.ui.getState().setHelpOpen(false); return true;`);
}

// ------------------------------------------------- 面板、最近文件、备份

export async function checkWindowChrome(cdp, report) {
  report.eq(
    '自定义标题栏去掉系统装饰，并提供三个窗口按钮',
    await cdp.eval(`
    return {
      decorated: await window.__TAURI_INTERNALS__.invoke('plugin:window|is_decorated', { label: 'main' }),
      buttons: document.querySelectorAll('.lyflow-flow-tabs--titlebar .window-controls button').length,
      height: document.querySelector('.lyflow-flow-tabs--titlebar')?.getBoundingClientRect().height,
    };
  `),
    { decorated: false, buttons: 3, height: 44 },
  );
  const maximized = () =>
    cdp.eval(
      `return window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized', { label: 'main' });`,
    );
  if (await maximized()) {
    await clickAt(cdp, await centerOf(cdp, '[data-testid="window-maximize"]'));
    await cdp.waitFor(
      `!(await window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized', { label: 'main' }))`,
      { what: '窗口还原' },
    );
  }
  await clickAt(cdp, await centerOf(cdp, '[data-testid="window-maximize"]'));
  await cdp.waitFor(
    `document.querySelector('[data-testid="window-maximize"]').getAttribute('aria-pressed') === 'true'`,
    { what: '标题栏最大化图标同步' },
  );
  report.ok('标题栏按钮最大化原生窗口', await maximized());
  const dragRegion = await centerOf(cdp, '[data-testid="titlebar-drag-region"]');
  for (const clickCount of [1, 2]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: dragRegion.x,
      y: dragRegion.y,
      button: 'left',
      clickCount,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: dragRegion.x,
      y: dragRegion.y,
      button: 'left',
      clickCount,
    });
  }
  await cdp.waitFor(
    `document.querySelector('[data-testid="window-maximize"]').getAttribute('aria-pressed') === 'false'`,
    { what: '双击标题栏还原窗口' },
  );
  report.ok('双击标题栏空白区域还原原生窗口', !(await maximized()));
  await clickAt(cdp, await centerOf(cdp, '[data-testid="window-minimize"]'));
  await cdp.waitFor(
    `await window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized', { label: 'main' })`,
    { what: '最小化原生窗口' },
  );
  report.ok('标题栏按钮最小化原生窗口', true);
  await cdp.eval(`
    await window.__TAURI_INTERNALS__.invoke('plugin:window|unminimize', { label: 'main' });
    await window.__TAURI_INTERNALS__.invoke('plugin:window|set_focus', { label: 'main' });
  `);
  await cdp.waitFor(
    `document.querySelector('.lyflow-flow-tabs').dataset.windowFocused === 'true'`,
    {
      what: '恢复窗口后焦点状态同步',
    },
  );
}

async function suitePanels(cdp, report, ws) {
  report.section('日志/诊断抽屉、最近文件、备份恢复、窗口标题');

  await newDoc(cdp);
  await checkWindowChrome(cdp, report);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 2000 } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0, 0.01, 0.01] } },
    ],
    [{ from: ['gen', 'cloud'], to: ['voxel', 'cloud'] }],
  );
  await cdp.eval(`
    const b=window.__lyflow, g=b.stores.graph.getState(), ui=b.stores.ui.getState();
    window.__navigationLockBefore={doc:g.doc,past:g.past,future:g.future,locked:g.topologyLocked,ui:{paramPanel:ui.paramPanel,drawer:ui.drawer,helpOpen:ui.helpOpen,viewerMaximized:ui.viewerMaximized}};
    b.stores.ui.setState({paramPanel:{...ui.paramPanel,open:false,maximized:false},drawer:null,helpOpen:false,viewerMaximized:false});
    g.setTopologyLocked(true);
    return true;
  `);
  try {
    await cdp.waitFor(
      `!document.querySelector('[data-testid="nav-nodes"], [data-testid="nav-flows"]')`,
      { what: '拓扑锁隐藏结构入口' },
    );
    report.ok(
      '拓扑锁宿主隐藏节点/工作流入口，参数、日志、帮助导航仍可见',
      await cdp.eval(
        `return ['nav-parameters','nav-logs','nav-help'].every(id=>{const b=document.querySelector('[data-testid="'+id+'"]');return b && b.getBoundingClientRect().width>0;});`,
      ),
    );
    await clickAt(cdp, await centerOf(cdp, '[data-testid="nav-parameters"]'));
    await cdp.waitFor(
      `window.__lyflow.stores.ui.getState().paramPanel.open && document.querySelector('[data-testid="nav-parameters"]')?.getAttribute('aria-pressed') === 'true'`,
      { what: '拓扑锁下展开参数面板' },
    );
    await clickAt(cdp, await centerOf(cdp, '[data-testid="nav-parameters"]'));
    await cdp.waitFor(`!window.__lyflow.stores.ui.getState().paramPanel.open`, {
      what: '拓扑锁下收起参数面板',
    });
    await clickAt(cdp, await centerOf(cdp, '[data-testid="nav-logs"]'));
    await cdp.waitFor(
      `window.__lyflow.stores.ui.getState().drawer === 'log' && document.querySelector('[data-testid="nav-logs"]')?.getAttribute('aria-pressed') === 'true'`,
      { what: '拓扑锁下展开日志' },
    );
    await clickAt(cdp, await centerOf(cdp, '[data-testid="nav-logs"]'));
    await cdp.waitFor(`window.__lyflow.stores.ui.getState().drawer === null`, {
      what: '拓扑锁下收起日志',
    });
    report.ok(
      '拓扑锁下参数与日志可正常切换，锁状态和文档保持不变',
      await cdp.eval(
        `const g=window.__lyflow.stores.graph.getState();return g.topologyLocked && g.doc === window.__navigationLockBefore.doc;`,
      ),
    );
  } finally {
    await cdp.eval(
      `const b=window.__lyflow,s=window.__navigationLockBefore;b.stores.graph.getState().setTopologyLocked(s.locked);b.stores.graph.setState({past:s.past,future:s.future});b.stores.ui.setState(s.ui);delete window.__navigationLockBefore;return true;`,
    );
  }
  // 坏参数让这次运行失败；失败本身不单独断言，下面诊断抽屉列出那条错误就是证据
  await runAndWait(cdp, () => pressF5(cdp));

  await cdp.eval(`window.__lyflow.stores.ui.getState().toggleDrawer('diagnostics'); return true;`);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="diag-${ids.voxel}"]')`,
    '诊断抽屉列出那条错误',
  );
  report.ok(
    '诊断抽屉列出了那条错误',
    await cdp.eval(`return !!document.querySelector('[data-testid="diag-${ids.voxel}"]');`),
  );
  await cdp.eval(
    `document.querySelector('[data-testid="diag-${ids.voxel}"]').click(); return true;`,
  );
  await settle(
    cdp,
    `JSON.stringify(window.__lyflow.snapshot().selected) === ${lit(JSON.stringify([ids.voxel]))}`,
    '点诊断选中那个节点',
  );
  report.eq(
    '点诊断定位到了那个节点',
    await cdp.eval(`return window.__lyflow.snapshot().selected;`),
    [ids.voxel],
  );

  // 收起抽屉，后面的最近文件、备份不受它遮挡
  await cdp.eval(`window.__lyflow.stores.ui.setState({ drawer: null }); return true;`);

  // 最近文件
  const graphPath = path.join(ws.dir, '最近 文件.lyflow.json');
  await saveGraphTo(cdp, graphPath);
  await cdp.eval(`await window.__lyflow.transport.pushRecentFile(${lit(graphPath)}); return true;`);
  const showWorkflows = async () => {
    await cdp.eval(
      `const nav = document.querySelector('[data-testid="nav-flows"]'); if (nav.getAttribute('aria-expanded') !== 'true') nav.click(); return true;`,
    );
    await cdp.waitFor(`!!document.querySelector('[data-testid="workspace-library"]')`, {
      what: '工作流库展开',
    });
  };
  await showWorkflows();
  await cdp.eval(
    `document.querySelector('[data-testid="library-refresh-recent"]').click(); return true;`,
  );
  await settle(
    cdp,
    `[...document.querySelectorAll('[data-testid="library-recent-document"]')].some((b) => b.title === ${lit(graphPath)})`,
    '最近文件刷新出刚存的那个',
    10_000,
  );
  const recent = await cdp.eval(
    `return [...document.querySelectorAll('[data-testid="library-recent-document"]')].map(b => b.title);`,
  );
  report.ok('左侧最近文件里有刚存的那个', recent.includes(graphPath), JSON.stringify(recent));
  report.ok(
    '文件入口分工：工具栏没有名称、新建、打开和最近文件重复入口，保留保存按钮',
    await cdp.eval(
      `return !document.querySelector('.lyflow-toolbar [data-testid="doc-name"], .lyflow-toolbar [data-testid="recent-toggle"], .lyflow-toolbar button[title^="新建"], .lyflow-toolbar button[title^="打开"]') && !!document.querySelector('[data-testid="save-button"]');`,
    ),
  );
  await cdp.eval(
    `document.querySelector('[data-testid="save-menu-toggle"]').click(); return true;`,
  );
  await cdp.waitFor(`!!document.querySelector('[data-testid="save-menu"]')`, {
    what: '保存菜单展开',
  });
  report.ok(
    '保存菜单包含另存为和重命名',
    await cdp.eval(
      `const menu=document.querySelector('[data-testid="save-menu"]'); return /另存为/.test(menu.textContent) && /重命名/.test(menu.textContent);`,
    ),
  );
  const saveMenuOpen = () =>
    cdp.eval(`return !!document.querySelector('[data-testid="save-menu"]');`);
  await pressEscape(cdp);
  await settle(cdp, `!document.querySelector('[data-testid="save-menu"]')`, 'Esc 收起保存菜单');
  const afterEsc = await saveMenuOpen();
  await cdp.eval(
    `document.querySelector('[data-testid="save-menu-toggle"]').click(); return true;`,
  );
  await settle(cdp, `!!document.querySelector('[data-testid="save-menu"]')`, '保存菜单再展开');
  const paneCorner = await cdp.eval(
    `const r = document.querySelector('.react-flow__pane').getBoundingClientRect(); return { x: Math.round(r.right - 30), y: Math.round(r.bottom - 30) };`,
  );
  await clickAt(cdp, paneCorner);
  await settle(cdp, `!document.querySelector('[data-testid="save-menu"]')`, '点画布收起保存菜单');
  report.eq(
    '保存菜单：Esc 收起，点它外面（画布上）也收起',
    { esc: afterEsc, outside: await saveMenuOpen() },
    { esc: false, outside: false },
  );
  await cdp.eval(`document.querySelector('[data-testid="nav-flows"]').click(); return true;`);

  // 新建之后空画布上直接列出最近打开的（以前只藏在工具栏 16 px 宽的 ▾ 里）：别处双击照样开算子搜索，点一条打开它
  await cdp.eval(`window.__lyflow.stores.graph.getState().newDoc(); return true;`);
  await settle(
    cdp,
    `[...document.querySelectorAll('[data-testid="empty-recent-item"]')].some((b) => b.title === ${lit(graphPath)})`,
    '空画布列出最近打开的',
    10_000,
  );
  const emptyRecent = await cdp.eval(
    `return [...document.querySelectorAll('[data-testid="empty-recent-item"]')].map((b) => b.title);`,
  );
  // 右上角：左下角是缩放按钮、右下角是小地图
  const corner = await cdp.eval(
    `const r = document.querySelector('.react-flow__pane').getBoundingClientRect(); return { x: Math.round(r.right - 60), y: Math.round(r.top + 60) };`,
  );
  for (const clickCount of [1, 2]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: corner.x,
      y: corner.y,
      button: 'left',
      buttons: 1,
      clickCount,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: corner.x,
      y: corner.y,
      button: 'left',
      buttons: 0,
      clickCount,
    });
  }
  await settle(cdp, `!!document.querySelector('.lyflow-search-popup')`, '空画布别处双击开搜索');
  const searchOnDbl = await cdp.eval(`return !!document.querySelector('.lyflow-search-popup');`);
  await pressEscape(cdp);
  await settle(cdp, `!document.querySelector('.lyflow-search-popup')`, 'Esc 收起搜索');
  const recentItem = await centerOf(
    cdp,
    `[data-testid="empty-recent-item"][title="${graphPath.replace(/\\/g, '\\\\')}"]`,
  );
  mustOk(recentItem != null, '空画布的最近打开里有刚存的那个', emptyRecent);
  await clickAt(cdp, recentItem);
  await cdp.waitFor(`window.__lyflow.stores.graph.getState().filePath === ${lit(graphPath)}`, {
    timeoutMs: 10_000,
    what: '从空画布打开最近的文件',
  });
  report.ok(
    '新建之后空画布列出最近打开的、别处双击照样开搜索，点一条就打开它',
    emptyRecent.includes(graphPath) &&
      searchOnDbl &&
      (await cdp.eval(`return window.__lyflow.stores.graph.getState().doc.nodes.length;`)) > 0,
    JSON.stringify({ emptyRecent, searchOnDbl }),
  );

  // 备份：写一份比正文新的 `<file>~`，backup_status 要认出来
  await cdp.eval(`
    const b = window.__lyflow;
    await b.transport.writeBackup(${lit(graphPath)}, b.stores.graph.getState().doc);
    return true;
  `);
  report.ok('备份文件写出来了', fs.existsSync(`${graphPath}~`), `${graphPath}~`);
  fs.utimesSync(`${graphPath}~`, new Date(), new Date(Date.now() + 60_000));
  const status = await cdp.eval(`
    return await window.__lyflow.transport.backupStatus(${lit(graphPath)});
  `);
  report.ok('备份比正文新时被认出来', status.exists && status.newer, JSON.stringify(status));
  // 从空画布的最近打开里点它：编辑器里问恢复 / 丢弃 / 取消。真按 Esc = 取消：不打开、备份留着（以前原生的「否」直接删了）；
  // 再点一次选「丢弃备份，打开上次保存的」才删、打开正文
  const recentSel = `[data-testid="empty-recent-item"][title="${graphPath.replace(/\\/g, '\\\\')}"]`;
  const openRecentAndAsk = async () => {
    await newDoc(cdp);
    await settle(
      cdp,
      `!!document.querySelector(${lit(recentSel)})`,
      '空画布列出最近打开的',
      10_000,
    );
    await clickAt(cdp, await centerOf(cdp, recentSel));
    return cdp.waitFor(
      `document.querySelector('[data-testid="modal"][data-kind="choice"]')?.textContent ?? null`,
      { timeoutMs: 10_000, what: '恢复备份那一问' },
    );
  };
  const asked = await openRecentAndAsk();
  await pressEscape(cdp);
  // 反向断言：Esc 之后等一会儿，确认没有打开图、也没删备份
  await sleep(300);
  const backupEsc = await cdp.eval(`return { path: window.__lyflow.stores.graph.getState().filePath,
    modal: !!document.querySelector('[data-testid="modal"]') };`);
  report.ok(
    '打开有新备份的图：编辑器里问「恢复 / 丢弃 / 取消」，写着备份与上次保存的时间；按 Esc 不打开、备份留着',
    /恢复备份.*丢弃备份，打开上次保存的.*取消（备份留着）/.test(asked) &&
      /备份于 .+文件上次保存于 /.test(asked) &&
      backupEsc.path === null &&
      !backupEsc.modal &&
      fs.existsSync(`${graphPath}~`),
    JSON.stringify({ asked, backupEsc }),
  );
  await openRecentAndAsk();
  await clickAt(cdp, await centerOf(cdp, '[data-testid="modal-choice-discard"]'));
  await cdp.waitFor(`window.__lyflow.stores.graph.getState().filePath === ${lit(graphPath)}`, {
    timeoutMs: 10_000,
    what: '丢弃备份后打开正文',
  });
  report.ok(
    '选「丢弃备份，打开上次保存的」：备份删了，打开的是正文（没标改动）',
    !fs.existsSync(`${graphPath}~`) &&
      (await cdp.eval(`return window.__lyflow.stores.graph.getState().dirty;`)) === false,
  );

  // 打开一张缺坐标的图（脚本生成的那种）：打开就排好；这一下不算一步撤销、不算改动（2026-10-04 拍板）
  const openFromEmpty = async (file) => {
    const item = `[data-testid="empty-recent-item"][title="${file.replace(/\\/g, '\\\\')}"]`;
    await newDoc(cdp);
    await settle(cdp, `!!document.querySelector(${lit(item)})`, `空画布列出 ${file}`, 10_000);
    await clickAt(cdp, await centerOf(cdp, item));
    await cdp.waitFor(`window.__lyflow.stores.graph.getState().filePath === ${lit(file)}`, {
      timeoutMs: 10_000,
      what: `打开 ${file}`,
    });
    await settle(
      cdp,
      `(() => { const d = window.__lyflow.stores.graph.getState().doc;
      return d.nodes.length > 0 && d.nodes.every((n) => Number.isFinite(n.ui?.position?.x)); })()`,
      `${file} 的节点都有了坐标`,
    );
    await nextFrames(cdp);
  };
  const bare = path.join(path.dirname(graphPath), '无坐标.lyflow.json');
  const bareDoc = await cdp.eval(
    `const d = structuredClone(window.__lyflow.stores.graph.getState().doc); for (const n of d.nodes) delete n.ui; return d;`,
  );
  fs.writeFileSync(bare, JSON.stringify(bareDoc, null, 2), 'utf8');
  await cdp.eval(`await window.__lyflow.transport.pushRecentFile(${lit(bare)}); return true;`);
  await openFromEmpty(bare);
  const laidOut = await cdp.eval(`const g = window.__lyflow.stores.graph.getState();
    return { placed: g.doc.nodes.length > 0 && g.doc.nodes.every((n) => Number.isFinite(n.ui?.position?.x)), past: g.past.length, dirty: g.dirty };`);
  report.eq('打开缺坐标的图：打开就排好，撤销栈是空的（不算一步撤销）、不算改动', laidOut, {
    placed: true,
    past: 0,
    dirty: false,
  });
  await openFromEmpty(graphPath);

  // 参数框里打了字、没失焦就按 Ctrl+S：先提交再存（以前 Ctrl+S 在输入框里不响应，打的字也没进文件）
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []); return true;`,
  );
  await settle(
    cdp,
    `${inspectorShows(ids.gen)} && !!document.querySelector('[data-testid="param-drag-pointCount"]')`,
    '检查器换成 gen',
  );
  await cdp.eval(
    `document.querySelector('[data-testid="param-drag-pointCount"]').focus(); return true;`,
  );
  await pressKey(cdp, 'a', 65, ['ctrl']);
  await cdp.send('Input.insertText', { text: '2468' });
  await pressCtrl(cdp, 's');
  const savedCount = () =>
    JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes.find((n) => n.id === ids.gen)?.params
      ?.pointCount ?? null;
  for (let i = 0; i < 25 && savedCount() !== 2468; i += 1) await sleep(200);
  report.eq(
    '参数框里打了字没失焦就按 Ctrl+S：文件里是新值，图不算没存',
    {
      file: savedCount(),
      dirty: await cdp.eval(`return window.__lyflow.stores.graph.getState().dirty;`),
    },
    { file: 2468, dirty: false },
  );
  await cdp.eval(`document.activeElement?.blur(); return true;`);

  const nameState = () =>
    cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { name: g.doc.name ?? null, past: g.past.length, shown: document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"] .lyflow-flow-tab__title').textContent };
  `);
  const renameActive = async (keyboard = false) => {
    const selector = '[data-testid="flow-tab-select"][aria-selected="true"]';
    await cdp.eval(
      `document.querySelector(${lit(selector)}).scrollIntoView({ block: 'nearest', inline: 'center' }); document.querySelector(${lit(selector)}).focus(); return true;`,
    );
    if (keyboard) await pressKey(cdp, 'F2', 113);
    else {
      const point = await centerOf(cdp, selector);
      for (const clickCount of [1, 2]) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          ...point,
          button: 'left',
          buttons: 1,
          clickCount,
        });
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          ...point,
          button: 'left',
          buttons: 0,
          clickCount,
        });
      }
    }
    await cdp.waitFor(
      `!!document.querySelector('[data-testid="modal"][aria-label="重命名工作流"] [data-testid="modal-input"]')`,
      { what: '重命名工作流对话框' },
    );
  };
  const n0 = await nameState();
  await renameActive();
  await pressKey(cdp, 'a', 65, ['ctrl']);
  for (const ch of '门缝检测') await cdp.send('Input.insertText', { text: ch });
  await pressKey(cdp, 'Enter', 13);
  await settle(cdp, `!document.querySelector('[data-testid="modal"]')`, '回车关掉重命名对话框');
  await nextFrames(cdp);
  const n1 = await nameState();
  report.eq(
    '双击标签后逐字重命名、回车：标题同步，只记一条撤销',
    { name: n1.name, shown: n1.shown, added: n1.past - n0.past },
    { name: '门缝检测', shown: '门缝检测', added: 1 },
  );
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []); return true;`,
  );
  await renameActive(true);
  report.eq(
    '选中一个节点时标签 F2 只重命名工作流，不打开节点标题编辑器',
    await cdp.eval(`return window.__lyflow.stores.ui.getState().renamingNode;`),
    null,
  );
  await pressKey(cdp, 'a', 65, ['ctrl']);
  await cdp.send('Input.insertText', { text: '别的名字' });
  await pressKey(cdp, 'Escape', 27);
  await settle(cdp, `!document.querySelector('[data-testid="modal"]')`, 'Esc 关掉重命名对话框');
  await nextFrames(cdp);
  report.eq('标签 F2 重命名时按 Esc：名字与撤销栈都不动', await nameState(), n1);
  // 检查器里的节点标题同一个框（CommitText）：一个字一个字地敲完回车，一条撤销
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []); return true;`,
  );
  await settle(
    cdp,
    `${inspectorShows(ids.gen)} && !!document.querySelector('[data-testid="inspector-title"]')`,
    '检查器换成 gen',
  );
  const titleState = () =>
    cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { title: g.doc.nodes.find((n) => n.id === ${lit(ids.gen)}).ui?.title ?? null, past: g.past.length };
  `);
  const t0 = await titleState();
  await cdp.eval(`document.querySelector('[data-testid="inspector-title"]').focus(); return true;`);
  for (const ch of '主点云') await cdp.send('Input.insertText', { text: ch });
  await edited(cdp, () => pressKey(cdp, 'Enter', 13), '回车提交节点标题');
  const t1 = await titleState();
  report.eq(
    '检查器里一个字一个字地敲节点标题、回车：改了名，只记一条撤销',
    { title: t1.title, added: t1.past - t0.past },
    { title: '主点云', added: 1 },
  );

  // 窗口标题
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', 9);
    return true;
  `);
  await settle(cdp, `document.title.includes(' * ')`, '窗口标题标上未保存');
  const title = await cdp.eval(`return document.title;`);
  // 只有文件名（以前 Windows 的反斜杠路径没拆开，标题上是整条路径）
  report.ok(
    '窗口标题是「文件名 * — LyFlow」',
    /^最近 文件\.lyflow\.json \* — LyFlow$/.test(title),
    title,
  );

  // 关窗口前问一句（app/src/closeGuard.ts）。原生对话框脚本点不了，tauri 的 invoke 也换不掉（只读属性），
  // 所以经 devbridge 换个对话框走一遍「要不要关」；监听装没装上、destroy 有没有权限另外查
  report.ok(
    '关窗口前那一问装上了',
    await cdp.eval(`return window.__lyflow.shell.closeGuardInstalled();`),
  );
  await clickAt(cdp, await centerOf(cdp, '[data-testid="window-close"]'));
  await cdp.waitFor(`!!document.querySelector('[data-testid="modal-choice-cancel"]')`, {
    what: '标题栏关闭经过未保存确认',
  });
  await clickAt(cdp, await centerOf(cdp, '[data-testid="modal-choice-cancel"]'));
  report.ok(
    '标题栏关闭选择取消后，窗口与未保存改动保留',
    await cdp.eval(
      `return window.__lyflow.stores.graph.getState().dirty && !document.querySelector('[data-testid="modal"]');`,
    ),
  );
  // 问的是编辑器画的「保存 / 不保存 / 取消」（lib/unsaved；以前是原生的「关闭 / 取消」，想保住改动只能先取消、存盘、再点 ×）。
  // 真鼠标点对话框里的按钮
  const savedSeed = () =>
    JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes.find((n) => n.id === ids.gen)?.params
      ?.seed ?? null;
  const pickChoice = async (choice) => {
    const sel = `[data-testid="modal-choice-${choice}"]`;
    await cdp.waitFor(`!!document.querySelector(${lit(sel)})`, {
      timeoutMs: 3000,
      what: '「保存 / 不保存 / 取消」弹出来',
    });
    await clickAt(cdp, await centerOf(cdp, sel));
  };
  const shouldClose = async (choice) => {
    await cdp.eval(`window.__lyClose = window.__lyflow.shell.shouldClose(); return true;`);
    if (choice) await pickChoice(choice);
    // 不该问却弹了对话框（没人去点）时别一直等：3 秒没结果就按 Esc 收掉，报出来
    return cdp.eval(`
      const r = await Promise.race([window.__lyClose, new Promise((d) => setTimeout(() => d(null), 3000))]);
      if (r === null) {
        document.querySelector('[data-testid="modal"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { stuck: true, dirty: window.__lyflow.stores.graph.getState().dirty };
      }
      return { ...r, dirty: window.__lyflow.stores.graph.getState().dirty };
    `);
  };
  const seedOnDisk = savedSeed();
  mustOk(seedOnDisk !== 9, '文件里还是改之前的种子', seedOnDisk);
  report.eq(
    '有没存的改动时点 ×：问「保存 / 不保存 / 取消」，选「取消」窗口不关、改动还在',
    await shouldClose('cancel'),
    { asked: true, close: false, dirty: true },
  );
  report.eq(
    '选「不保存」：关，文件不动',
    { ...(await shouldClose('discard')), file: savedSeed() },
    { asked: true, close: true, dirty: true, file: seedOnDisk },
  );
  report.eq(
    '选「保存」：先存盘再关',
    { ...(await shouldClose('save')), file: savedSeed() },
    { asked: true, close: true, dirty: false, file: 9 },
  );
  report.eq('没有改动时点 × 直接关、不问', await shouldClose(null), {
    asked: false,
    close: true,
    dirty: false,
  });

  const activeTab = () =>
    cdp.eval(
      `return document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"]')?.dataset.id ?? null;`,
    );
  const tabIds = () =>
    cdp.eval(
      `return [...document.querySelectorAll('[data-testid="flow-tab"]')].map((tab) => tab.dataset.id);`,
    );
  const tabState = () =>
    cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { nodes: g.doc.nodes.length, dirty: g.dirty, path: g.filePath,
      seed: g.doc.nodes.find((n) => n.id === ${lit(ids.gen)})?.params?.seed ?? null, past: g.past.length };
  `);
  const tabButton = async (testId, id) => {
    const selector = `[data-testid="${testId}"][data-id="${id}"]`;
    await cdp.eval(
      `document.querySelector(${lit(selector)})?.scrollIntoView({ block: 'nearest', inline: 'center' }); return true;`,
    );
    await nextFrames(cdp);
    const at = await centerOf(cdp, selector);
    mustOk(at != null, `找到标签按钮 ${testId}`, id);
    await clickAt(cdp, at);
  };
  const selectTab = async (id) => {
    await tabButton('flow-tab-select', id);
    await cdp.waitFor(
      `document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"]')?.dataset.id === ${lit(id)} &&
      !document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"]')?.disabled`,
      { timeoutMs: 5000, what: `切换到工作流 ${id}` },
    );
  };
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', 11); return true;`,
  );
  const originalTab = await activeTab();
  mustOk(originalTab != null, '当前图有工作流标签');
  const beforeNew = await tabState();
  const beforeTabs = await tabIds();
  await clickAt(cdp, await centerOf(cdp, '[data-testid="flow-tab-new"]'));
  await cdp.waitFor(
    `document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"]')?.dataset.id !== ${lit(originalTab)} &&
    window.__lyflow.stores.graph.getState().doc.nodes.length === 0`,
    { timeoutMs: 5000, what: '新建空白工作流标签' },
  );
  const emptyTab = await activeTab();
  report.ok(
    '改了参数点新建：不问保存，新增空白标签，原图以未保存状态留在后台',
    (await tabIds()).length === beforeTabs.length + 1 &&
      (await tabState()).path === null &&
      (await cdp.eval(`return !document.querySelector('[data-testid="modal"]') &&
        !!document.querySelector('[data-testid="flow-tab"][data-id="${originalTab}"] [data-testid="flow-tab-dirty"]');`)),
  );
  const inactiveSelector = `[data-testid="flow-tab-select"][data-id="${originalTab}"]`;
  await cdp.eval(
    `document.querySelector(${lit(inactiveSelector)}).scrollIntoView({ block: 'nearest', inline: 'center' }); return true;`,
  );
  const inactivePoint = await centerOf(cdp, inactiveSelector);
  for (const clickCount of [1, 2]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...inactivePoint,
      button: 'left',
      buttons: 1,
      clickCount,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...inactivePoint,
      button: 'left',
      buttons: 0,
      clickCount,
    });
    // 真人双击的节奏：两次按下之间隔一小会儿
    if (clickCount === 1) await sleep(80);
  }
  await cdp.waitFor(
    `!!document.querySelector('[data-testid="modal"][aria-label="重命名工作流"]')`,
    { what: '双击后台标签先切换再重命名' },
  );
  report.ok(
    '双击后台标签：重命名属于点击的工作流，取消不修改文档',
    (await activeTab()) === originalTab &&
      (await cdp.eval(
        `return document.querySelector('[data-testid="modal-input"]').value === '门缝检测';`,
      )),
  );
  await pressEscape(cdp);
  report.eq('后台标签重命名取消后，参数与撤销记录保持', await tabState(), beforeNew);
  await selectTab(emptyTab);

  const backgroundClose = await shouldClose('cancel');
  report.ok(
    '活动标签是干净空图时，关闭窗口仍询问后台未保存工作流；取消保留全部标签并回到空图',
    backgroundClose.asked &&
      !backgroundClose.close &&
      (await activeTab()) === emptyTab &&
      JSON.stringify(await tabIds()) === JSON.stringify([...beforeTabs, emptyTab]),
    JSON.stringify(backgroundClose),
  );
  await selectTab(originalTab);
  report.eq('切回原标签：参数与撤销栈保留', await tabState(), beforeNew);
  await edited(cdp, () => pressCtrl(cdp, 'z'), '切回原标签后 Ctrl+Z');
  const tabUndo = await tabState();
  report.ok(
    '切换后撤销仍作用于原文档',
    tabUndo.seed === 9 && tabUndo.past === beforeNew.past - 1,
    JSON.stringify(tabUndo),
  );
  await edited(cdp, () => pressCtrl(cdp, 'z', ['shift']), 'Ctrl+Shift+Z 重做');
  await selectTab(emptyTab);
  await selectTab(originalTab);
  report.eq('重做后再切换回来：原参数与撤销记录仍保留', await tabState(), beforeNew);

  const beforeDuplicate = await tabIds();
  await showWorkflows();
  const libraryItem = `[data-testid="library-recent-document"][title="${graphPath.replace(/\\/g, '\\\\')}"]`;
  await settle(
    cdp,
    `!!document.querySelector(${lit(libraryItem)})`,
    '工作流库列出刚存的那个',
    10_000,
  );
  await clickAt(cdp, await centerOf(cdp, libraryItem));
  // 反向断言：等一会儿确认没有新开标签、没有重读文件
  await sleep(250);
  report.ok(
    '再次打开同一路径：只激活已有标签，不重读文件或覆盖未保存参数',
    JSON.stringify(await tabIds()) === JSON.stringify(beforeDuplicate) &&
      (await activeTab()) === originalTab &&
      (await tabState()).seed === 11 &&
      (await cdp.eval(`return !document.querySelector('[data-testid="modal"]');`)),
  );

  await tabButton('flow-tab-close', originalTab);
  await pickChoice('cancel');
  await settle(cdp, `!document.querySelector('[data-testid="modal"]')`, '选取消关掉对话框');
  await nextFrames(cdp);
  report.eq(
    '关闭未保存标签选取消：标签和改动均保留',
    { ids: await tabIds(), state: await tabState() },
    { ids: beforeDuplicate, state: beforeNew },
  );
  await tabButton('flow-tab-close', originalTab);
  await pickChoice('save');
  await cdp.waitFor(
    `!document.querySelector('[data-testid="flow-tab"][data-id="${originalTab}"]')`,
    { timeoutMs: 5000, what: '保存后关闭工作流标签' },
  );
  report.ok(
    '关闭未保存标签选保存：先写入原文件再移除标签，另一个工作流保留',
    savedSeed() === 11 && (await tabIds()).includes(emptyTab) && (await activeTab()) === emptyTab,
  );

  await openFromEmpty(graphPath);
  const discardTab = await activeTab();
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', 13); return true;`,
  );
  await tabButton('flow-tab-close', discardTab);
  await pickChoice('discard');
  await cdp.waitFor(
    `!document.querySelector('[data-testid="flow-tab"][data-id="${discardTab}"]')`,
    { timeoutMs: 5000, what: '不保存并关闭工作流标签' },
  );
  report.eq('关闭未保存标签选不保存：关闭标签，磁盘保留上次保存的参数', savedSeed(), 11);
  // 有监听时 tauri 不自己关、由 JS 来 destroy：壳得有这个权限，没有的话点 × 就再也关不掉。
  // 拿一个不存在的窗口名真调一次：权限不够是 ACL 先拒，够了才走到「找不到窗口」
  const destroyCheck = await cdp.eval(`
    try {
      await window.__TAURI_INTERNALS__.invoke('plugin:window|destroy', { label: 'lyflow-e2e-no-such-window' });
      return 'ok';
    } catch (e) { return String(e); }
  `);
  report.ok(
    '壳有 destroy 窗口的权限（core:window:allow-destroy）',
    !/not allowed|denied|permission/i.test(destroyCheck),
    destroyCheck,
  );

  // 桌面壳挡掉 WebView2 自己的刷新键（app/src/browserGuard.ts）：以前 Ctrl+R、搜索面板 / 对话框开着时的 F5 都会把
  // 整个 app 重新载入（真按键探过：页面里的标记没了），没存的图、撤销栈、运行结果全没了，关窗口前那一问也拦不住
  await cdp.eval(`window.__lyReloadMark = 7; return true;`);
  await pressKey(cdp, 'r', 82, ['ctrl']);
  // 反向断言：等过重新载入要花的时间，确认页面没换掉
  await sleep(1200);
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().openSearch({ screen: { x: 400, y: 300 }, flow: { x: 0, y: 0 } }); return true;`,
  );
  await settle(cdp, SEARCH_READY, '搜索面板打开');
  await pressF5(cdp);
  // 反向断言：等过重新载入要花的时间，确认页面没换掉
  await sleep(1200);
  report.eq(
    'Ctrl+R、搜索面板开着时的 F5：页面没有重新载入',
    await cdp.eval(`return window.__lyReloadMark ?? null;`),
    7,
  );
  await pressEscape(cdp);
  // 别的浏览器快捷键也挡（编辑器不接键的时候按下去，弹的是「网页另存为」、打印、浏览器的查找条）。合成事件发在 <html> 上：
  // 壳的挡板挂在 window 的捕获阶段收得到，编辑器的两个监听（根元素上的、body 上的）都收不到 —— 不会真去保存、开查找
  const blocked = await cdp.eval(`
    const fire = (init) => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      document.documentElement.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    return { save: fire({ key: 's', ctrlKey: true }), print: fire({ key: 'p', ctrlKey: true }), find: fire({ key: 'f', ctrlKey: true }),
             f3: fire({ key: 'F3' }), back: fire({ key: 'ArrowLeft', altKey: true }), plainS: fire({ key: 's' }), zoom: fire({ key: '=', ctrlKey: true }) };
  `);
  report.eq(
    '浏览器快捷键（Ctrl+S 网页另存为、Ctrl+P 打印、Ctrl+F / F3 查找）挡掉，普通按键与缩放不挡',
    blocked,
    { save: true, print: true, find: true, f3: true, back: true, plainS: false, zoom: false },
  );
  // 从资源管理器拖进来的文件：页面里没人接就挡掉浏览器的默认动作（导航到那个文件，整个 app 换掉）；不带文件的拖放不挡。
  // 导航本身 CDP 的模拟拖放触发不了，这里只验挡板接上了
  const dropGuard = await cdp.eval(`
    const fire = (type, withFile) => {
      const dt = new DataTransfer();
      if (withFile) dt.items.add(new File(['x'], 'scan.pcd'));
      else dt.setData('text/plain', 'x');
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      document.querySelector('.lyflow-toolbar').dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    return { fileOver: fire('dragover', true), fileDrop: fire('drop', true), textDrop: fire('drop', false) };
  `);
  report.eq('拖进来的文件松在工具栏上：挡掉浏览器的默认动作；不带文件的拖放不挡', dropGuard, {
    fileOver: true,
    fileDrop: true,
    textDrop: false,
  });
  const nativeMenu = await cdp.eval(`
    const fire = (el) => {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    return { toolbar: fire(document.querySelector('.lyflow-toolbar')), input: fire(document.querySelector('[data-testid="library-flow-search"]')) };
  `);
  report.eq(
    '右键：工具栏上不弹浏览器自己的菜单（刷新、另存为），输入框里照旧有剪切 / 复制 / 粘贴',
    nativeMenu,
    { toolbar: true, input: false },
  );

  // 没存过盘的图也定时备份（lib/autosave.ts；逻辑的单测在 packages/editor/test/autosave.test.ts）：
  // 这里验真的 app data 位置与真的写盘（app data 是 harness 给这次运行专用的目录，收尾时整个删掉）
  await newDoc(cdp);
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().addNode('gen.synthetic', { x: 0, y: 0 }); return true;`,
  );
  const untitled = await cdp.eval(`return await window.__lyflow.autosave.untitledPath();`);
  report.ok(
    '没存过盘的图的备份在 app data 里（untitled.lyflow.json 旁边的 ~）',
    typeof untitled === 'string' && path.isAbsolute(untitled) && `${untitled}~` === UNTITLED_BACKUP,
    String(untitled),
  );
  await cdp.eval(`await window.__lyflow.autosave.tick(); return true;`);
  report.ok('走一拍定时备份：真的写出了那个 ~ 文件', fs.existsSync(UNTITLED_BACKUP));
  await newDoc(cdp); // 相当于重开 app：一张空白的新图
  report.eq(
    '找得回来',
    await cdp.eval(`return (await window.__lyflow.autosave.findUntitled())?.nodes ?? null;`),
    1,
  );
  const back = await cdp.eval(`
    const ok = await window.__lyflow.autosave.restoreUntitled();
    await new Promise((d) => setTimeout(d, 100));
    const g = window.__lyflow.stores.graph.getState();
    return { ok, nodes: g.doc.nodes.length, path: g.filePath, dirty: g.dirty, title: document.title };
  `);
  report.ok(
    '换上：一个节点、没有路径、算没保存（标题带 *）',
    back.ok &&
      back.nodes === 1 &&
      back.path === null &&
      back.dirty &&
      / \* — LyFlow$/.test(back.title),
    JSON.stringify(back),
  );
  await cdp.eval(`await window.__lyflow.autosave.discardUntitled(); return true;`);
  report.ok('删掉之后文件没了', !fs.existsSync(UNTITLED_BACKUP));
}

// ------------------------------------------------------------ 3D 视图

const VIEWER_PREFS_KEY = 'lyflow.viewer.display';

async function suiteViewer(cdp, report) {
  report.section('3D 视图：着色模式、色带与范围、钉住、导出');
  // 显示设置会落 localStorage（lib/viewPrefs）：记下原样，分组结束时放回去，不影响后面的分组
  // （run.mjs 开跑时已经把你自己存的那份挪开、换成默认）
  const before = await cdp.eval(`
    return { raw: localStorage.getItem(${lit(VIEWER_PREFS_KEY)}), prefs: window.__lyflow.stores.ui.getState().viewerPrefs };
  `);
  try {
    await suiteViewerBody(cdp, report);
  } finally {
    await cdp.eval(`
      const before = ${lit(before)};
      if (before.raw === null) localStorage.removeItem(${lit(VIEWER_PREFS_KEY)});
      else localStorage.setItem(${lit(VIEWER_PREFS_KEY)}, before.raw);
      window.__lyflow.stores.ui.setState({ viewerPrefs: before.prefs });
      return true;
    `);
  }
}

async function suiteViewerBody(cdp, report) {
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 8000, seed: 2 } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.03, 0.03, 0.03] } },
      // 网格跟着云走：一片挪到 x = 1000 的云
      { key: 'make', op: 'transform.make', params: { translation: [1000, 0, 0] } },
      { key: 'far', op: 'transform.apply' },
    ],
    [
      { from: ['gen', 'cloud'], to: ['voxel', 'cloud'] },
      { from: ['gen', 'cloud'], to: ['far', 'cloud'] },
      { from: ['make', 'transform'], to: ['far', 'transform'] },
    ],
  );
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '先跑一次', run.status);

  const view = await selectAndReadViewer(cdp, ids.gen);
  report.ok('3D 视图画出了点', view.count > 0 && view.hasCanvas, JSON.stringify(view));

  const controls = await cdp.eval(`
    return {
      shading: !!document.querySelector('[data-testid="viewer-shading"]'),
      ramp: !!document.querySelector('[data-testid="viewer-ramp"]'),
      min: !!document.querySelector('[data-testid="viewer-range-min"]'),
      max: !!document.querySelector('[data-testid="viewer-range-max"]'),
      pin: !!document.querySelector('[data-testid="viewer-pin"]'),
      exportBtn: !!document.querySelector('[data-testid="viewer-export"]'),
    };
  `);
  mustOk(
    Object.values(controls).every(Boolean),
    '着色/色带/范围/钉住/导出的控件都在',
    JSON.stringify(controls),
  );

  const shaded = await cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-shading"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, 'height');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 250));
    return document.querySelector('.lyflow-viewer').getAttribute('data-shading');
  `);
  report.eq('切到高度着色', shaded, 'height');

  const ramped = await cdp.eval(`
    // 上一步切到了高度着色，色带下拉此时一定可用（只有单色时才禁用）
    const sel = document.querySelector('[data-testid="viewer-ramp"]');
    if (!sel) return 'missing';
    if (sel.disabled) return 'disabled';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, 'gray');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    return sel.value;
  `);
  report.eq('色带可切换', ramped, 'gray');

  // 手动着色范围按着色模式分开记：强度下填的上界不搬到高度上（修前只有一份，切过去整片云一种颜色）；「自动」只清当前那一种
  const setVal = (testid, v) =>
    cdp.eval(`
    const el = document.querySelector('[data-testid="${testid}"]');
    const select = el instanceof HTMLSelectElement;
    const proto = select ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${lit(String(v))});
    el.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    return true;
  `);
  const rangeNow = () =>
    cdp.eval(`
    const q = (id) => document.querySelector('[data-testid="' + id + '"]');
    return { shading: document.querySelector('.lyflow-viewer').getAttribute('data-shading'),
             min: Number(q('viewer-range-min').value), max: Number(q('viewer-range-max').value),
             auto: q('viewer-range-auto').disabled };
  `);
  await setVal('viewer-shading', 'intensity');
  const iAuto = await rangeNow();
  await setVal('viewer-range-max', 0.4321);
  const iManual = await rangeNow();
  await setVal('viewer-shading', 'height');
  const hAuto = await rangeNow();
  await setVal('viewer-shading', 'intensity');
  const iBack = await rangeNow();
  report.ok(
    '手动范围按着色分开记：强度下填的上界（下界取当时的自动值）不搬到高度上，切回强度还在',
    iAuto.shading === 'intensity' &&
      iManual.max === 0.4321 &&
      iManual.min === iAuto.min &&
      !iManual.auto &&
      hAuto.shading === 'height' &&
      hAuto.auto &&
      hAuto.max !== 0.4321 &&
      iBack.max === 0.4321 &&
      !iBack.auto,
    JSON.stringify({ iAuto, iManual, hAuto, iBack }),
  );
  await setVal('viewer-shading', 'height');
  await setVal('viewer-range-min', -5);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="viewer-range-auto"]'));
  const hCleared = await rangeNow();
  await setVal('viewer-shading', 'intensity');
  const iKept = await rangeNow();
  report.ok(
    '「自动」只清当前着色的那一份',
    hCleared.auto && hCleared.min !== -5 && iKept.max === 0.4321 && !iKept.auto,
    JSON.stringify({ hCleared, iKept }),
  );
  await clickAt(cdp, await centerOf(cdp, '[data-testid="viewer-range-auto"]'));

  // 着色、色带、点大小、显示点数落 localStorage（重启后读回在 view-rule.test.ts）
  await setVal('viewer-shading', 'height');
  await cdp.eval(`
    const el = document.querySelector('.lyflow-viewer__size');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, '3.2');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    return true;
  `);
  const saved = await cdp.eval(
    `return JSON.parse(localStorage.getItem(${lit(VIEWER_PREFS_KEY)}) ?? 'null');`,
  );
  report.eq('着色、色带、点大小记进了 localStorage', saved, {
    shading: 'height',
    ramp: 'gray',
    pointSize: 3.2,
    maxPoints: 2_000_000,
  });

  // 钉住：钉住 gen 之后选中 voxel，视图不该切过去
  await cdp.eval(`document.querySelector('[data-testid="viewer-pin"]').click(); return true;`);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-pinned') === '1'`,
    '点钉住',
  );
  report.eq(
    '钉住状态写进了 DOM',
    await domOf(cdp, '.lyflow-viewer', "el.getAttribute('data-pinned')"),
    '1',
  );
  await select(cdp, ids.voxel);
  // 反向断言：选了别的节点之后等一会儿，确认视图没切过去
  await sleep(600);
  report.eq(
    '钉住后选别的节点视图不切换',
    await domOf(cdp, '.lyflow-viewer', "el.getAttribute('data-node')"),
    ids.gen,
  );
  await cdp.eval(`document.querySelector('[data-testid="viewer-pin"]').click(); return true;`);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(ids.voxel)}`,
    '取消钉住后视图跟到 voxel',
    10_000,
  );
  report.eq(
    '取消钉住后立刻跟随选中',
    await domOf(cdp, '.lyflow-viewer', "el.getAttribute('data-node')"),
    ids.voxel,
  );

  // 网格跟着云走：x = 1000 的云，网格居中在它下面、格子按云取；回到 gen，网格回到原点附近、格子不变
  const gridOf = async (nodeId) => {
    await selectAndReadViewer(cdp, nodeId);
    await nextFrames(cdp);
    return cdp.eval(`
      const v = document.querySelector('.lyflow-viewer');
      const g = (document.querySelector('[data-testid="viewer3d-canvas"] canvas')?.dataset.grid ?? '').split(',').map(Number);
      const b = (v.getAttribute('data-cloud-bounds') ?? '').split(',').map(Number);
      return { text: document.querySelector('[data-testid="viewer-grid"]')?.textContent ?? null, cell: g[0], cx: g[1], cy: g[2], z: g[3], b };
    `);
  };
  const gFar = await gridOf(ids.far);
  const gGen = await gridOf(ids.gen);
  const gridOk = (g) => {
    if (!g.text || !/^格 [\d.]+ (mm|m)$/.test(g.text) || g.b.length !== 6) return false;
    const span = Math.max(g.b[3] - g.b[0], g.b[4] - g.b[1]);
    return (
      span / g.cell >= 10 &&
      span / g.cell < 25 &&
      Math.abs(g.cx - (g.b[0] + g.b[3]) / 2) <= g.cell / 2 + 1e-3 &&
      Math.abs(g.cy - (g.b[1] + g.b[4]) / 2) <= g.cell / 2 + 1e-3 &&
      // data-cloud-bounds 只到小数点后 3 位：高度按那个精度比
      g.z <= g.b[2] + 1e-3 &&
      g.z >= g.b[2] - g.cell / 100 - 1e-3
    );
  };
  report.ok(
    '预览网格跟着云：x=1000 的云网格居中在它下面、格子按云取；回到 gen 回到原点附近，格子不变',
    gridOk(gFar) &&
      gridOk(gGen) &&
      gFar.cx > 999 &&
      Math.abs(gGen.cx) < 1 &&
      gFar.text === gGen.text,
    JSON.stringify({ gFar, gGen }),
  );

  // 导出 PNG：弹原生的保存对话框（验收里是 run.mjs 装的桩，答一个临时文件），选了路径就写出那张图
  const pngOut = path.join(os.tmpdir(), `lyflow-e2e-export-${Date.now().toString(36)}.png`);
  const pngPicks = await answerPickPath(cdp, pngOut);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="viewer-export"]'));
  await cdp
    .waitFor(`(window.__lyflow.stores.ui.getState().toast?.text ?? '').startsWith('已导出')`, {
      what: '导出 PNG 写完',
      timeoutMs: 10_000,
    })
    .catch(() => {});
  const [pngReq] = await pickRequests(cdp, pngPicks);
  const pngSize = fs.existsSync(pngOut) ? fs.statSync(pngOut).size : -1;
  fs.rmSync(pngOut, { force: true });
  report.ok(
    '预览的「PNG」：弹保存对话框（建议的文件名是 .png、按 PNG 过滤），选了路径就写出那张图',
    pngReq?.mode === 'save' &&
      /\.png$/.test(pngReq?.defaultPath ?? '') &&
      JSON.stringify(pngReq?.filters ?? []).includes('png') &&
      pngSize > 1000,
    JSON.stringify({ pngReq, pngSize }),
  );

  // 预览选看哪个点云输出：提取下标有 selected / rest，以前固定第一个，rest 在预览里怎么都看不到
  await newDoc(cdp);
  const sp = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 6000, seed: 3 } },
      { key: 'pass', op: 'filter.passthrough', params: { min: -100, max: 0.05 } },
      { key: 'pick', op: 'segment.extract_indices' },
      { key: 'down', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
    ],
    [
      { from: ['gen', 'cloud'], to: ['pass', 'cloud'] },
      { from: ['gen', 'cloud'], to: ['pick', 'cloud'] },
      { from: ['pass', 'indices'], to: ['pick', 'indices'] },
      { from: ['pick', 'rest'], to: ['down', 'cloud'] },
    ],
  );
  const spRun = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(spRun.status === 'ok', '提取下标那张图跑通了', spRun.status);
  const [nSel, nRest] = await cdp.eval(`
    const n = window.__lyflow.stores.execution.getState().nodes.get(${lit(sp.pick)});
    return ['selected', 'rest'].map((p) => n?.stats?.outputs?.find((o) => o.port === p)?.elementCount ?? null);
  `);
  mustOk(
    nSel > 0 && nRest > 0 && nSel !== nRest,
    'selected / rest 都有点、点数不同',
    JSON.stringify({ nSel, nRest }),
  );
  const portView = async () => {
    const v = await selectAndReadViewer(cdp, sp.pick);
    return {
      port: await cdp.eval(
        `return document.querySelector('[data-testid="viewer-port"]')?.value ?? null;`,
      ),
      total: v.total,
    };
  };
  const p0 = await portView();
  report.eq('多个点云输出：预览栏给下拉框，默认第一个（selected）', p0, {
    port: 'selected',
    total: nSel,
  });
  await setVal('viewer-port', 'rest');
  await cdp
    .waitFor(
      `document.querySelector('.lyflow-viewer .lyflow-viewer__count')?.textContent.replace(/\D/g, '').endsWith(${lit(String(nRest))})`,
      { timeoutMs: 10_000, what: '预览换成 rest 的点云' },
    )
    .catch(() => {});
  report.eq('下拉框换到 rest：预览里是 rest 的点', await portView(), {
    port: 'rest',
    total: nRest,
  });
  // 栏上的包围盒尺寸跟着显示的那片云走（写法在 pick.test.ts）
  const extentNow = () =>
    cdp.eval(`
    const el = document.querySelector('[data-testid="viewer-extent"]');
    const b = (document.querySelector('.lyflow-viewer')?.getAttribute('data-cloud-bounds') ?? '').split(',').map(Number);
    return { text: el?.textContent ?? null, size: (el?.dataset.size ?? '').split(',').map(Number),
             span: b.length === 6 ? [b[3] - b[0], b[4] - b[1], b[5] - b[2]] : null };
  `);
  const extRest = await extentNow();
  // 检查器的「输出」里点云一行一个，真鼠标点 selected 那一行，预览改看它
  await cdp.eval(
    `document.querySelector('[data-testid="output-cloud-selected"]')?.scrollIntoView({ block: 'center' }); return true;`,
  );
  await clickAt(cdp, await centerOf(cdp, '[data-testid="output-cloud-selected"]'));
  await settle(
    cdp,
    `document.querySelector('[data-testid="viewer-port"]')?.value === 'selected' &&
    !!document.querySelector('.lyflow-viewer .lyflow-viewer__count')?.textContent.replace(/\\D/g, '').endsWith(${lit(String(nSel))})`,
    '预览换成 selected 的点云',
    10_000,
  );
  report.eq('检查器里点 selected 那一行：预览改看 selected', await portView(), {
    port: 'selected',
    total: nSel,
  });
  const extSel = await extentNow();
  report.ok(
    '栏上的包围盒尺寸跟着换成 selected 那片云的（与 data-cloud-bounds 的跨度一致、与 rest 时不同）',
    !!extRest.text &&
      !!extSel.text &&
      extSel.text !== extRest.text &&
      extSel.span !== null &&
      extSel.size.every((v, i) => Math.abs(v - extSel.span[i]) <= 2e-3),
    JSON.stringify({ extRest, extSel }),
  );
  // 从接在 rest 上的那条线开连线查看器，点「在主 3D 视图打开」：主视图钉住 pick、看的是 rest
  const restEdge = await cdp.eval(`
    return window.__lyflow.stores.graph.getState().doc.edges.find((e) => e.from.node === ${lit(sp.pick)} && e.from.port === 'rest')?.id ?? null;
  `);
  await cdp.eval(`
    window.__lyflow.stores.peek.getState().open({ edgeId: ${lit(restEdge)}, path: [], from: { node: ${lit(sp.pick)}, port: 'rest' },
      screen: { x: 260, y: 160 }, view: 'cloud3d' });
    return true;
  `);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="edge-peek"] [data-testid="peek-open-main"]')`,
    '连线查看器打开',
  );
  await clickAt(
    cdp,
    await centerOf(cdp, '[data-testid="edge-peek"] [data-testid="peek-open-main"]'),
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().clearSelection(); return true;`);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(sp.pick)} &&
    document.querySelector('[data-testid="viewer-port"]')?.value === 'rest'`,
    '主视图钉住 pick、看 rest',
    10_000,
  );
  const mainView = await cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    return { node: v.getAttribute('data-node'), port: document.querySelector('[data-testid="viewer-port"]')?.value ?? null };
  `);
  report.eq(
    '连线查看器（rest 那条线）点「在主 3D 视图打开」：主视图钉住 pick、看的是 rest',
    mainView,
    { node: sp.pick, port: 'rest' },
  );
  await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    ui.setPinnedNode(null);
    window.__lyflow.stores.peek.getState().closeAll();
    return true;
  `);
}

/** 预览上的测量标记，一次读全。 */
function readMeasure(cdp) {
  return cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    const rows = [...document.querySelectorAll('[data-testid="measure-readout"] .lyflow-measure-readout__row')]
      .map((r) => r.getAttribute('data-key'));
    const num3 = (s) => (s ? s.split(',').map(Number) : null);
    return {
      on: v.getAttribute('data-measuring'),
      count: Number(v.getAttribute('data-measure')),
      p1: num3(v.getAttribute('data-measure-p1')),
      p2: num3(v.getAttribute('data-measure-p2')),
      dist: v.getAttribute('data-measure-dist') === null ? null : Number(v.getAttribute('data-measure-dist')),
      stale: v.getAttribute('data-measure-stale'),
      node: v.getAttribute('data-node'),
      rows,
      readout: !!document.querySelector('[data-testid="measure-readout"]'),
    };
  `);
}

async function suiteMeasure(cdp, report) {
  report.section('测量：M 开工具、单击选点、两点测距、拖动不选点、重跑标过期、换节点清掉');
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 20000, seed: 5 } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.03, 0.03, 0.03] } },
    ],
    [{ from: ['gen', 'cloud'], to: ['voxel', 'cloud'] }],
  );
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '先跑一次', run.status);
  const view = await selectAndReadViewer(cdp, ids.gen);
  mustOk(view.count > 0, '预览画出了 gen 的点', JSON.stringify(view));

  // 测量关着时双击一个点：转心挪到它上面（相机跟着平移，之后转视角绕着它转）。在画面中心附近一圈圈试着真双击，
  // 直到落在一个点上（脚本不知道哪个像素底下有点）
  const viewCenter = await centerOf(cdp, '[data-testid="viewer3d-canvas"]');
  const focusOf = () =>
    cdp.eval(
      `return document.querySelector('[data-testid="viewer3d-canvas"] canvas')?.dataset.focus ?? null;`,
    );
  let focus = null;
  for (let k = 0; k < 24 && !focus; k += 1) {
    const r = 6 + k * 4;
    const at = {
      x: Math.round(viewCenter.x + r * Math.cos(k * 0.9)),
      y: Math.round(viewCenter.y + r * Math.sin(k * 0.9)),
    };
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: at.x,
      y: at.y,
      buttons: 0,
    });
    for (const clickCount of [1, 2]) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: at.x,
        y: at.y,
        button: 'left',
        buttons: 1,
        clickCount,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: at.x,
        y: at.y,
        button: 'left',
        buttons: 0,
        clickCount,
      });
    }
    await sleep(120);
    focus = await focusOf();
  }
  const cloudBox = (await viewerBounds(cdp)).cloud;
  const fxyz = focus ? focus.split(',').map(Number) : null;
  report.ok(
    '测量关着时在预览里双击一个点：转心挪到了它上面（那个点在云的包围盒里）',
    fxyz !== null &&
      cloudBox !== null &&
      fxyz.every((v, i) => v >= cloudBox[i] - 1e-3 && v <= cloudBox[i + 3] + 1e-3),
    JSON.stringify({ focus, cloudBox }),
  );

  await pressKey(cdp, 'm', 77);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-measuring') === '1' && !!document.querySelector('[data-testid="measure-readout"]')`,
    '按 M 开测量工具',
  );
  const on = await readMeasure(cdp);
  report.eq('按 M：测量工具开着、读数框出来', [on.on, on.readout, on.count], ['1', true, 0]);

  const center = await centerOf(cdp, '[data-testid="viewer3d-canvas"]');
  const first = await clickUntilPicked(
    cdp,
    center,
    async () => (await readMeasure(cdp)).count === 1,
  );
  mustOk(Boolean(first), '在画面中心附近点中了一个点');
  const one = await readMeasure(cdp);
  report.ok(
    '第一次单击：P1 有坐标、读数只有 P1',
    Array.isArray(one.p1) &&
      one.p1.length === 3 &&
      JSON.stringify(one.rows) === JSON.stringify(['p1']),
    JSON.stringify(one),
  );

  await dragMouse(cdp, { x: center.x + 40, y: center.y }, { x: center.x + 100, y: center.y + 30 });
  // 反向断言：拖完等一会儿，确认没有多选出一个点
  await sleep(300);
  report.eq('拖动转视角不算选点', (await readMeasure(cdp)).count, 1);

  const second = await clickUntilPicked(
    cdp,
    { x: center.x - 50, y: center.y + 20 },
    async () => (await readMeasure(cdp)).count === 2,
  );
  mustOk(Boolean(second), '又点中了第二个点');
  const two = await readMeasure(cdp);
  const expect = Math.hypot(...two.p2.map((v, i) => v - two.p1[i]));
  report.ok(
    '第二次单击：距离 = 两点坐标之差的模，读数有 |d| 与 Δ',
    two.dist > 0 &&
      Math.abs(two.dist - expect) <= 1e-5 * Math.max(1, expect) &&
      two.rows.includes('dist') &&
      two.rows.includes('delta'),
    JSON.stringify({ two, expect }),
  );

  await cdp.eval(`window.__lyflow.stores.ui.getState().setViewerMode("2d"); return true;`);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="measure-readout"] .lyflow-measure-readout__row[data-key="distXY"]')`,
    '2D 剖面下读数多一行',
  );
  report.ok('2D 剖面下多一行 XY 平面距离', (await readMeasure(cdp)).rows.includes('distXY'));
  // 2D 剖面下左键拖是平移（转心跟着挪）：以前旋转关了之后左键什么也不干，只能右键拖着挪
  const targetOf = () =>
    cdp.eval(
      `return document.querySelector('[data-testid="viewer3d-canvas"] canvas')?.dataset.target ?? null;`,
    );
  const t2d0 = await targetOf();
  await dragMouse(
    cdp,
    { x: center.x + 30, y: center.y + 30 },
    { x: center.x + 90, y: center.y + 60 },
  );
  await settle(
    cdp,
    `(document.querySelector('[data-testid="viewer3d-canvas"] canvas')?.dataset.target ?? null) !== ${lit(t2d0)}`,
    '2D 剖面下左键拖平移',
  );
  const t2d1 = await targetOf();
  report.ok(
    '2D 剖面下左键拖：平移（转心挪了），也不算选点',
    t2d0 !== null && t2d1 !== null && t2d0 !== t2d1 && (await readMeasure(cdp)).count === 2,
    JSON.stringify({ t2d0, t2d1 }),
  );

  // 预览最大化：真点预览栏的 □，画布与两侧面板收起、预览占满工作区，WebGL 跟着变大；2D 的转心与两个测量点不动；
  // 画布看不见时 Delete 不删节点；真按 Esc 还原到原来的宽度
  const layoutNow = () =>
    cdp.eval(`
    const r = (sel) => { const b = document.querySelector(sel)?.getBoundingClientRect(); return b ? { w: Math.round(b.width), h: Math.round(b.height) } : null; };
    const canvas = document.querySelector('[data-testid="viewer3d-canvas"] canvas');
    return { body: r('.lyflow__body'), right: r('[data-testid="right-pane"]'), canvas: r('.lyflow__canvas'), view: r('[data-testid="viewer3d-canvas"]'),
             buf: canvas?.width ?? 0, target: canvas?.dataset.target ?? null,
             nodes: window.__lyflow.stores.graph.getState().doc.nodes.length,
             max: !!document.querySelector('.lyflow__body.lyflow-is-viewer-max') };
  `);
  // 上一步刚拖过：等阻尼停下再当基准。按渲染帧数等，不按时间 —— 窗口被挡住时帧会被节流，隔一段时间读两次相同不代表停了
  await settle(
    cdp,
    `(async () => {
    const c = document.querySelector('[data-testid="viewer3d-canvas"] canvas');
    const t0 = c?.dataset.target;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => requestAnimationFrame(r));
      if (c?.dataset.target !== t0) return false;
    }
    return t0 !== undefined;
  })()`,
    '转心连续 20 帧不动（阻尼停下）',
    15_000,
  );
  const beforeMax = await layoutNow();
  await clickAt(cdp, await centerOf(cdp, '[data-testid="viewer-maximize"]'));
  await cdp.waitFor(`!!document.querySelector('.lyflow__body.lyflow-is-viewer-max')`, {
    timeoutMs: 3000,
    what: '预览最大化',
  });
  // WebGL 的缓冲跟上了显示区的大小（与最大化之前同一个比例）
  const bufferFits = `(() => { const host = document.querySelector('[data-testid="viewer3d-canvas"]'); const c = host?.querySelector('canvas');
    return !!c && Math.abs(c.width - host.getBoundingClientRect().width * ${beforeMax.buf / Math.max(1, beforeMax.view?.w ?? 1)}) <= 2; })()`;
  await settle(cdp, bufferFits, '最大化后 WebGL 缓冲跟着变大');
  await nextFrames(cdp);
  const maxed = await layoutNow();
  const fill = await rightPaneFill(cdp);
  await pressKey(cdp, 'Delete', 46);
  // 反向断言：按 Delete 之后等一会儿，确认节点没被删
  await sleep(150);
  const keptNodes = (await layoutNow()).nodes;
  const measuredMax = (await readMeasure(cdp)).count;
  await pressEscape(cdp);
  await settle(
    cdp,
    `!document.querySelector('.lyflow__body.lyflow-is-viewer-max') && ${bufferFits}`,
    'Esc 还原、WebGL 缓冲跟着变回去',
  );
  await nextFrames(cdp);
  const restored = await layoutNow();
  report.ok(
    '预览最大化（真点按钮）：占满工作区、WebGL 跟着变大、2D 转心与测量点不动、Delete 不删看不见的节点；真按 Esc 还原到原来的宽度',
    fill.others.length === 0 &&
      Math.abs(fill.rightGap) <= 1 &&
      Math.abs(maxed.view.w - maxed.right.w) <= 2 &&
      maxed.canvas.w <= 1 &&
      maxed.buf > beforeMax.buf * 1.5 &&
      maxed.target === beforeMax.target &&
      measuredMax === 2 &&
      keptNodes === beforeMax.nodes &&
      !restored.max &&
      Math.abs(restored.right.w - beforeMax.right.w) <= 2 &&
      Math.abs(restored.canvas.w - beforeMax.canvas.w) <= 2 &&
      restored.buf === beforeMax.buf,
    JSON.stringify({ beforeMax, maxed, fill, keptNodes, measuredMax, restored }),
  );
  // 焦点在画布的节点上（真点一下）按 Shift+Space：最大化，选中不丢（React Flow 会把 Shift+空格当成多选里的取消选中）；Esc 还原
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`));
  await settle(cdp, `${SELECTED}.has(${lit(ids.gen)})`, '真点选中 gen');
  await pressKey(cdp, ' ', 32, ['shift']);
  // 相机阻尼：最大化后让 2D 拖动留下的阻尼尾巴走完，后面的视角断言要拿转心当基准（没有可等的信号）
  await sleep(300);
  const byKey = await cdp.eval(`
    return { max: !!document.querySelector('.lyflow__body.lyflow-is-viewer-max'),
             selected: [...window.__lyflow.stores.ui.getState().selectedNodes],
             viewer: document.querySelector('.lyflow-viewer')?.getAttribute('data-node') ?? null };
  `);
  await pressEscape(cdp);
  // 相机阻尼：还原后让阻尼尾巴走完，后面的视角断言要拿转心当基准（没有可等的信号）
  await sleep(300);
  const afterEsc = await cdp.eval(
    `return { max: !!document.querySelector('.lyflow__body.lyflow-is-viewer-max'), selected: [...window.__lyflow.stores.ui.getState().selectedNodes] };`,
  );
  report.eq(
    '焦点在节点上按 Shift+Space 最大化、Esc 还原：选中与预览都不丢（React Flow 拿这两个键当取消选中）',
    { byKey, afterEsc },
    {
      byKey: { max: true, selected: [ids.gen], viewer: ids.gen },
      afterEsc: { max: false, selected: [ids.gen] },
    },
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().setViewerMode("3d"); return true;`);

  // 标准视角：真点「前」是前视；鼠标在画布上按 1 不动；鼠标在预览上按 1 是俯视；转心始终不动
  const camNow = () =>
    cdp.eval(`
    const host = document.querySelector('[data-testid="viewer3d-canvas"]');
    const pos = (host?.dataset.cameraPos ?? '').split(',').map(Number);
    const target = host?.querySelector('canvas')?.dataset.target ?? null;
    return { pos, target, t: (target ?? '').split(',').map(Number) };
  `);
  const steadyCam = async () => {
    let c = await camNow();
    for (let i = 0; i < 20; i += 1) {
      await sleep(150);
      const again = await camNow();
      if (JSON.stringify(again) === JSON.stringify(c)) return again;
      c = again;
    }
    return c;
  };
  const along = (c, axis) => {
    const d = c.pos.map((v, i) => v - c.t[i]);
    const n = Math.hypot(...d) || 1;
    return d.map((v) => v / n)[axis];
  };
  const camBefore = await steadyCam();
  await clickAt(cdp, await centerOf(cdp, '[data-testid="view-preset"][data-view="front"]'));
  const camFront = await steadyCam();
  const paneMid = await centerOf(cdp, '.react-flow__pane');
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: paneMid.x,
    y: paneMid.y,
    buttons: 0,
  });
  await pressKey(cdp, '1', 49);
  const camOnCanvas = await steadyCam();
  const viewMid = await centerOf(cdp, '[data-testid="viewer3d-canvas"]');
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: viewMid.x,
    y: viewMid.y,
    buttons: 0,
  });
  await pressKey(cdp, '1', 49);
  const camTop = await steadyCam();
  report.ok(
    '预览视角：点「前」是前视；鼠标在画布上按 1 不动；鼠标在预览上按 1 是俯视；转心始终不动',
    along(camFront, 1) < -0.99 &&
      JSON.stringify(camOnCanvas.pos) === JSON.stringify(camFront.pos) &&
      along(camTop, 2) > 0.99 &&
      [camFront, camOnCanvas, camTop].every((c) => c.target === camBefore.target),
    JSON.stringify({ camBefore, camFront, camOnCanvas, camTop }),
  );

  // 视角在重跑、换到同一坐标系里的节点之后都留着（相机位置与转心不动）。以前每片新云都重新取景：方向回到斜 45°，
  // 双击设好的转心也没了
  const cameraOf = () =>
    cdp.eval(`return { pos: document.querySelector('[data-testid="viewer3d-canvas"]')?.dataset.cameraPos ?? null,
    target: document.querySelector('[data-testid="viewer3d-canvas"] canvas')?.dataset.target ?? null };`);
  // 前一步刚拖过：等阻尼停下、读数稳定了再当基准
  let cam0 = await cameraOf();
  for (let i = 0; i < 20; i += 1) {
    await sleep(150);
    const again = await cameraOf();
    if (JSON.stringify(again) === JSON.stringify(cam0)) break;
    cam0 = again;
  }
  const run0 = await cdp.eval(
    `return document.querySelector('.lyflow-viewer')?.getAttribute('data-run') ?? null;`,
  );
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', 6); return true;`,
  );
  await runAndWait(cdp, () => pressF5(cdp));
  await cdp
    .waitFor(
      `document.querySelector('.lyflow-viewer')?.getAttribute('data-measure-stale') === '1'`,
      {
        timeoutMs: 15_000,
        what: '重跑后测量标成过期',
      },
    )
    .catch(() => {});
  const stale = await readMeasure(cdp);
  report.eq('同一节点重跑：两个点位留着、标「云已更新」', [stale.count, stale.stale], [2, '1']);
  await cdp.waitFor(
    `(document.querySelector('.lyflow-viewer')?.getAttribute('data-run') ?? '') !== ${lit(run0 ?? '')}`,
    { timeoutMs: 15_000, what: '预览换成了重跑的那片云' },
  );
  // 反向断言：新云画上之后等一会儿，确认相机没有重新取景
  await sleep(200);
  const cam1 = await cameraOf();

  await select(cdp, ids.voxel);
  await cdp.waitFor(
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(ids.voxel)}`,
    { timeoutMs: 15_000, what: '预览切到 voxel' },
  );
  // 反向断言：换节点之后等一会儿，确认相机没有重新取景
  await sleep(200);
  report.eq('换节点：测量清掉', (await readMeasure(cdp)).count, 0);
  const cam2 = await cameraOf();
  // 阻尼的尾巴还会挪个千分之一（没有新的一帧时读数停在半路）：按 1 cm 比。重新取景挪的是米级
  const sameCam = (a, b) =>
    a.target === b.target &&
    a.pos !== null &&
    b.pos !== null &&
    a.pos.split(',').every((v, i) => Math.abs(Number(v) - Number(b.pos.split(',')[i])) <= 0.01);
  report.ok(
    '重跑（换了随机种子）、换到同一坐标系里的 voxel：相机位置与转心都没动',
    cam0.pos !== null && cam0.target !== null && sameCam(cam1, cam0) && sameCam(cam2, cam0),
    JSON.stringify({ cam0, cam1, cam2 }),
  );

  await pressKey(cdp, 'm', 77);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-measuring') === '0' && !document.querySelector('[data-testid="measure-readout"]')`,
    '再按 M 关掉测量工具',
  );
  const off = await readMeasure(cdp);
  report.eq('再按 M 关掉工具、读数框收起', [off.on, off.readout], ['0', false]);
}

// ---------------------------------------------------------- Shift+F5 精确运行

async function suiteRunToSelected(cdp, report) {
  report.section('Shift+F5 与多选浮动条精确运行到选中节点');

  await newDoc(cdp);
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.7 });
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await select(cdp, ids.voxel);
  const run = await runAndWait(cdp, () => pressShiftF5(cdp));
  report.eq('运行状态 ok', run.status, 'ok');
  report.eq('目标就是选中的那个节点', run.targets, [ids.voxel]);
  report.ok('下游没进计划', run.nodes[ids.tail] === undefined, JSON.stringify(run.nodes[ids.tail]));

  await newDoc(cdp);
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.7 });
  const picked = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await waitForNodes(cdp, picked);
  await normalizeZoom(cdp, 0.7);
  const pane = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [picked.gen]: { x: 64, y: 120 },
    [picked.voxel]: { x: Math.round(pane.w * 0.48), y: 120 },
    [picked.tail]: { x: Math.round(pane.w * 0.48), y: 320 },
  });
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${picked.gen}"] .lyflow-node__head`));
  const control = {
    key: 'Control',
    code: 'ControlLeft',
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17,
  };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...control, modifiers: 2 });
  try {
    await clickAt(
      cdp,
      await centerOf(cdp, `[data-testid="node-${picked.voxel}"] .lyflow-node__head`),
      {
        modifiers: 2,
      },
    );
  } finally {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...control, modifiers: 0 });
  }
  const selected = await cdp.eval(
    `return [...window.__lyflow.stores.ui.getState().selectedNodes].sort();`,
  );
  report.eq('Ctrl+单击保留多选', selected, [picked.gen, picked.voxel].sort());
  await cdp.waitFor(
    `!!document.querySelector('[data-testid="selection-toolbar"] [data-testid="selection-run"]')`,
    { timeoutMs: 4000, what: '两个节点选中后出现多选运行浮动条' },
  );
  const selectionRun = await centerOf(cdp, '[data-testid="selection-run"]');
  mustOk(selectionRun != null, '浮动条运行按钮可以真实点击');
  const floated = await runAndWait(cdp, () => clickAt(cdp, selectionRun));
  report.eq(
    '真点浮动条运行：后端targets精确等于两个选中节点',
    [...floated.targets].sort(),
    selected,
  );
  report.eq('选中区域运行成功', floated.status, 'ok');
  report.eq(
    '运行计划只包含选中节点及必要上游，不执行选区外下游',
    Object.keys(floated.nodes).sort(),
    selected,
  );
  report.eq(
    '点击浮动条后多选仍保留',
    await cdp.eval(`return [...window.__lyflow.stores.ui.getState().selectedNodes].sort();`),
    selected,
  );
}

export const editorCoreSuites = [
  suiteCache,
  suiteParallel,
  suiteBypassReroute,
  suiteMigration,
  suiteHotReload,
  suiteParamLinkage,
  suiteSnap,
  suitePortHints,
  suiteReconnect,
  suiteInsertOnEdge,
  suiteDropToSearch,
  suiteLayout,
  suiteEditing,
  suitePanels,
  suiteViewer,
  suiteMeasure,
  suiteRunToSelected,
];
