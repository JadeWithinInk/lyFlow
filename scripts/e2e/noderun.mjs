// 节点运行按钮的分组：真鼠标单击 = 智能运行（本节点 + 缺结果或过时的上游）、Shift+单击 = 强制重算、
// 校验错误时按钮置灰并吞掉拖动与双击、「仅此节点」的上游不齐兜底、运行中停止与抢占、
// 停不下来的算子上的抢占与重扫库目录、右键菜单。
//
// 点按钮一律用 CDP 的真鼠标（Input.dispatchMouseEvent）：合成的 click 骗不过 React Flow 的
// 拖动/选中判定，也骗不过 CSS 的 :hover。

import { sleep } from './cdp.mjs';
import { moveMouse, settleMotion } from './motion.mjs';
import {
  buildGraph,
  canvasBox,
  centerOf,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  normalizeZoom,
  placeAtScreen,
  pressEscape,
  pressF5,
  replan,
  runAndWait,
} from './page.mjs';

// ------------------------------------------------------------ 页面侧的小工具

const btnSel = (id) => `[data-testid="node-run-${id}"]`;

/** 真鼠标点一下（或双击）。clickCount 逐次递增，Chromium 才认得出是双击。shift = 按住 Shift 点。 */
async function click(cdp, p, { clickCount = 1, shift = false } = {}) {
  await moveMouse(cdp, p);
  for (let i = 1; i <= clickCount; i += 1) {
    const common = {
      x: p.x,
      y: p.y,
      button: 'left',
      buttons: 1,
      clickCount: i,
      modifiers: shift ? 8 : 0,
    };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common, buttons: 0 });
  }
}

/** 按钮的状态、是否带 ■、title。 */
const buttonOf = (cdp, id) =>
  cdp.eval(`
    const b = document.querySelector(${lit(btnSel(id))});
    if (!b) return null;
    return { state: b.getAttribute('data-run-state'), own: b.getAttribute('data-run-own'),
             title: b.getAttribute('title') };
  `);

/** 记下每一条 run_started / run_finished（计划里有谁、isolate 是什么）。装一次就够。 */
async function installRecorder(cdp) {
  await cdp.eval(`
    if (window.__lyNodeRun) return true;
    window.__lyNodeRun = { events: [] };
    await window.__lyflow.transport.onExecutionEvent((e) => {
      if (e.kind === 'run_started' || e.kind === 'run_finished') window.__lyNodeRun.events.push(e);
    });
    return true;
  `);
}

const startedOf = (cdp, runId) =>
  cdp.eval(
    `return window.__lyNodeRun.events.find((e) => e.kind === 'run_started' && e.runId === ${lit(runId)}) ?? null;`,
  );

/** 当前运行的快照里，这些节点的状态与耗时。 */
const statesOf = (cdp, ids) =>
  cdp.eval(`
    const n = window.__lyflow.snapshot().run.nodes;
    return Object.fromEntries(${lit(ids)}.map((id) => [id, n[id] ? { state: n[id].state, durationMs: n[id].durationMs } : null]));
  `);

/** 流水账里每个节点经历过的状态。 */
const transitionsBy = (cdp) =>
  cdp.eval(`
    const out = {};
    for (const t of window.__lyflow.transitions) (out[t.nodeId] ??= []).push(t.state);
    return out;
  `);

/** a → b → c 三节点小图，摆进画布左上，按钮都在视野里。seed 每次不同，免得命中上一组的缓存。 */
async function smallChain(cdp) {
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      {
        key: 'a',
        op: 'gen.synthetic',
        params: { pointCount: 20000, seed: (Date.now() % 9973) + 1 },
      },
      { key: 'b', op: 'filter.voxel_grid' },
      { key: 'c', op: 'filter.passthrough' },
    ],
    [
      { from: ['a', 'cloud'], to: ['b', 'cloud'] },
      { from: ['b', 'cloud'], to: ['c', 'cloud'] },
    ],
  );
  await normalizeZoom(cdp, 0.8);
  const box = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.a]: { x: 30, y: 40 },
    [ids.b]: { x: Math.round(box.w * 0.36), y: 40 },
    [ids.c]: { x: Math.round(box.w * 0.66), y: 40 },
  });
  await settleMotion(cdp, '三个节点进场播完');
  return ids;
}

/** 一个跑得够久的节点：pointCount 个点过一道极细的体素栅格（几乎每个点自成一格，耗时随点数线性涨）。 */
async function slowPair(cdp, pointCount = 3_000_000) {
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount, seed: (Date.now() % 9973) + 1 } },
      { key: 'slow', op: 'filter.voxel_grid', params: { leafSize: [0.0006, 0.0006, 0.0006] } },
    ],
    [{ from: ['gen', 'cloud'], to: ['slow', 'cloud'] }],
  );
  await normalizeZoom(cdp, 0.8);
  const box = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 30, y: 40 },
    [ids.slow]: { x: Math.round(box.w * 0.45), y: 40 },
  });
  await settleMotion(cdp, '两个节点进场播完');
  return ids;
}

/** 等某个按钮进入某个状态（在页面里逐帧看，拿到就返回，不错过短暂的 running）。 */
const waitButton = (cdp, id, pred, timeoutMs = 20_000) =>
  cdp.eval(`
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      const b = document.querySelector(${lit(btnSel(id))});
      const s = b && { state: b.getAttribute('data-run-state'), own: b.getAttribute('data-run-own') };
      if (s && (${pred})(s)) return s;
      await new Promise((r) => requestAnimationFrame(r));
    }
    return null;
  `);

/** 这次运行的 run_finished（页面里另挂的记录器记下的）。 */
const finishedOf = (cdp, runId) =>
  cdp.eval(
    `return window.__lyNodeRun.events.find((e) => e.kind === 'run_finished' && e.runId === ${lit(runId)}) ?? null;`,
  );

/** 当前运行里某节点的 stats（cached 等）。 */
const statsOf = (cdp, id) =>
  cdp.eval(
    `const n = window.__lyflow.stores.execution.getState().nodes.get(${lit(id)}); return n ? { state: n.state, cached: n.stats?.cached === true } : null;`,
  );

/** 刚跑完立刻重编一次计划，等它落进 store（按钮的预告靠 plan 的 cached）。 */
async function settlePlan(cdp) {
  await replan(cdp);
  await nextFrames(cdp);
}

/** 页面里另挂的记录器收到了这次运行的 run_finished（之后读的流水账、事件才是全的）。 */
const waitFinished = (cdp, runId) =>
  cdp.waitFor(
    `window.__lyNodeRun.events.some((e) => e.kind === 'run_finished' && e.runId === ${lit(runId)})`,
    { timeoutMs: 10_000, what: `记录器收到 ${runId} 的 run_finished` },
  );

/** 运行收场后的那次重编落进了 store：这几个节点都按缓存命中算。 */
const waitPlanCached = (cdp, ids, what) =>
  cdp.waitFor(
    `${lit(ids)}.every((id) => window.__lyflow.stores.cache.getState().plan.get(id)?.cached === true)`,
    { timeoutMs: 10_000, what },
  );

const waitRunEnd = (cdp, what) =>
  cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runStatus !== 'idle' && s.runStatus !== 'running'; })()`,
    { timeoutMs: 120_000, what },
  );

const positionOf = (cdp, id) =>
  cdp.eval(
    `return window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(id)}).ui.position;`,
  );

// ------------------------------------ 智能运行、缓存、Shift = 强制

async function suiteSmart(cdp, report) {
  report.section(
    '单节点运行：真鼠标单击 = 运行本节点与缺结果的上游；再点命中缓存；Shift+单击只重算本节点',
  );
  await installRecorder(cdp);
  const ids = await smallChain(cdp);
  await cdp.eval(`window.__lyflow.stores.ui.getState().clearSelection(); return true;`);
  const posBefore = await positionOf(cdp, ids.b);
  const bAt = await centerOf(cdp, btnSel(ids.b));

  const first = await runAndWait(cdp, () => click(cdp, bAt));
  await waitFinished(cdp, first.runId);
  const trans = await transitionsBy(cdp);
  const started = await startedOf(cdp, first.runId);
  const seq = (id) => (trans[id] ?? []).join(',');
  report.ok(
    '单击 b：智能运行 targets=[b] 跑完，缺结果的上游 a 与 b 都真跑（running → done），下游 c 不进计划',
    first.status === 'ok' &&
      started &&
      JSON.stringify(started.targets) === JSON.stringify([ids.b]) &&
      started.force.length === 0 &&
      started.isolate.length === 0 &&
      !started.plan.includes(ids.c) &&
      seq(ids.a).includes('running,done') &&
      seq(ids.b).includes('running,done'),
    JSON.stringify({ status: first.status, started, trans }),
  );
  const after = await cdp.eval(`
    return { selected: [...window.__lyflow.stores.ui.getState().selectedNodes],
             renaming: !!document.querySelector('[data-testid^="node-rename-"]') };
  `);
  report.eq(
    '单击按钮：节点没有被选中、没有进入改名、位置没动',
    { ...after, pos: await positionOf(cdp, ids.b) },
    { selected: [], renaming: false, pos: posBefore },
  );

  await settlePlan(cdp);
  const hit = await runAndWait(cdp, () => click(cdp, bAt));
  await waitFinished(cdp, hit.runId);
  const hitTrans = await transitionsBy(cdp);
  const hitB = await statsOf(cdp, ids.b);
  const skipLabel = await cdp.eval(
    `return document.querySelector('[data-testid="node-skip-${ids.b}"]')?.textContent ?? null;`,
  );
  report.ok(
    '再单击 b：命中缓存（节点上显示「已缓存」），没有任何节点进入 running',
    hit.status === 'ok' &&
      hitB?.state === 'skipped' &&
      hitB.cached &&
      skipLabel === '已缓存' &&
      !Object.values(hitTrans).some((l) => l.includes('running')),
    JSON.stringify({ status: hit.status, hitB, skipLabel, hitTrans }),
  );

  const forced = await runAndWait(cdp, () => click(cdp, bAt, { shift: true }));
  await waitFinished(cdp, forced.runId);
  const fTrans = await transitionsBy(cdp);
  const fStarted = await startedOf(cdp, forced.runId);
  const fA = await statsOf(cdp, ids.a);
  const fB = await statsOf(cdp, ids.b);
  const selected = await cdp.eval(
    `return [...window.__lyflow.stores.ui.getState().selectedNodes];`,
  );
  report.ok(
    'Shift+单击 b：force=[b]，只有 b 真跑、a 命中缓存，节点没有被加进选区',
    forced.status === 'ok' &&
      fStarted &&
      JSON.stringify(fStarted.force) === JSON.stringify([ids.b]) &&
      fB?.state === 'done' &&
      !fB.cached &&
      (fTrans[ids.b] ?? []).includes('running') &&
      fA?.cached === true &&
      !(fTrans[ids.a] ?? []).includes('running') &&
      selected.length === 0,
    JSON.stringify({ status: forced.status, force: fStarted?.force, fA, fB, fTrans, selected }),
  );
}

// ------------------------------------ 置灰的按钮

async function suiteDisabledButton(cdp, report) {
  report.section(
    '单节点运行：本节点有校验错误时按钮置灰；按住它拖动、双击都不移动、不选中、不改名、不发起运行',
  );
  const ids = await smallChain(cdp);
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.b)}, 'leafSize', [0, 0.01, 0.01]); return true;`,
  );
  const invalid = await waitButton(cdp, ids.b, "(s) => s.state === 'disabled'", 5000);
  const bInvalid = await buttonOf(cdp, ids.b);
  const cButton = await buttonOf(cdp, ids.c);
  report.ok(
    'b 有校验错误：按钮置灰、title 说明原因；上游从没跑过的 c 按钮仍可点',
    invalid !== null && /校验错误/.test(bInvalid?.title ?? '') && cButton?.state !== 'disabled',
    JSON.stringify({ bInvalid, cButton }),
  );

  const bBefore = await positionOf(cdp, ids.b);
  const runIdBefore = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);
  const from = await centerOf(cdp, btnSel(ids.b));
  const common = { button: 'left', buttons: 1, clickCount: 1 };
  await moveMouse(cdp, from);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: from.x,
    y: from.y,
    ...common,
  });
  for (let i = 1; i <= 8; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x + i * 8,
      y: from.y + i * 3,
      ...common,
    });
    // 真鼠标的拖动节奏：每步隔约一帧
    await sleep(16);
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: from.x + 64,
    y: from.y + 24,
    ...common,
    buttons: 0,
  });
  await nextFrames(cdp);
  const dragged = await positionOf(cdp, ids.b);
  await click(cdp, await centerOf(cdp, btnSel(ids.b)), { clickCount: 2 });
  // 反向断言：双击置灰的按钮后 300 ms 内不该发起运行、也不该进入改名
  await sleep(300);
  const dbl = await cdp.eval(`
    return { renaming: !!document.querySelector('[data-testid^="node-rename-"]'),
             selected: [...window.__lyflow.stores.ui.getState().selectedNodes],
             runId: window.__lyflow.stores.execution.getState().runId };
  `);
  report.ok(
    '按住置灰的按钮拖动、再双击：节点没动、没被选中、没进入改名，也没有发起运行',
    JSON.stringify(dragged) === JSON.stringify(bBefore) &&
      !dbl.renaming &&
      !dbl.selected.includes(ids.b) &&
      dbl.runId === runIdBefore,
    JSON.stringify({ bBefore, dragged, dbl, runIdBefore }),
  );
  await cdp.eval(`window.__lyflow.stores.graph.getState().undo(); return true;`);
}

// ------------------------------- 仅此节点（isolate）的兜底

async function suiteIsolateOnly(cdp, report) {
  report.section(
    '单节点运行：「仅此节点」—— 上游过时时置灰写明缺谁；绕过预判 → upstream_not_ready toast、零 running',
  );
  await installRecorder(cdp);
  const ids = await smallChain(cdp);
  const full = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(full.status === 'ok', '全图运行 ok', full.status);

  // 要的是「a 改过、还没重跑」：关着自动运行改（开着的话改完就自动补跑了 a），这一组结束放回去
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(false); return true;`);
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.a)}, 'pointCount', 23456); return true;`,
  );
  await replan(cdp);
  const only = await openMenu(cdp, ids.b);
  report.ok(
    '右键「仅此节点」置灰，data-run-reason 含 a，title 写明缺谁',
    only?.disabled === true &&
      String(only.reason).split(',').includes(ids.a) &&
      /还没有可用结果/.test(only.title ?? ''),
    JSON.stringify(only),
  );
  await closeMenu(cdp);

  // 绕过预判：直接让 core 跑 isolate，由它兜底
  const run = await runAndWait(cdp, () =>
    cdp.eval(`await window.__lyflow.run({ isolate: [${lit(ids.b)}] }); return true;`),
  );
  const toast = await cdp.eval(`
    const t = document.querySelector('[data-testid="toast"]');
    return t ? { text: t.textContent, warn: t.classList.contains('warn') } : null;
  `);
  await waitFinished(cdp, run.runId);
  const finished = await finishedOf(cdp, run.runId);
  const trans = await transitionsBy(cdp);
  report.ok(
    '绕过预判的 isolate 运行以 error 收场：诊断指向 a（upstream_not_ready），warn 级 toast 写明「上游 … 还没有可用结果」，没有任何节点进入 running',
    run.status === 'error' &&
      finished?.error?.code === 'upstream_not_ready' &&
      finished.diagnostics?.some((d) => d.nodeId === ids.a && d.code === 'upstream_not_ready') &&
      toast?.warn &&
      /还没有可用结果/.test(toast.text) &&
      toast.text.includes(ids.a) &&
      !Object.values(trans).some((list) => list.includes('running')),
    JSON.stringify({
      status: run.status,
      error: finished?.error,
      diagnostics: finished?.diagnostics,
      toast,
      trans,
    }),
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(true); return true;`);
}

// ------------------------------------------------- 运行中停止与抢占

async function suiteStopAndPreempt(cdp, report) {
  report.section(
    '单节点运行：Shift+单击发起的运行中按钮 running、点它取消；全图运行里 running 的节点上点按钮是抢占，不是停止',
  );
  await installRecorder(cdp);
  // 下面「看到 running 再真鼠标点一下」要 slow 跑够 300 ms。机器与引擎快慢不一，
  // 先按默认点数跑一遍，不够慢就按实测耗时线性放大点数（目标取两倍余量），最多到 gen.synthetic 的上限
  const floorMs = 300;
  const maxPoints = await cdp.eval(`
    return window.__lyflow.stores.manifest.getState().operatorsById.get('gen.synthetic')
      ?.params.find((p) => p.name === 'pointCount')?.max ?? null;
  `);
  let points = 3_000_000;
  let ids = await slowPair(cdp, points);
  let full = await runAndWait(cdp, () => pressF5(cdp));
  let slowMs = full.nodes[ids.slow]?.durationMs ?? 0;
  for (
    let tries = 0;
    tries < 3 && full.status === 'ok' && slowMs < floorMs * 2 && maxPoints && points < maxPoints;
    tries += 1
  ) {
    points = Math.min(maxPoints, Math.ceil((points * floorMs * 2.2) / Math.max(slowMs, 1)));
    ids = await slowPair(cdp, points);
    full = await runAndWait(cdp, () => pressF5(cdp));
    slowMs = full.nodes[ids.slow]?.durationMs ?? 0;
  }
  mustOk(
    full.status === 'ok' && slowMs >= floorMs,
    `全图运行 ok，slow 节点够慢（${points} 点，${Math.round(slowMs)} ms ≥ ${floorMs}）`,
    { status: full.status, points, maxPoints, slow: full.nodes[ids.slow] },
  );

  // 自己发起的那次：running + ■，再点一下 = 停止。全图刚跑过，单击只会命中缓存，所以用 Shift 强制真跑
  const before = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);
  await click(cdp, await centerOf(cdp, btnSel(ids.slow)), { shift: true });
  const running = await waitButton(cdp, ids.slow, "(s) => s.state === 'running' && s.own === '1'");
  const title = (await buttonOf(cdp, ids.slow))?.title;
  const stopAt = await cdp.eval(`
    const s = window.__lyflow.stores.execution.getState();
    return { runId: s.runId, status: s.runStatus, targets: s.targets,
             stop: !!document.querySelector(${lit(btnSel(ids.slow) + ' .lyflow-node-run__stop')}) };
  `);
  report.ok(
    '点了之后按钮 running、带 ■（data-run-own=1）、title 是「停止」，跑的是按钮发起的 targets=[slow] 那一次',
    running !== null &&
      title === '停止' &&
      stopAt.runId !== before &&
      stopAt.status === 'running' &&
      JSON.stringify(stopAt.targets) === JSON.stringify([ids.slow]) &&
      stopAt.stop,
    JSON.stringify({ running, title, stopAt }),
  );
  await click(cdp, await centerOf(cdp, btnSel(ids.slow)));
  await waitRunEnd(cdp, '停止后运行结束');
  const stopped = await cdp.eval(`
    const s = window.__lyflow.stores.execution.getState();
    return { runId: s.runId, status: s.runStatus };
  `);
  report.ok(
    '再点一下：这次运行被取消（cancelled），没有发起新的',
    stopped.runId === stopAt.runId && stopped.status === 'cancelled',
    JSON.stringify(stopped),
  );

  // 抢占：换个 seed 让全图真跑，等 slow 在全图运行里 running，点它的按钮
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', ${(Date.now() % 7919) + 13}); return true;`,
  );
  await cdp.eval(`window.__lyflow.clearTransitions(); return true;`);
  await pressF5(cdp);
  const inFull = await waitButton(cdp, ids.slow, "(s) => s.state === 'running'", 60_000);
  const fullRun = await cdp.eval(
    `const s = window.__lyflow.stores.execution.getState(); return { runId: s.runId, targets: s.targets };`,
  );
  await click(cdp, await centerOf(cdp, btnSel(ids.slow)));
  const preempt = await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId !== ${lit(fullRun.runId)} && s.targets.length === 1 ? { runId: s.runId, targets: s.targets } : null; })()`,
    { timeoutMs: 30_000, what: '抢占后的智能运行开始' },
  );
  await waitRunEnd(cdp, '抢占后的运行结束');
  // 抢占不等被抢占的那个退出，它的 run_finished(cancelled) 晚于新 runId 到达、按 runId 分流成孤儿，不进 store —— 看录下来的事件流
  const end = await cdp.eval(`
    const s = window.__lyflow.stores.execution.getState();
    const fin = window.__lyNodeRun.events.find((e) => e.kind === 'run_finished' && e.runId === ${lit(fullRun.runId)});
    return { runId: s.runId, status: s.runStatus, preempted: fin?.status ?? null };
  `);
  report.ok(
    '全图运行里 running 的 slow（按钮无 ■）上点按钮：发起新的智能运行 targets=[slow] 并跑完（ok），被抢占的全图运行以 cancelled 收场',
    inFull !== null &&
      inFull.own === null &&
      fullRun.targets.length === 0 &&
      JSON.stringify(preempt.targets) === JSON.stringify([ids.slow]) &&
      end.preempted === 'cancelled' &&
      end.runId === preempt.runId &&
      end.status === 'ok',
    JSON.stringify({ inFull, fullRun, preempt, end }),
  );
}

// ---------------------------- 抢占一个停不下来的运行（ADR-0027）

async function suitePreemptStalled(cdp, report) {
  const present = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.has('test.stall');`,
  );
  mustOk(
    present === true,
    'manifest 里有 test.stall（harness 设了 LYFLOW_TEST_OPS=1）',
    String(present),
  );
  report.section(
    '抢占不阻塞（ADR-0027）：运行卡在一个停不下来的算子里时再发起运行，run_graph 与紧随的 IPC 立即返回；' +
      '中间的请求被顶掉、从没开跑，最后一个在被抢占的那个退出之后跑完',
  );
  await newDoc(cdp);
  await installRecorder(cdp);
  const ids = await buildGraph(cdp, [{ key: 'stall', op: 'test.stall', params: { ms: 2500 } }], []);
  await cdp.eval(`window.__lyflow.clearTransitions(); void window.__lyflow.run({}); return true;`);
  await cdp.waitFor(
    `window.__lyflow.snapshot().run.nodes[${lit(ids.stall)}]?.state === 'running'`,
    { timeoutMs: 30_000, what: 'test.stall 进入 running' },
  );
  const first = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);

  // 连发三次运行，每次之后紧跟一个最轻的 IPC：run_graph 若在主线程上等被抢占的那个退出，两者都会卡到它算完
  const sent = await cdp.eval(`
    const inv = window.__TAURI_INTERNALS__.invoke;
    const rows = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      await window.__lyflow.run({});
      const run = performance.now() - t0;
      const t1 = performance.now();
      await inv('get_core_info');
      rows.push({ runId: window.__lyflow.stores.execution.getState().runId,
                  runMs: Math.round(run), ipcMs: Math.round(performance.now() - t1) });
    }
    return rows;
  `);
  const slowest = Math.max(...sent.flatMap((r) => [r.runMs, r.ipcMs]));

  const last = sent.at(-1).runId;
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId === ${lit(last)} && s.runStatus !== 'running' ? s.runStatus : null; })()`,
    { timeoutMs: 30_000, what: '最后一次请求跑完' },
  );
  const seen = await cdp.eval(`
    const ev = window.__lyNodeRun.events;
    const status = (id) => ev.find((e) => e.kind === 'run_finished' && e.runId === id)?.status ?? null;
    const started = (id) => ev.some((e) => e.kind === 'run_started' && e.runId === id);
    return { first: status(${lit(first)}), last: status(${lit(last)}),
             middleStarted: ${lit(sent.slice(0, -1).map((r) => r.runId))}.filter(started) };
  `);
  report.ok(
    `抢占卡住的运行：三次 run_graph 与紧随的 IPC 最慢 ${slowest} ms（≤ 300）；被抢占的那个以 cancelled 收场，被顶掉的两次从没开跑，最后一次跑完（ok）`,
    slowest <= 300 &&
      seen.first === 'cancelled' &&
      seen.middleStarted.length === 0 &&
      seen.last === 'ok',
    JSON.stringify({ sent, seen }),
  );

  // 工具栏：人发起的运行在跑时运行按钮变「重跑」；按 Esc 取消之后取消按钮进入「取消中」并变灰；
  // 取消中点「重跑」：同样的范围再来一次，取消按钮当场回到可点的「取消」。
  // 取消按钮是图标按钮，状态看 data-mode / data-cancelling / aria-label，不看文字
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.stall)}, 'ms', 2000); return true;`,
  );
  await cdp.eval(`document.activeElement?.blur(); return true;`);
  await pressF5(cdp);
  await cdp.waitFor(
    `window.__lyflow.snapshot().run.nodes[${lit(ids.stall)}]?.state === 'running'`,
    { timeoutMs: 30_000, what: 'test.stall 又进了 running' },
  );
  const r1 = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);
  const bar = () =>
    cdp.eval(`
    const run = document.querySelector('[data-testid="run-button"]');
    const cancel = document.querySelector('[data-testid="cancel-button"]');
    return { run: run.getAttribute('data-mode'), runDisabled: run.disabled,
             cancel: cancel.getAttribute('aria-label'), cancelling: cancel.getAttribute('data-cancelling') === '1',
             cancelDisabled: cancel.disabled, status: window.__lyflow.stores.execution.getState().runStatus };
  `);
  const running = await bar();
  await pressEscape(cdp);
  await cdp
    .waitFor(`document.querySelector('[data-testid="cancel-button"]')?.disabled === true`, {
      timeoutMs: 5000,
      what: '按 Esc 后取消按钮变灰',
    })
    .catch(() => {});
  const cancelling = await bar();
  await click(cdp, await centerOf(cdp, '[data-testid="run-button"]'));
  await cdp.waitFor(`window.__lyflow.stores.execution.getState().runId !== ${lit(r1)}`, {
    timeoutMs: 10_000,
    what: '重跑发起',
  });
  const afterRerun = await bar();
  const r2 = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState(); return s.runId === ${lit(r2)} && s.runStatus !== 'running'; })()`,
    { timeoutMs: 30_000, what: '重跑跑完' },
  );
  const done = await bar();
  const fin = await cdp.eval(`
    const ev = window.__lyNodeRun.events;
    const status = (id) => ev.find((e) => e.kind === 'run_finished' && e.runId === id)?.status ?? null;
    return { r1: status(${lit(r1)}), r2: status(${lit(r2)}) };
  `);
  report.ok(
    '运行中按 Esc：取消按钮进入「取消中」并变灰；取消中点「重跑」：取消当场回到可点，被停的那次 cancelled、重跑的跑完，之后回到「运行」、取消变灰',
    running.run === 'rerun' &&
      !running.runDisabled &&
      running.cancel === '取消' &&
      !running.cancelDisabled &&
      cancelling.cancel === '取消中' &&
      cancelling.cancelling &&
      cancelling.cancelDisabled &&
      cancelling.status === 'running' &&
      afterRerun.cancel === '取消' &&
      !afterRerun.cancelling &&
      !afterRerun.cancelDisabled &&
      fin.r1 === 'cancelled' &&
      fin.r2 === 'ok' &&
      done.run === 'run' &&
      done.cancelDisabled,
    JSON.stringify({ running, cancelling, afterRerun, fin, done }),
  );
}

/** 维护窗口（ADR-0027）：重扫库目录要等在算的那个退出（它握着算子描述），但不能在主线程上等；
 *  期间来的 run_graph 要排队，不能赶上注册表重建。 */
async function suiteLibraryRescanStalled(cdp, report) {
  report.section(
    '维护窗口（ADR-0027）：运行卡在停不下来的算子里时重扫库目录，主线程不卡；期间发起的运行排队，' +
      '被停掉的那个退出、重扫完才开跑',
  );
  await newDoc(cdp);
  await installRecorder(cdp);
  const ids = await buildGraph(cdp, [{ key: 'stall', op: 'test.stall', params: { ms: 2500 } }], []);
  await cdp.eval(`void window.__lyflow.run({}); return true;`);
  await cdp.waitFor(
    `window.__lyflow.snapshot().run.nodes[${lit(ids.stall)}]?.state === 'running'`,
    { timeoutMs: 30_000, what: 'test.stall 进入 running' },
  );
  const first = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);

  const got = await cdp.eval(`
    const inv = window.__TAURI_INTERNALS__.invoke;
    const t0 = performance.now();
    const refresh = inv('refresh_library').then(
      (r) => ({ ms: Math.round(performance.now() - t0), operators: r?.manifest?.operators?.length ?? 0 }),
      (e) => ({ error: String(e) }));
    await new Promise((r) => setTimeout(r, 30));
    const t1 = performance.now();
    await inv('get_core_info');
    const probeMs = Math.round(performance.now() - t1);
    const t2 = performance.now();
    await window.__lyflow.run({});
    const runMs = Math.round(performance.now() - t2);
    return { probeMs, runMs, queued: window.__lyflow.stores.execution.getState().runId, refresh: await refresh };
  `);
  report.ok(
    `重扫期间最轻的 IPC ${got.probeMs} ms、发起一次运行 ${got.runMs} ms（都 ≤ 300）；重扫等被停掉的那个退出才完成（≥ 1 s），拿回新的 manifest`,
    got.probeMs <= 300 &&
      got.runMs <= 300 &&
      !got.refresh.error &&
      got.refresh.ms >= 1000 &&
      got.refresh.operators > 0,
    JSON.stringify(got),
  );

  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId === ${lit(got.queued)} && s.runStatus !== 'running' ? s.runStatus : null; })()`,
    { timeoutMs: 30_000, what: '排队的那次跑完' },
  );
  const order = await cdp.eval(`
    return window.__lyNodeRun.events
      .filter((e) => e.runId === ${lit(first)} || e.runId === ${lit(got.queued)})
      .map((e) => (e.runId === ${lit(first)} ? 'first' : 'queued') + ':' + e.kind + (e.status ? ':' + e.status : ''));
  `);
  report.eq(
    '被停掉的那个以 cancelled 收场之后，排队的那次才开跑、跑完（同一时刻最多一个在算）',
    order,
    [
      'first:run_started',
      'first:run_finished:cancelled',
      'queued:run_started',
      'queued:run_finished:ok',
    ],
  );
}

// ------------------------------------------------------ 右键菜单

async function openMenu(cdp, id) {
  return cdp.eval(`
    const el = document.querySelector('[data-testid="node-${id}"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await new Promise((r2) => setTimeout(r2, 150));
    const only = document.querySelector('[data-testid="ctx-run-node-only"]');
    return only ? { disabled: only.disabled, reason: only.getAttribute('data-run-reason'),
                    title: only.getAttribute('title') } : null;
  `);
}

const closeMenu = async (cdp) => {
  await cdp.eval(`document.querySelector('.react-flow__pane')?.click(); return true;`);
  await cdp.waitFor(`!document.querySelector('[data-testid="node-context-menu"]')`, {
    timeoutMs: 5000,
    what: '节点右键菜单关掉',
  });
};

async function suiteMenu(cdp, report) {
  report.section(
    '单节点运行：右键 —— 运行到此 = 单击、强制重算此节点 = Shift+单击、仅此节点（用现有上游）、清除此节点及下游的缓存',
  );
  await installRecorder(cdp);
  const ids = await smallChain(cdp);
  const full = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(full.status === 'ok', '全图运行 ok', full.status);
  await waitPlanCached(cdp, [ids.a, ids.b, ids.c], '全图运行后的计划：a、b、c 都命中缓存');

  await openMenu(cdp, ids.b);
  const runTo = await runAndWait(cdp, async () =>
    click(cdp, await centerOf(cdp, '[data-testid="run-to-node"]')),
  );
  const s1 = await startedOf(cdp, runTo.runId);
  const b1 = await statsOf(cdp, ids.b);
  report.ok(
    '「运行到此」：targets=[b]、不带 force、b 命中缓存（与单击一致）',
    s1 &&
      JSON.stringify(s1.targets) === JSON.stringify([ids.b]) &&
      s1.force.length === 0 &&
      s1.isolate.length === 0 &&
      b1?.cached === true,
    JSON.stringify({ s1: s1 && { targets: s1.targets, force: s1.force }, b1 }),
  );

  await openMenu(cdp, ids.b);
  const forced = await runAndWait(cdp, async () =>
    click(cdp, await centerOf(cdp, '[data-testid="ctx-force-node"]')),
  );
  const s2 = await startedOf(cdp, forced.runId);
  const a2 = await statsOf(cdp, ids.a);
  const b2 = await statsOf(cdp, ids.b);
  report.ok(
    '「强制重算此节点」：targets=[b]、force=[b]，b 真跑、a 命中缓存（与 Shift+单击一致）',
    s2 &&
      JSON.stringify(s2.force) === JSON.stringify([ids.b]) &&
      b2?.state === 'done' &&
      !b2.cached &&
      a2?.cached === true,
    JSON.stringify({ s2: s2 && { targets: s2.targets, force: s2.force }, a2, b2 }),
  );

  await waitFinished(cdp, forced.runId);
  await waitPlanCached(cdp, [ids.a, ids.b, ids.c], '强制重算后的计划：a、b、c 都命中缓存');
  const before = await statesOf(cdp, [ids.a, ids.c]);
  await openMenu(cdp, ids.b);
  const only = await runAndWait(cdp, async () =>
    click(cdp, await centerOf(cdp, '[data-testid="ctx-run-node-only"]')),
  );
  await waitFinished(cdp, only.runId);
  const s3 = await startedOf(cdp, only.runId);
  const trans = await transitionsBy(cdp);
  const afterOnly = await statesOf(cdp, [ids.a, ids.c]);
  report.ok(
    '「仅此节点」：isolate=[b]、运行 ok，只有 b 的显示变了，a、c 的状态与耗时不变',
    only.status === 'ok' &&
      s3 &&
      JSON.stringify(s3.isolate) === JSON.stringify([ids.b]) &&
      JSON.stringify(Object.keys(trans)) === JSON.stringify([ids.b]) &&
      JSON.stringify(afterOnly) === JSON.stringify(before),
    JSON.stringify({ isolate: s3?.isolate, trans, before, afterOnly }),
  );

  // 清除此节点及下游的缓存：给 core 的是节点，清完计划跟着变 —— b、c 要重算，a 还在
  await openMenu(cdp, ids.b);
  await click(cdp, await centerOf(cdp, '[data-testid="ctx-evict-node"]'));
  const cachedOf = `(id) => window.__lyflow.stores.cache.getState().plan.get(id)?.cached`;
  await cdp
    .waitFor(`(${cachedOf})(${lit(ids.b)}) === false`, { timeoutMs: 5000, what: 'b 的缓存被清掉' })
    .catch(() => {});
  const cached = await cdp.eval(`
    const c = ${cachedOf};
    return { a: c(${lit(ids.a)}), b: c(${lit(ids.b)}), c: c(${lit(ids.c)}) };
  `);
  report.eq('「清除此节点及下游的缓存」：b、c 不再命中缓存，上游 a 还在', cached, {
    a: true,
    b: false,
    c: false,
  });
}

export const nodeRunSuites = [
  suiteSmart,
  suiteDisabledButton,
  suiteIsolateOnly,
  suiteStopAndPreempt,
  suitePreemptStalled,
  suiteLibraryRescanStalled,
  suiteMenu,
];
