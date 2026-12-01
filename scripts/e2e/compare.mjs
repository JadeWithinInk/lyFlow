// 两节点输出并排对比（docs/compare-plan.md）。差异表每种类型的数值只在
// packages/editor/test/compare-diff.test.ts 里钉；这里只验真界面那一半：两栏、冻结、共用相机、右键与快捷键进入。
import { sleep } from './cdp.mjs';
import {
  buildGraph,
  centerOf,
  clickAt,
  clickUntilPicked,
  dragMouse,
  lit,
  mustOk,
  newDoc,
  pressCtrl,
  pressF5,
  runAndWait,
  select,
} from './page.mjs';

// 与 peek.mjs 同一张链：gen → pass → pick → fit → rr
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

async function clickTestId(cdp, testId) {
  const p = await centerOf(cdp, `[data-testid="${testId}"]`);
  mustOk(Boolean(p), `找得到按钮 ${testId}`);
  await clickAt(cdp, p);
}

/** 视图根上的对比标记、两栏、差异表，一次读全。 */
function readCompare(cdp) {
  return cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    if (!v) return null;
    const pane = (s) => {
      const el = v.querySelector('[data-testid="compare-pane-' + s + '"]');
      return el ? {
        view: el.getAttribute('data-view'),
        bounds: el.getAttribute('data-cloud-bounds'),
        run: el.getAttribute('data-run'),
      } : null;
    };
    const diff = v.querySelector('[data-testid="compare-diff"]');
    const rows = {};
    if (diff) {
      for (const tr of diff.querySelectorAll('tr[data-key]')) {
        rows[tr.getAttribute('data-key')] = { changed: tr.getAttribute('data-changed') };
      }
    }
    const canvas = v.querySelector('.lyflow-viewer__canvas');
    return {
      on: v.getAttribute('data-compare'),
      a: v.getAttribute('data-compare-a'),
      b: v.getAttribute('data-compare-b'),
      frozen: v.getAttribute('data-compare-frozen'),
      runB: v.getAttribute('data-compare-run-b'),
      cameraPos: canvas ? canvas.getAttribute('data-camera-pos') : null,
      canvases: v.querySelectorAll('canvas').length,
      paneA: pane('a'),
      paneB: pane('b'),
      diff: diff ? { rows } : null,
      runId: window.__lyflow.stores.execution.getState().runId,
    };
  `);
}

async function waitCompare(cdp, pred, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await readCompare(cdp);
    if (last && pred(last)) return last;
    await sleep(120);
  }
  mustOk(false, `等到${what}`, last);
  return last;
}

/** 选中一个节点，等预览真的切到它的点云（进入对比要拿它此刻的结果去冻结）。 */
async function selectAndWaitCloud(cdp, nodeId) {
  await select(cdp, nodeId);
  await cdp.waitFor(
    `(() => { const v = document.querySelector('.lyflow-viewer');
              return v && v.getAttribute('data-node') === ${lit(nodeId)} && v.getAttribute('data-view') === 'cloud'; })()`,
    { timeoutMs: 20_000, what: `预览切到 ${nodeId} 的点云` },
  );
}

async function prepare(cdp) {
  await newDoc(cdp);
  await cdp.eval(`
    window.__lyflow.stores.compare.getState().exit();
    window.__lyflow.stores.ui.getState().setPinnedNode(null);
    window.__lyflow.stores.ui.getState().setViewerMode("3d");
    return true;
  `);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '对比要看的这张图跑通了', JSON.stringify(run.nodes));
  return ids;
}

async function suiteCompareFreeze(cdp, report) {
  report.section('对比：进入即冻结 B，重跑只有 A 变，共用相机，按栏测量');
  const ids = await prepare(cdp);

  await selectAndWaitCloud(cdp, ids.gen);
  const button = await cdp.eval(`
    const b = document.querySelector('[data-testid="viewer-compare"]');
    const r = b.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { disabled: b.disabled, onTop: hit === b };
  `);
  mustOk(!button.disabled && button.onTop, '「对比」按钮可点、没被挤出栏外', button);
  await clickTestId(cdp, 'viewer-compare');
  const first = await waitCompare(
    cdp,
    (c) => c.on === '1' && c.paneA?.view === 'cloud' && c.paneB?.view === 'cloud' && c.diff,
    '两栏都画出点云',
  );
  report.ok(
    '点「对比」：两栏画出同一片点云，B 是 gen、冻在当前这次运行',
    first.b === ids.gen &&
      first.frozen === '1' &&
      first.runB === first.runId &&
      Boolean(first.paneA.bounds) &&
      first.paneA.bounds === first.paneB.bounds,
    JSON.stringify(first),
  );

  // 改参数重跑：A 跟着新运行，B 停在冻结的那一次（那次运行的索引此时已被后端回收，C3）
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'pointCount', 6000);
    return true;
  `);
  await runAndWait(cdp, () => pressF5(cdp));
  const after = await waitCompare(
    cdp,
    (c) => c.diff?.rows['cloud.points']?.changed === '1' && c.paneA?.view === 'cloud',
    '差异表里点数那一行标成不同',
  );
  report.ok(
    '重跑后 A 栏换到新一次运行，B 栏仍画冻结时那一次',
    after.paneA.run === after.runId &&
      after.runB === first.runId &&
      after.runId !== first.runId &&
      after.paneB.bounds === first.paneB.bounds,
    `A=${after.paneA.run} B=${after.runB} now=${after.runId} old=${first.runId} boundsB=${after.paneB.bounds}`,
  );

  // 共用相机：在 A 栏里真鼠标拖一下，两栏一起转 —— 只有一块画布、一台相机
  const box = await cdp.eval(`
    const r = document.querySelector('[data-testid="compare-pane-a"]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  `);
  const before = (await readCompare(cdp)).cameraPos;
  await dragMouse(cdp, box, { x: box.x + 60, y: box.y + 20 });
  await cdp
    .waitFor(
      `document.querySelector('.lyflow-viewer .lyflow-viewer__canvas')?.getAttribute('data-camera-pos') !== ${lit(before)}`,
      { what: '拖动之后相机位置变了', timeoutMs: 5_000 },
    )
    .catch(() => {});
  const dragged = await readCompare(cdp);
  report.ok(
    '在 A 栏拖动，相机动了；两栏共用一块画布',
    Boolean(before) && dragged.cameraPos !== before && dragged.canvases === 1,
    `${before} → ${dragged.cameraPos} canvases=${dragged.canvases}`,
  );

  // 测量与对比联动：点在哪一栏就吸附到那一栏的云
  await cdp.eval(`window.__lyflow.stores.ui.getState().setViewerMeasuring(true); return true;`);
  const count = () =>
    cdp.eval(
      `return Number(document.querySelector('.lyflow-viewer').getAttribute('data-measure'));`,
    );
  const paneCenter = (s) =>
    cdp.eval(`
    const r = document.querySelector('[data-testid="compare-pane-${s}"]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 12 + (r.height - 12) / 2) };
  `);
  const pa = await clickUntilPicked(cdp, await paneCenter('a'), async () => (await count()) === 1, {
    step: 8,
    tries: 60,
  });
  const pb = await clickUntilPicked(cdp, await paneCenter('b'), async () => (await count()) === 2, {
    step: 8,
    tries: 60,
  });
  mustOk(Boolean(pa && pb), 'A 栏、B 栏各点中了一个点', { pa, pb });
  report.eq(
    '对比时 A 栏、B 栏各点一次：两个点分别记成来自 A、B',
    await cdp.eval(
      `return document.querySelector('.lyflow-viewer').getAttribute('data-measure-panes');`,
    ),
    'A,B',
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().setViewerMeasuring(false); return true;`);
}

/** 真的在节点上弹出右键菜单（与 noderun.mjs 同一种派发）。 */
async function openNodeMenu(cdp, id) {
  const ok = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${id}"]');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await new Promise((r2) => setTimeout(r2, 150));
    return !!document.querySelector('[data-testid="node-context-menu"]');
  `);
  mustOk(ok, `节点 ${id} 的右键菜单弹出来了`);
}

async function suiteCompareEnter(cdp, report) {
  report.section('对比：右键设为基准进入、Ctrl+Shift+D 开关');
  const ids = await prepare(cdp);
  await selectAndWaitCloud(cdp, ids.gen);

  await openNodeMenu(cdp, ids.fit);
  await clickTestId(cdp, 'ctx-compare-b');
  const entered = await waitCompare(
    cdp,
    (c) => c.on === '1' && c.b === ids.fit,
    '右键把 fit 设为 B',
  );
  report.eq(
    '没在对比时右键「设为对比基准（B）」：进入，B = fit，跟随最新不冻结',
    [entered.on, entered.b, entered.frozen, entered.a],
    ['1', ids.fit, '0', ids.gen],
  );
  await cdp.eval(`window.__lyflow.stores.compare.getState().exit(); return true;`);
  await waitCompare(cdp, (c) => c.on === '0', '退出对比');

  // 参数面板开着、预览收起：快捷键进入时先把预览展开，否则进入了也看不见
  await selectAndWaitCloud(cdp, ids.gen);
  await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    ui.toggleParamPanel(true);
    ui.setPanelViewerOpen(false);
    document.activeElement?.blur?.();
    return true;
  `);
  await cdp.waitFor(
    `!!document.querySelector('[data-testid="pp-list"]') && !!document.querySelector('.lyflow__viewer.lyflow-is-collapsed')`,
    { what: '参数面板打开、预览收起', timeoutMs: 10_000 },
  );
  await pressCtrl(cdp, 'D', ['shift']);
  const byKey = await waitCompare(cdp, (c) => c.on === '1', 'Ctrl+Shift+D 进入对比');
  const viewerOpen = await cdp.eval(
    `return window.__lyflow.stores.ui.getState().paramPanel.viewerOpen;`,
  );
  await pressCtrl(cdp, 'D', ['shift']);
  const byKeyOff = await waitCompare(cdp, (c) => c.on === '0', '再按一次退出');
  report.ok(
    '面板开着、预览收起时按 Ctrl+Shift+D：预览展开、进入对比、B 冻结在 gen；再按一次退出',
    viewerOpen === true && byKey.b === ids.gen && byKey.frozen === '1' && byKeyOff.on === '0',
    JSON.stringify({ viewerOpen, byKey, off: byKeyOff.on }),
  );
  await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    ui.toggleParamPanel(false);
    ui.setPanelViewerOpen(false);
    ui.setViewerMode('3d');
    return true;
  `);
}

async function suiteCompareValues(cdp, report) {
  report.section('对比：两侧都只有值 —— 两张值表格并排');
  await newDoc(cdp);
  await cdp.eval(`window.__lyflow.stores.compare.getState().exit(); return true;`);
  const ids = await buildGraph(cdp, [{ key: 'pose', op: 'transform.make' }], []);
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', 'transform.make 跑通了', run.status);
  await select(cdp, ids.pose);
  await cdp.waitFor(
    `(() => { const v = document.querySelector('.lyflow-viewer');
              return v && v.getAttribute('data-node') === ${lit(ids.pose)} && v.getAttribute('data-view') === 'value'; })()`,
    { timeoutMs: 20_000, what: '预览切到 pose 的值表格' },
  );
  await cdp.eval(`window.__lyflow.stores.compare.getState().toggle(); return true;`);
  await waitCompare(cdp, (c) => c.on === '1' && c.frozen === '1', '进入对比并冻结');
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.pose)}, 'translation', [0.1, 0, 0]);
    return true;
  `);
  await runAndWait(cdp, () => pressF5(cdp));
  const after = await waitCompare(
    cdp,
    (c) => c.diff?.rows['transform.m']?.changed === '1',
    'Transform 那一行标成不同',
  );
  const panes = await cdp.eval(
    `return document.querySelectorAll('.lyflow-viewer [data-testid="viewer-values"]').length;`,
  );
  report.eq('两栏都是值表格', [after.paneA.view, after.paneB.view, panes], ['value', 'value', 2]);
  await cdp.eval(`window.__lyflow.stores.compare.getState().exit(); return true;`);
}

export const compareSuites = [suiteCompareFreeze, suiteCompareEnter, suiteCompareValues];
