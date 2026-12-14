import path from 'node:path';

import { sleep } from './cdp.mjs';
import {
  buildGraph,
  canvasBox,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  normalizeZoom,
  placeAtScreen,
  pressEscape,
  pressF5,
  runAndWait,
  saveGraphTo,
  settleViewport,
  setViewport,
} from './page.mjs';

const CHAIN_NODES = [
  { key: 'gen', op: 'gen.synthetic', params: { pointCount: 5000, seed: 21 } },
  { key: 'pass', op: 'filter.passthrough', params: { min: -100, max: 100 } },
  { key: 'pick', op: 'segment.extract_indices' },
  { key: 'fit', op: 'fit.line_2d', params: { distThresh: 0.2 } },
  { key: 'rr', op: 'util.reroute' },
];

const CHAIN_EDGES = [
  { from: ['gen', 'cloud'], to: ['pass', 'cloud'] },
  { from: ['gen', 'cloud'], to: ['pick', 'cloud'] },
  { from: ['pass', 'indices'], to: ['pick', 'indices'] },
  { from: ['pick', 'selected'], to: ['fit', 'cloud'] },
  { from: ['fit', 'line'], to: ['rr', 'in'] },
];

const peekWindows = (cdp) => cdp.eval(`return window.__lyflow.snapshot().peek;`);

const resetPeek = (cdp) =>
  cdp.eval(`window.__lyflow.stores.peek.getState().closeAll(); return true;`);

function edgeOf(cdp, fromNode, fromPort, toNode, toPort) {
  return cdp.eval(`
    const doc = window.__lyflow.stores.graph.getState().doc;
    const e = doc.edges.find((x) =>
      x.from.node === ${lit(fromNode)} && x.from.port === ${lit(fromPort)} &&
      x.to.node === ${lit(toNode)} && x.to.port === ${lit(toPort)});
    return e ? e.id : null;
  `);
}

async function edgePoint(cdp, edgeId) {
  const selector = `.react-flow__edge[data-id="${edgeId}"]`;
  return cdp.eval(`
    const group = document.querySelector(${lit(selector)});
    if (!group) return null;
    const path = group.querySelector('.react-flow__edge-interaction') || group.querySelector('path');
    if (!path || typeof path.getTotalLength !== 'function') return null;
    const len = path.getTotalLength();
    const ctm = path.getScreenCTM();
    if (!ctm || !(len > 0)) return null;
    const cuts = [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.25, 0.75, 0.2, 0.8];
    for (const t of cuts) {
      const p = path.getPointAtLength(len * t);
      const s = new DOMPoint(p.x, p.y).matrixTransform(ctm);
      const x = Math.round(s.x);
      const y = Math.round(s.y);
      const hit = document.elementFromPoint(x, y);
      const owner = hit && hit.closest ? hit.closest('.react-flow__edge') : null;
      if (owner && owner.getAttribute('data-id') === ${lit(edgeId)}) return { x, y, t };
    }
    return null;
  `);
}

async function doubleClickAt(cdp, point) {
  const common = { x: point.x, y: point.y, button: 'left', clickCount: 2, buttons: 1 };
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: point.x,
    y: point.y,
    buttons: 0,
  });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
}

async function openByDoubleClick(cdp, report, edgeId, label) {
  void report;
  const point = await edgePoint(cdp, edgeId);
  mustOk(
    Boolean(point),
    `${label}：在这条边上找到了真能点中的落点`,
    `edge=${edgeId} point=${JSON.stringify(point)}`,
  );
  const before = await peekWindows(cdp);
  await doubleClickAt(cdp, point);
  await cdp
    .waitFor(`window.__lyflow.snapshot().peek.some((w) => w.edgeId === ${lit(edgeId)})`, {
      timeoutMs: 5000,
      what: `${label}：这条边上有查看窗`,
    })
    .catch(() => {});
  const after = await peekWindows(cdp);
  const win = after.find((w) => !before.some((b) => b.id === w.id)) ?? null;
  return { point, before, after, win };
}

async function park(cdp) {
  const box = await canvasBox(cdp);
  await cdp.eval(`
    const s = window.__lyflow.stores.peek;
    const ids = s.getState().windows.map((w) => w.id);
    ids.forEach((id, i) => s.getState().move(id, {
      x: ${box.x + 8} + i * 28,
      y: ${box.y + box.h - 56},
    }));
    return ids.length;
  `);
  await nextFrames(cdp);
}

function readPeek(cdp, peekId) {
  const root = `[data-testid="edge-peek"][data-peek-id="${peekId}"]`;
  return cdp.eval(`
    const el = document.querySelector(${lit(root)});
    if (!el) return null;
    const q = (sel) => el.querySelector(sel);
    const text = (sel) => { const n = q(sel); return n ? n.textContent : null; };
    const rows = {};
    for (const tr of el.querySelectorAll('[data-testid="peek-value-table"] tr')) {
      const td = tr.querySelector('td');
      rows[tr.getAttribute('data-field')] = td ? td.textContent : '';
    }
    const head = q('[data-testid="peek-indices"] .lyflow-peek-indices__head');
    const tensor = q('[data-testid="peek-tensor"]');
    const tcanvas = q('[data-testid="peek-tensor-canvas"]');
    const base = q('[data-testid="peek-base"]');
    const tag = q('[data-testid="peek-locked-tag"]');
    const png = q('[data-testid="peek-export-png"]');
    return {
      view: el.getAttribute('data-view'),
      type: el.getAttribute('data-type'),
      locked: el.getAttribute('data-locked'),
      edgeId: el.getAttribute('data-edge-id'),
      title: text('[data-testid="peek-title"]'),
      lockedTag: tag ? tag.textContent : null,
      lockedRun: tag ? tag.getAttribute('data-run') : null,
      hasOpenMain: !!q('[data-testid="peek-open-main"]'),
      pngDisabled: png ? png.disabled : null,
      status: text('[data-testid="peek-status"]'),
      cloudStatus: text('[data-testid="peek-cloud-status"]'),
      cloudCanvas: !!q('[data-testid="peek-cloud-canvas"] canvas'),
      countText: text('.lyflow-peek-cloud__count'),
      base: base ? base.getAttribute('data-node') : null,
      baseText: base ? base.textContent : null,
      views: [...el.querySelectorAll('.lyflow-peek__view')].map((b) => b.getAttribute('data-testid')),
      rows,
      indicesTotal: head ? Number(head.getAttribute('data-total')) : null,
      indicesSource: head ? head.getAttribute('data-source-cloud') : null,
      tensorMsg: text('[data-testid="peek-tensor-msg"]'),
      tensor: tensor
        ? {
            rank: Number(tensor.getAttribute('data-rank')),
            layout: tensor.getAttribute('data-layout'),
            sliceCount: Number(tensor.getAttribute('data-slice-count')),
          }
        : null,
      tensorCanvas: tcanvas
        ? { w: Number(tcanvas.getAttribute('data-w')), h: Number(tcanvas.getAttribute('data-h')) }
        : null,
    };
  `);
}

async function waitPeek(cdp, peekId, ready, tries = 70) {
  let dom = null;
  for (let i = 0; i < tries; i += 1) {
    dom = await readPeek(cdp, peekId);
    if (dom && ready(dom)) return dom;
    await sleep(120);
  }
  return dom;
}

function countsOf(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const parts = text
    .replace(/\s/g, '')
    .split('/')
    .map((s) => Number(s.replace(/[^\d]/g, '')));
  if (parts.length === 0 || !Number.isFinite(parts[0])) return null;
  return { shown: parts[0], total: Number.isFinite(parts[1]) ? parts[1] : parts[0] };
}

function clickIn(cdp, peekId, selector) {
  const root = `[data-testid="edge-peek"][data-peek-id="${peekId}"]`;
  return cdp.eval(`
    const el = document.querySelector(${lit(root)});
    const btn = el ? el.querySelector(${lit(selector)}) : null;
    if (!btn) return false;
    btn.click();
    return true;
  `);
}

async function spread(cdp, ids) {
  // 上一组可能留着带过渡的视口居中（查找节点回车打开到节点），定死视口再摆，免得过渡播完把缩放拉回去
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.6 });
  const box = await canvasBox(cdp);
  const at = (f) => Math.round(box.w * f);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 12, y: 44 },
    [ids.pass]: { x: at(0.22), y: 200 },
    [ids.pick]: { x: at(0.43), y: 44 },
    [ids.fit]: { x: at(0.63), y: 44 },
    [ids.rr]: { x: at(0.83), y: 44 },
  });
  return box;
}

async function prepare(cdp, genParams = {}) {
  await newDoc(cdp);
  await resetPeek(cdp);
  const nodes = CHAIN_NODES.map((n) =>
    n.key === 'gen' ? { ...n, params: { ...n.params, ...genParams } } : n,
  );
  const ids = await buildGraph(cdp, nodes, CHAIN_EDGES);
  await spread(cdp, ids);
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '查看器要看的这张图跑通了', JSON.stringify(run.nodes));
  // 运行前后视口可能被带过渡地挪走：等它停下，再回到摆位时的视口，边才在算好的位置上
  await settleViewport(cdp);
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.6 });
  return { ids, run };
}

async function suitePeekViews(cdp, report) {
  report.section('Edge Peek：双击点云 / 2D 几何 / Indices 边，各自的视图画出了内容');

  const { ids } = await prepare(cdp);

  const cloudEdge = await edgeOf(cdp, ids.gen, 'cloud', ids.pass, 'cloud');
  mustOk(typeof cloudEdge === 'string', '找得到那条点云边', String(cloudEdge));
  const cloud = await openByDoubleClick(cdp, report, cloudEdge, '点云边');
  const cloudDom = cloud.win
    ? await waitPeek(cdp, cloud.win.id, (d) => d.cloudCanvas && countsOf(d.countText))
    : null;
  report.ok(
    '双击点云边开出一个挂在这条边上的 3D 点云窗，画布画出了点',
    cloud.after.length === cloud.before.length + 1 &&
      cloud.win?.edgeId === cloudEdge &&
      cloud.win?.type === 'PointCloud' &&
      cloud.win?.view === 'cloud3d' &&
      cloudDom?.cloudCanvas === true &&
      (countsOf(cloudDom?.countText)?.total ?? 0) > 0,
    JSON.stringify({ win: cloud.win, dom: cloudDom }),
  );
  if (cloud.win) {
    await park(cdp);
    const again = await openByDoubleClick(cdp, report, cloudEdge, '同一条点云边再双击');
    await pressEscape(cdp);
    await cdp
      .waitFor(`window.__lyflow.snapshot().peek.length === 0`, {
        timeoutMs: 5000,
        what: 'Esc 关掉浮窗',
      })
      .catch(() => {});
    const afterEscape = await peekWindows(cdp);
    report.ok(
      '同一条边再双击不重复开窗；没有运行在跑时 Esc 关掉最前面的浮窗',
      again.after.length === 1 && again.after[0].id === cloud.win.id && afterEscape.length === 0,
      JSON.stringify({ again: again.after.map((w) => w.id), afterEscape }),
    );
  }

  await resetPeek(cdp);
  const lineEdge = await edgeOf(cdp, ids.fit, 'line', ids.rr, 'in');
  mustOk(typeof lineEdge === 'string', '找得到那条 Line2D 边', String(lineEdge));
  const line = await openByDoubleClick(cdp, report, lineEdge, 'Line2D 边');
  if (line.win) await park(cdp);
  const lineDom = line.win
    ? await waitPeek(cdp, line.win.id, (d) => Boolean(d.base) && countsOf(d.countText))
    : null;
  report.ok(
    '双击 Line2D 边开出正交 2D 视图，借上游的云当底图画出了点',
    line.win?.type === 'Line2D' &&
      line.win?.view === 'cloud2d' &&
      Boolean(lineDom?.base) &&
      (countsOf(lineDom?.countText)?.total ?? 0) > 0,
    JSON.stringify({ win: line.win, dom: lineDom }),
  );

  await resetPeek(cdp);
  const indicesEdge = await edgeOf(cdp, ids.pass, 'indices', ids.pick, 'indices');
  mustOk(typeof indicesEdge === 'string', '找得到那条 Indices 边', String(indicesEdge));
  const indices = await openByDoubleClick(cdp, report, indicesEdge, 'Indices 边');
  if (indices.win) await park(cdp);
  const indicesDom = indices.win
    ? await waitPeek(cdp, indices.win.id, (d) => (d.indicesTotal ?? 0) > 0)
    : null;
  report.ok(
    '双击 Indices 边开出下标列表，摘要列出了下标',
    indices.win?.type === 'Indices' &&
      indices.win?.view === 'indices' &&
      (indicesDom?.indicesTotal ?? 0) > 0,
    JSON.stringify({ win: indices.win, dom: indicesDom }),
  );
  await resetPeek(cdp);
}

async function suiteTensorPeek(cdp, report) {
  const present = await cdp.eval(`
    return window.__lyflow.stores.manifest.getState().operatorsById.has('gap.profile_tensor');
  `);
  if (present !== true) {
    report.section('张量视图（本次构建没有 gap 包，未验）');
    return;
  }

  report.section('双击张量边：张量视图画出了一片切片');

  await newDoc(cdp);
  await resetPeek(cdp);
  // profile_tensor 吃两路同一传感器空间的 1280 原槽 XZ 轮廓：合成云按点序当采样序，显式声明成轮廓
  const sensorProfile = (sourceId) => ({
    frame: 'e2e.sensor',
    unit: 'm',
    plane: 'XZ',
    handedness: 'right',
    sampleOrder: 'acquisition',
    sourceId,
  });
  const ids = await buildGraph(
    cdp,
    [
      { key: 'a', op: 'gen.synthetic', params: { pointCount: 1280, seed: 5 } },
      { key: 'b', op: 'gen.synthetic', params: { pointCount: 1280, seed: 6 }, row: 1 },
      { key: 'pa', op: 'profile.from_cloud', params: sensorProfile('e2e.primary') },
      { key: 'pb', op: 'profile.from_cloud', params: sensorProfile('e2e.secondary'), row: 1 },
      { key: 't', op: 'gap.profile_tensor' },
      { key: 'rr', op: 'util.reroute' },
    ],
    [
      { from: ['a', 'cloud'], to: ['pa', 'cloud'] },
      { from: ['b', 'cloud'], to: ['pb', 'cloud'] },
      { from: ['pa', 'profile'], to: ['t', 'primary'] },
      { from: ['pb', 'profile'], to: ['t', 'secondary'] },
      { from: ['t', 'tensor'], to: ['rr', 'in'] },
    ],
  );
  await normalizeZoom(cdp, 0.6);
  const box = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.a]: { x: 12, y: 44 },
    [ids.b]: { x: 12, y: 190 },
    [ids.pa]: { x: Math.round(box.w * 0.24), y: 44 },
    [ids.pb]: { x: Math.round(box.w * 0.24), y: 190 },
    [ids.t]: { x: Math.round(box.w * 0.5), y: 110 },
    [ids.rr]: { x: Math.round(box.w * 0.76), y: 110 },
  });

  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '张量这张图跑通了', JSON.stringify(run.nodes));

  const edge = await edgeOf(cdp, ids.t, 'tensor', ids.rr, 'in');
  mustOk(typeof edge === 'string', '找得到那条张量边', String(edge));
  const opened = await openByDoubleClick(cdp, report, edge, '张量边');
  if (opened.win) await park(cdp);
  const dom = opened.win
    ? await waitPeek(cdp, opened.win.id, (d) => (d.tensorCanvas?.w ?? 0) > 0)
    : null;
  report.ok(
    '双击张量边开出张量视图，推断出能出图的布局并画出了切片',
    opened.win?.type === 'Tensor' &&
      opened.win?.view === 'tensor' &&
      typeof dom?.tensor?.layout === 'string' &&
      dom.tensor.layout !== 'none' &&
      (dom?.tensorCanvas?.w ?? 0) > 0 &&
      (dom?.tensorCanvas?.h ?? 0) > 0,
    JSON.stringify({ win: opened.win, dom }),
  );
  await resetPeek(cdp);
}

async function suiteImagePeek(cdp, report) {
  const present = await cdp.eval(`
    return window.__lyflow.stores.manifest.getState().operatorsById.has('test.make_image');
  `);
  mustOk(
    present === true,
    'manifest 里有 test.make_image（harness 设了 LYFLOW_TEST_OPS=1）',
    String(present),
  );

  report.section('双击图像边：图像视图画出了图');

  await newDoc(cdp);
  await resetPeek(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'img', op: 'test.make_image', params: { width: 640, height: 480, channels: 3 } },
      { key: 'rr', op: 'util.reroute' },
    ],
    [{ from: ['img', 'image'], to: ['rr', 'in'] }],
  );
  await normalizeZoom(cdp, 0.8);
  const box = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.img]: { x: 40, y: 120 },
    [ids.rr]: { x: Math.round(box.w * 0.6), y: 120 },
  });
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '合成图像这张图跑通了', JSON.stringify(run.nodes));

  const edge = await edgeOf(cdp, ids.img, 'image', ids.rr, 'in');
  const opened = await openByDoubleClick(cdp, report, edge, '图像边');
  const imageSel = opened.win
    ? `[data-testid="edge-peek"][data-peek-id="${opened.win.id}"] [data-testid="peek-image"]`
    : null;
  if (imageSel) {
    await cdp
      .waitFor(`Number(document.querySelector(${lit(imageSel)})?.getAttribute('data-w')) > 0`, {
        timeoutMs: 10000,
        what: '图像视图取到了图',
      })
      .catch(() => {});
  }
  const image = imageSel
    ? await cdp.eval(`
        const v = document.querySelector(${lit(imageSel)});
        return v ? { w: Number(v.getAttribute('data-w')), h: Number(v.getAttribute('data-h')) } : null;
      `)
    : null;
  report.ok(
    '双击图像边开出图像视图，画出了图',
    opened.win?.type === 'Image' &&
      opened.win?.view === 'image' &&
      (image?.w ?? 0) > 0 &&
      (image?.h ?? 0) > 0,
    JSON.stringify({ win: opened.win, image }),
  );
  await resetPeek(cdp);
}

async function suiteLockPeek(cdp, report) {
  report.section('锁定快照：改参数重跑后，锁定窗停在锁定那一次，未锁定窗跟着变；解锁后跟回最新');

  const { ids } = await prepare(cdp, { pointCount: 5000 });
  const lockedEdge = await edgeOf(cdp, ids.gen, 'cloud', ids.pass, 'cloud');
  const freeEdge = await edgeOf(cdp, ids.pick, 'selected', ids.fit, 'cloud');
  mustOk(Boolean(lockedEdge && freeEdge), '两条点云边都找得到', `${lockedEdge} / ${freeEdge}`);

  const a = await openByDoubleClick(cdp, report, lockedEdge, '要锁定的点云边');
  mustOk(Boolean(a.win), '要锁定的那条边开出了窗', JSON.stringify(a.after));
  await park(cdp);
  const b = await openByDoubleClick(cdp, report, freeEdge, '不锁定的点云边');
  mustOk(Boolean(b.win), '不锁定的那条边开出了窗', JSON.stringify(b.after));
  await park(cdp);

  const totalOf = (d) => countsOf(d?.countText)?.total ?? null;
  const lockedBefore = await waitPeek(cdp, a.win.id, (d) => countsOf(d.countText));
  const freeBefore = await waitPeek(cdp, b.win.id, (d) => countsOf(d.countText));
  const runBefore = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);

  await clickIn(cdp, a.win.id, '[data-testid="peek-lock"]');
  await cdp
    .waitFor(
      `document.querySelector(${lit(`[data-testid="edge-peek"][data-peek-id="${a.win.id}"]`)})?.getAttribute('data-locked') === '1'`,
      { timeoutMs: 5000, what: '窗口锁定' },
    )
    .catch(() => {});

  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'pointCount', 9000);
    return true;
  `);
  await runAndWait(cdp, () => pressF5(cdp));

  const freeAfter = await waitPeek(cdp, b.win.id, (d) => totalOf(d) !== totalOf(freeBefore));
  const lockedAfter = await readPeek(cdp, a.win.id);
  report.ok(
    '锁定窗挂着锁、停在锁定那一次的结果，未锁定窗跟着新一次运行变了',
    lockedAfter?.locked === '1' &&
      lockedAfter?.lockedRun === runBefore &&
      totalOf(lockedAfter) === totalOf(lockedBefore) &&
      totalOf(freeAfter) !== null &&
      totalOf(freeAfter) !== totalOf(freeBefore),
    JSON.stringify({
      runBefore,
      locked: lockedAfter && { locked: lockedAfter.locked, run: lockedAfter.lockedRun },
      lockedCounts: [totalOf(lockedBefore), totalOf(lockedAfter)],
      freeCounts: [totalOf(freeBefore), totalOf(freeAfter)],
    }),
  );

  await clickIn(cdp, a.win.id, '[data-testid="peek-lock"]');
  const thawed = await waitPeek(
    cdp,
    a.win.id,
    (d) => d.locked === '0' && totalOf(d) !== totalOf(lockedBefore),
  );
  report.ok(
    '解锁后跟回最新一次运行',
    thawed?.locked === '0' && totalOf(thawed) !== null && totalOf(thawed) !== totalOf(lockedBefore),
    JSON.stringify({ locked: thawed?.locked, counts: [totalOf(lockedBefore), totalOf(thawed)] }),
  );
  await resetPeek(cdp);
}

async function suiteLifecyclePeek(cdp, report) {
  report.section('生命周期：边被删 → 它上面的窗自动关，别的窗留着');

  const { ids } = await prepare(cdp);
  const doomed = await edgeOf(cdp, ids.gen, 'cloud', ids.pass, 'cloud');
  const kept = await edgeOf(cdp, ids.fit, 'line', ids.rr, 'in');
  mustOk(Boolean(doomed && kept), '拿得到这两条边', `${doomed} / ${kept}`);

  const a = await openByDoubleClick(cdp, report, doomed, '要删掉的那条边');
  mustOk(Boolean(a.win), '要删掉的那条边开出了窗', JSON.stringify(a.after));
  await park(cdp);
  const b = await openByDoubleClick(cdp, report, kept, '留着的那条边');
  mustOk(b.after.length === 2, '两条边的窗同时开着', JSON.stringify(b.after));
  await park(cdp);

  await cdp.eval(`
    window.__lyflow.stores.graph.getState().disconnect([${lit(doomed)}]);
    return true;
  `);
  await cdp
    .waitFor(`!window.__lyflow.snapshot().peek.some((w) => w.edgeId === ${lit(doomed)})`, {
      timeoutMs: 5000,
      what: '删掉的边上的窗关掉',
    })
    .catch(() => {});
  const left = await peekWindows(cdp);
  report.eq(
    '删掉边之后只剩另一条边的窗',
    left.map((w) => w.edgeId),
    [kept],
  );
  await resetPeek(cdp);
}

async function suitePersistPeek(cdp, report, ws) {
  report.section(
    '布局按文件记住：存过盘的图重新打开，窗口回到原来的边和视图，摆到画布外的拉回画布',
  );

  const { ids } = await prepare(cdp);
  const first = await edgeOf(cdp, ids.gen, 'cloud', ids.pass, 'cloud');
  const second = await edgeOf(cdp, ids.fit, 'line', ids.rr, 'in');
  const a = await openByDoubleClick(cdp, report, first, '第一条边');
  await park(cdp);
  const b = await openByDoubleClick(cdp, report, second, '第二条边');
  mustOk(Boolean(a.win && b.win), '两条边都开出了窗', JSON.stringify(b.after));

  const file = path.join(ws.dir, 'peek-layout.lyflow.json');
  await saveGraphTo(cdp, file);
  const box = await canvasBox(cdp);
  const layout = () =>
    cdp.eval(`
      return window.__lyflow.stores.peek.getState().windows
        .map((w) => ({ edgeId: w.edgeId, view: w.view, viewAuto: w.viewAuto, x: w.screen.x }));
    `);
  await cdp.eval(`
    const s = window.__lyflow.stores.peek.getState();
    s.setView(${lit(a.win.id)}, 'cloud2d');
    s.move(${lit(b.win.id)}, { x: ${box.x + box.w + 2000}, y: ${box.y + 40} });
    return true;
  `);
  await sleep(600);
  const before = await layout();

  await newDoc(cdp);
  await cdp
    .waitFor(`window.__lyflow.snapshot().peek.length === 0`, {
      timeoutMs: 5000,
      what: '新建图后窗口都关了',
    })
    .catch(() => {});
  await cdp.eval(`
    const b = window.__lyflow;
    const loaded = await b.transport.loadGraph(${lit(file)});
    b.stores.graph.getState().loadDoc(loaded.doc, ${lit(file)});
    return true;
  `);
  await cdp
    .waitFor(`window.__lyflow.snapshot().peek.length === 2`, {
      timeoutMs: 5000,
      what: '重开后两个窗口回来',
    })
    .catch(() => {});
  await nextFrames(cdp);
  const after = await layout();
  report.eq(
    '重开后窗口回到原来的边，手选的视图还在',
    after.map(({ edgeId, view, viewAuto }) => [edgeId, view, viewAuto]),
    before.map(({ edgeId, view, viewAuto }) => [edgeId, view, viewAuto]),
  );
  report.ok(
    '摆到画布右边外面的窗口被拉回画布',
    after.length === 2 && after[1].x <= box.x + box.w - 40,
    JSON.stringify({ before, after, box }),
  );
  await resetPeek(cdp);
}

async function suiteEdgeMenu(cdp, report) {
  report.section('边的右键菜单：四项都在（插入算子在最前），「查看内容」在这条边上开窗');

  const { ids } = await prepare(cdp);
  await resetPeek(cdp);
  const edge = await edgeOf(cdp, ids.gen, 'cloud', ids.pass, 'cloud');
  const point = await edgePoint(cdp, edge);
  mustOk(
    Boolean(point),
    '在边上找到了真能点中的落点',
    `edge=${edge} point=${JSON.stringify(point)}`,
  );

  const result = await cdp.eval(`
    const el = document.elementFromPoint(${point.x}, ${point.y});
    if (!el) return 'no-element';
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: ${point.x}, clientY: ${point.y},
    }));
    await new Promise((done) => setTimeout(done, 200));
    const menu = document.querySelector('[data-testid="edge-context-menu"]');
    if (!menu) return 'no-menu';
    const items = [...menu.querySelectorAll('button')].map((b) => b.getAttribute('data-testid'));
    menu.querySelector('[data-testid="edge-ctx-peek"]')?.click();
    await new Promise((done) => setTimeout(done, 300));
    return { items, windows: window.__lyflow.stores.peek.getState().windows.map((w) => w.edgeId) };
  `);
  report.ok(
    '菜单里正好是插入算子 / 查看内容 / 插入 Reroute / 删除连线，点「查看内容」在这条边上开出窗',
    JSON.stringify(result?.items) ===
      JSON.stringify(['edge-ctx-insert', 'edge-ctx-peek', 'edge-ctx-reroute', 'edge-ctx-delete']) &&
      JSON.stringify(result?.windows) === JSON.stringify([edge]),
    JSON.stringify(result),
  );
  await resetPeek(cdp);
}

/** 真的双击一条边、读浮窗 DOM 这几样，单节点运行的分组也要（docs/node-run-plan.md）。 */
export { countsOf, openByDoubleClick, park, peekWindows, resetPeek, waitPeek };

export const peekSuites = [
  suitePeekViews,
  suiteTensorPeek,
  suiteImagePeek,
  suiteLockPeek,
  suiteLifecyclePeek,
  suitePersistPeek,
  suiteEdgeMenu,
];
