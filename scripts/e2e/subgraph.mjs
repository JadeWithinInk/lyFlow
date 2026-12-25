// 子图、库算子、live preview、大图键盘导航的分组。CLI 没有界面，由 cargo test 覆盖。
// 与 run.mjs、editor-core.mjs 的分组共用一个 app 实例。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import { ROOT } from './harness.mjs';
import {
  buildGraph,
  centerOf,
  clickAt,
  dragMouse,
  inspectorShows,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  pressCtrl,
  pressEscape,
  pressF5,
  pressKey,
  replan,
  restoreClipboard,
  setViewport,
  runAndWait,
  select,
  settle,
  selectAndReadViewer,
  stubClipboard,
  answerPickPath,
  pickRequests,
} from './page.mjs';

/** 一条五节点直链：生成 → 裁剪 → 体素 → 去噪 → 直通。合成的对象是中间三个。 */
const CHAIN_NODES = [
  { key: 'gen', op: 'gen.synthetic', params: { pointCount: 60000, seed: 91 } },
  { key: 'crop', op: 'filter.crop_box' },
  { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
  { key: 'sor', op: 'filter.statistical_outlier', params: { meanK: 20 } },
  { key: 'tail', op: 'filter.passthrough', params: { min: -100, max: 100 } },
];
const CHAIN_EDGES = [
  { from: ['gen', 'cloud'], to: ['crop', 'cloud'] },
  { from: ['crop', 'cloud'], to: ['voxel', 'cloud'] },
  { from: ['voxel', 'cloud'], to: ['sor', 'cloud'] },
  { from: ['sor', 'cloud'], to: ['tail', 'cloud'] },
];

const snapshot = (cdp) => cdp.eval(`return window.__lyflow.snapshot();`);

/** 走 store 合成子图。右键菜单那条路在提升参数的分组里单独验。 */
async function compose(cdp, ids) {
  return cdp.eval(`
    const b = window.__lyflow;
    b.stores.ui.getState().setSelection(${lit(ids)}, []);
    return b.stores.graph.getState().composeSubgraph(${lit(ids)});
  `);
}

/** 双击节点**身体**进子图。标题那一片双击是改名，别打在那儿。 */
async function enterByDoubleClick(cdp, nodeId) {
  return cdp.eval(`
    const el = document.querySelector('[data-testid="node-${nodeId}"]');
    if (!el) return 'no-node';
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height * 0.75;
    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick']) {
      el.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, view: window,
        detail: type === 'dblclick' ? 2 : 1, clientX: x, clientY: y,
      }));
    }
    await new Promise((done) => setTimeout(done, 250));
    return window.__lyflow.stores.ui.getState().path.length;
  `);
}

// -------------------------------------------------------- 合成与展开

async function composeChecks(cdp, report) {
  report.section('子图：右键选链、合成之后跑通、子图节点显示聚合状态');

  await cdp.eval(`await window.__lyflow.transport.clearCache(); return true;`);
  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);

  // 右键「选中上游 / 选中下游」：沿连线把整条链选上（合成、静音、整理之前先这样圈出来）
  const selectVia = (nodeId, item) =>
    cdp.eval(`
    const u = window.__lyflow.stores.ui.getState();
    u.setSelection([], []);
    const el = document.querySelector('[data-testid="node-${nodeId}"]');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
    await new Promise((d) => setTimeout(d, 150));
    const btn = document.querySelector('[data-testid="${item}"]');
    if (!btn) return 'no-menu-item';
    btn.click();
    await new Promise((d) => setTimeout(d, 150));
    return [...window.__lyflow.stores.ui.getState().selectedNodes].sort();
  `);
  const upstream = await selectVia(ids.voxel, 'ctx-select-upstream');
  const downstream = await selectVia(ids.sor, 'ctx-select-downstream');
  // 右键「对准选中的节点」（与 F 同一档）：菜单里有这一项、标着 F；点了菜单收起，选中的那段（上一步选的 sor 与 tail）
  // 落到画布中间
  const fit = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${ids.sor}"]');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    await new Promise((d) => setTimeout(d, 150));
    const btn = document.querySelector('[data-testid="ctx-fit-selection"]');
    if (!btn) return null;
    const key = btn.querySelector('kbd')?.textContent ?? '';
    btn.click();
    await new Promise((d) => setTimeout(d, 600));
    const pane = document.querySelector('.react-flow__pane').getBoundingClientRect();
    const a = document.querySelector('[data-testid="node-${ids.sor}"]').getBoundingClientRect();
    const b = document.querySelector('[data-testid="node-${ids.tail}"]').getBoundingClientRect();
    const mid = (Math.min(a.left, b.left) + Math.max(a.right, b.right)) / 2;
    return { key, menuClosed: !document.querySelector('[data-testid="ctx-fit-selection"]'),
             dx: Math.round(mid - (pane.left + pane.width / 2)) };
  `);
  report.ok(
    '右键「选中上游 / 选中下游」沿连线选上整段；「对准选中的节点」（标着 F）点了菜单收起、视图对准它',
    JSON.stringify(upstream) === JSON.stringify([ids.gen, ids.crop, ids.voxel].sort()) &&
      JSON.stringify(downstream) === JSON.stringify([ids.sor, ids.tail].sort()) &&
      fit?.key === 'F' &&
      fit.menuClosed &&
      Math.abs(fit.dx) < 60,
    JSON.stringify({ upstream, downstream, fit }),
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().setSelection([], []); return true;`);

  const composed = await compose(cdp, [ids.crop, ids.voxel, ids.sor]);
  mustOk(Boolean(composed?.nodeId), 'composeSubgraph 返回了新节点', JSON.stringify(composed));

  const run = await runAndWait(cdp, () => pressF5(cdp));
  const dom = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${composed.nodeId}"]');
    return el ? {
      state: el.getAttribute('data-node-state'),
      subgraph: el.getAttribute('data-subgraph'),
      badge: !!document.querySelector('[data-testid="node-subbadge-${composed.nodeId}"]'),
      children: document.querySelector('[data-testid="node-children-${composed.nodeId}"]')?.textContent ?? null,
    } : null;
  `);
  report.ok(
    '合成之后跑通，画布上的子图节点带子图角标、状态聚合成一个、角标写着内部进度 3/3',
    run.status === 'ok' &&
      dom?.badge === true &&
      dom.subgraph === composed.subgraphId &&
      ['done', 'skipped'].includes(dom.state ?? '') &&
      dom.children === '3/3',
    JSON.stringify({ status: run.status, dom }),
  );

  return { ids, composed };
}

// ------------------------------------------------------ 进入 / 退出

async function suiteNavigate(cdp, report, fixture) {
  report.section('子图导航：双击进入、面包屑、Esc 退出');

  const { ids, composed } = fixture;
  const depth = await enterByDoubleClick(cdp, composed.nodeId);
  const rendered = await cdp.eval(`
    return [...document.querySelectorAll('[data-testid^="node-n_"]')]
      .map((el) => el.getAttribute('data-testid').slice(5));
  `);
  const crumb = await cdp.eval(
    `return document.querySelector('[data-testid="breadcrumb"]')?.getAttribute('data-depth') ?? null;`,
  );
  const innerState = await cdp.eval(
    `return document.querySelector('[data-testid="node-${ids.voxel}"]')?.getAttribute('data-node-state') ?? null;`,
  );
  const view = await selectAndReadViewer(cdp, ids.voxel);
  report.ok(
    '双击子图节点进去：面包屑深度 1，画布上只画三个内部节点、带各自的执行状态，选中体素 3D 视图画出点云',
    depth === 1 &&
      crumb === '1' &&
      rendered.length === 3 &&
      rendered.includes(ids.voxel) &&
      ['done', 'skipped'].includes(innerState ?? '') &&
      view.count > 0,
    JSON.stringify({ depth, crumb, rendered, innerState, view }),
  );

  await pressEscape(cdp);
  const escOut = await settle(
    cdp,
    `window.__lyflow.stores.ui.getState().path.length === 0
      && !!document.querySelector('[data-testid="node-${composed.nodeId}"]')`,
    'Esc 退回顶层、子图节点画回画布',
  );

  // 面包屑那条路也要能用
  await enterByDoubleClick(cdp, composed.nodeId);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="breadcrumb-root"]'));
  await settle(
    cdp,
    `(() => { const u = window.__lyflow.stores.ui.getState();
      return u.path.length === 0 && u.selectedNodes.has(${lit(composed.nodeId)})
        && !!document.querySelector('[data-testid="node-${composed.nodeId}"]'); })()`,
    '点面包屑退回顶层、选中子图节点',
  );
  const viaCrumb = await snapshot(cdp);
  report.ok(
    'Esc 退回顶层；点面包屑的「顶层」也能退出，选中刚出来的子图节点',
    escOut &&
      viaCrumb.path.length === 0 &&
      JSON.stringify(viaCrumb.selected) === JSON.stringify([composed.nodeId]),
    JSON.stringify({ escOut, path: viaCrumb.path, selected: viaCrumb.selected }),
  );
}

// ------------------------------------------------------- 提升参数

async function suitePromote(cdp, report, fixture) {
  report.section('提升参数：内参变只读、外层可编辑，改外参之后跑通');

  const { ids, composed } = fixture;
  await enterByDoubleClick(cdp, composed.nodeId);
  await select(cdp, ids.voxel);
  await settle(
    cdp,
    `${inspectorShows(`${composed.nodeId}/${ids.voxel}`)}
      && !!document.querySelector('[data-testid="param-leafSize"]')`,
    '检查器换到子图里的体素',
  );

  // 走真实的参数右键菜单
  const promoted = await cdp.eval(`
    const row = document.querySelector('[data-testid="param-leafSize"]');
    if (!row) return 'no-row';
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10,
    }));
    await new Promise((done) => setTimeout(done, 120));
    const btn = document.querySelector('[data-testid="param-menu-promote"]');
    if (!btn) return 'no-promote';
    btn.click();
    await new Promise((done) => setTimeout(done, 150));
    return window.__lyflow.snapshot().subgraphs[${lit(composed.subgraphId)}].params;
  `);
  const readOnly = await cdp.eval(`
    const row = document.querySelector('[data-testid="param-leafSize"]');
    const input = row.querySelector('input');
    return { promotedAs: row.getAttribute('data-promoted'), disabled: input?.disabled ?? null };
  `);

  await pressEscape(cdp);
  await settle(cdp, `window.__lyflow.stores.ui.getState().path.length === 0`, 'Esc 退回顶层');

  await select(cdp, composed.nodeId);
  await settle(
    cdp,
    `${inspectorShows(composed.nodeId)} && !!document.querySelector('[data-testid="param-leafSize"]')`,
    '检查器换到子图节点、表单上有提升的参数',
  );
  const outerForm = await cdp.eval(`
    const row = document.querySelector('[data-testid="param-leafSize"]');
    return { exists: !!row, disabled: row?.querySelector('input')?.disabled ?? null };
  `);
  report.ok(
    '参数右键「提升」：内参标注来源并变只读，外层子图节点的表单上有它、可编辑',
    Array.isArray(promoted) &&
      promoted.length === 1 &&
      promoted[0].name === 'leafSize' &&
      readOnly.promotedAs === 'leafSize' &&
      readOnly.disabled === true &&
      outerForm.exists &&
      outerForm.disabled === false,
    JSON.stringify({ promoted, readOnly, outerForm }),
  );

  await cdp.eval(`
    window.__lyflow.stores.graph.getState()
      .setParam(${lit(composed.nodeId)}, 'leafSize', [0.05, 0.05, 0.05]);
    return true;
  `);
  const run = await runAndWait(cdp, () => pressF5(cdp));
  report.ok(
    '改外层的提升参数之后跑通，子图里的体素重算了',
    run.status === 'ok' && run.nodes[`${composed.nodeId}/${ids.voxel}`]?.state === 'done',
    JSON.stringify(run.nodes),
  );
}

// --------------------------------------------------------------- 嵌套

async function suiteNested(cdp, report) {
  report.section('子图嵌套两层：日志定位、剪贴板、层内快捷键、Esc 焦点、查找节点');

  await cdp.eval(`await window.__lyflow.transport.clearCache(); return true;`);
  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES.slice(0, 4), CHAIN_EDGES.slice(0, 3));

  const inner = await compose(cdp, [ids.voxel, ids.sor]);
  const outer = await compose(cdp, [ids.crop, inner.nodeId]);
  mustOk(
    Boolean(inner?.nodeId && outer?.nodeId),
    '两层都合成出来了',
    JSON.stringify({ inner, outer }),
  );

  const nested = `${outer.nodeId}/${inner.nodeId}/${ids.voxel}`;

  await runAndWait(cdp, () => pressF5(cdp));

  // 日志页（日志只留最近一次运行的，所以接在真算了一遍的这次后面）：两层子图里的 sor 写的那条日志，节点写名字（带它在哪两层），按内容筛得出来，点它打开到那一层
  const sorPath = `${outer.nodeId}/${inner.nodeId}/${ids.sor}`;
  await cdp.eval(`window.__lyflow.stores.ui.getState().toggleDrawer('log'); return true;`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="drawer-log-filter"]')`, {
    timeoutMs: 5000,
    what: '日志页的筛选框',
  });
  await cdp.eval(`
    const input = document.querySelector('[data-testid="drawer-log-filter"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '离群点');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  `);
  await nextFrames(cdp);
  const logRow = await cdp.eval(`
    const rows = [...document.querySelectorAll('[data-testid="drawer-logs"] .lyflow-drawer__log')];
    const hit = rows.find((r) => r.querySelector('.lyflow-drawer__log-node')?.title === ${lit(sorPath)});
    return { rows: rows.length, name: hit?.querySelector('.lyflow-drawer__log-node')?.textContent ?? null,
             text: hit?.querySelector('.lyflow-drawer__log-text')?.textContent ?? null };
  `);
  await cdp.eval(`
    const rows = [...document.querySelectorAll('[data-testid="drawer-logs"] .lyflow-drawer__log-node')];
    rows.find((b) => b.title === ${lit(sorPath)})?.click();
    return true;
  `);
  // 打开到那一层之后画布要平移（延时 60 ms 再播 240 ms），后面要在画布上真点 sor：等它停下
  await sleep(300);
  const openedAt = await cdp.eval(`
    const s = window.__lyflow.stores.ui.getState();
    return { path: s.path.map((p) => p.nodeId), selected: [...s.selectedNodes] };
  `);
  report.ok(
    '日志按内容筛出 sor 那条（节点写带层级的名字），点节点名打开到它所在的那一层、选中它',
    logRow.rows >= 1 &&
      (logRow.name ?? '').split(' › ').length === 3 &&
      /离群点/.test(logRow.text ?? '') &&
      JSON.stringify(openedAt) ===
        JSON.stringify({ path: [outer.nodeId, inner.nodeId], selected: [ids.sor] }),
    JSON.stringify({ logRow, openedAt }),
  );
  // 在日志里点一下、选上那一行字，再按 Ctrl+C / Ctrl+X：归浏览器（复制的是那段文字），
  // 选中的节点不进剪贴板、也不被剪掉。测试自己的 copy / cut 监听取消默认动作，不动用户的剪贴板
  await stubClipboard(cdp);
  await cdp.eval(`
    [...document.querySelectorAll('[data-testid="drawer-logs"] .lyflow-drawer__log')]
      .find((r) => r.querySelector('.lyflow-drawer__log-node')?.title === ${lit(sorPath)})
      ?.querySelector('.lyflow-drawer__log-text')?.setAttribute('data-ly-probe', '');
    return true;
  `);
  const logText = await centerOf(cdp, '[data-ly-probe]');
  mustOk(logText != null, '日志里那一行的文字', logText);
  await clickAt(cdp, logText);
  const levelCount = () => cdp.eval(`return window.__lyflow.snapshot().level.nodes.length;`);
  const textCopyBefore = {
    nodes: await levelCount(),
    app: await cdp.eval(`return JSON.stringify(window.__lyflow.stores.ui.getState().clipboard);`),
  };
  await cdp.eval(`
    const t = document.querySelector('[data-ly-probe]');
    const range = document.createRange();
    range.selectNodeContents(t);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    window.__lyCopyEvents = [];
    window.__lyOnCopy = (e) => { window.__lyCopyEvents.push(e.type + ':' + getSelection().toString()); e.preventDefault(); };
    document.addEventListener('copy', window.__lyOnCopy);
    document.addEventListener('cut', window.__lyOnCopy);
    return true;
  `);
  await pressCtrl(cdp, 'c');
  await settle(cdp, `window.__lyCopyEvents.length >= 1`, '浏览器发了 copy 事件');
  await pressCtrl(cdp, 'x');
  await settle(cdp, `window.__lyCopyEvents.length >= 2`, '浏览器发了 cut 事件');
  const textCopy = await cdp.eval(`
    document.removeEventListener('copy', window.__lyOnCopy);
    document.removeEventListener('cut', window.__lyOnCopy);
    getSelection().removeAllRanges();
    document.querySelector('[data-ly-probe]')?.removeAttribute('data-ly-probe');
    return { events: window.__lyCopyEvents, written: window.__lyClip,
             app: JSON.stringify(window.__lyflow.stores.ui.getState().clipboard) };
  `);
  const textCopyOk =
    textCopy.events.length === 2 &&
    /^copy:.*离群点/.test(textCopy.events[0]) &&
    textCopy.written === '' &&
    textCopy.app === textCopyBefore.app &&
    (await levelCount()) === textCopyBefore.nodes;
  // 再选上那段文字、然后在画布上点那个节点：点节点（拖也一样）不清掉旧的文字选区（点空白处才清），
  // 这时 Ctrl+C 要的是节点 —— 所以不能只看「页面上有没有选区」
  await cdp.eval(`
    const t = [...document.querySelectorAll('[data-testid="drawer-logs"] .lyflow-drawer__log')]
      .find((r) => r.querySelector('.lyflow-drawer__log-node')?.title === ${lit(sorPath)})?.querySelector('.lyflow-drawer__log-text');
    const range = document.createRange();
    range.selectNodeContents(t);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    return true;
  `);
  const sorOnCanvas = await centerOf(cdp, `[data-testid="node-${ids.sor}"]`);
  mustOk(sorOnCanvas != null, '画布上的 sor 节点', sorOnCanvas);
  await clickAt(cdp, sorOnCanvas);
  await pressCtrl(cdp, 'c');
  await settle(cdp, `window.__lyClip !== ''`, '复制写进了剪贴板');
  const afterNodeClick = await cdp.eval(`
    const stale = getSelection().toString();
    getSelection().removeAllRanges();
    let ops = null;
    try { ops = JSON.parse(window.__lyClip).nodes.map((n) => n.op); } catch {}
    return { stale: /离群点/.test(stale), ops };
  `);
  await restoreClipboard(cdp);
  report.ok(
    '日志里选着文字时 Ctrl+C / Ctrl+X 归浏览器（节点没进剪贴板、没被剪掉）；文字还选着、但刚在画布上点了节点时 Ctrl+C 复制节点',
    textCopyOk &&
      afterNodeClick.stale &&
      JSON.stringify(afterNodeClick.ops) === JSON.stringify(['filter.statistical_outlier']),
    JSON.stringify({ ...textCopy, before: textCopyBefore, afterNodeClick }),
  );
  await cdp.eval(
    `const u = window.__lyflow.stores.ui.getState(); u.exitTo(0); u.toggleDrawer(); return true;`,
  );

  await enterByDoubleClick(cdp, outer.nodeId);
  mustOk((await enterByDoubleClick(cdp, inner.nodeId)) === 2, '双击进到第二层');
  // 子图里复制粘贴：复制的是这一层的节点（以前取的是顶层的 doc.nodes，在这里一个都拿不到）
  const levelOps = () =>
    cdp.eval(`return window.__lyflow.snapshot().level.nodes.map((id) =>
    window.__lyflow.stores.graph.getState().doc.subgraphs[${lit(inner.subgraphId)}].nodes.find((n) => n.id === id)?.op ?? null);`);
  const opsBefore = await levelOps();
  await stubClipboard(cdp);
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.voxel)}], []);
    return true;
  `);
  await pressCtrl(cdp, 'c');
  await settle(cdp, `window.__lyClip !== ''`, '复制写进了剪贴板');
  await pressCtrl(cdp, 'v');
  await settle(
    cdp,
    `window.__lyflow.snapshot().level.nodes.length > ${opsBefore.length}`,
    '粘贴出了新节点',
  );
  await restoreClipboard(cdp);
  const opsAfter = await levelOps();
  const pasted = opsAfter.length === opsBefore.length + 1;
  report.ok(
    '在第二层里复制粘贴：多出来的是这一层的那个体素节点',
    pasted &&
      opsAfter.filter((o) => o === 'filter.voxel_grid').length ===
        opsBefore.filter((o) => o === 'filter.voxel_grid').length + 1,
    JSON.stringify({ opsBefore, opsAfter }),
  );
  // 没粘上就别撤：撤掉的会是外面那次合成子图，后面几条全跟着错
  if (pasted) {
    await pressCtrl(cdp, 'z');
    await settle(
      cdp,
      `window.__lyflow.snapshot().level.nodes.length === ${opsBefore.length}`,
      '撤掉粘贴',
    );
  }
  // 这一层的 Ctrl+A / Ctrl+M / Ctrl+E：以前在顶层找节点 —— 全选选上的是这一层没有的 id，
  // 静音与折叠永远是「打开」，再按一次也取消不了
  await pressCtrl(cdp, 'a');
  await settle(
    cdp,
    `(() => { const s = [...window.__lyflow.stores.ui.getState().selectedNodes].sort();
      return JSON.stringify(s) === JSON.stringify([...window.__lyflow.snapshot().level.nodes].sort()); })()`,
    'Ctrl+A 选上这一层的全部节点',
  );
  const selectedAll =
    await cdp.eval(`return [[...window.__lyflow.stores.ui.getState().selectedNodes].sort(),
    [...window.__lyflow.snapshot().level.nodes].sort()];`);
  const innerFlags = () =>
    cdp.eval(`return window.__lyflow.stores.graph.getState().doc.subgraphs[${lit(inner.subgraphId)}].nodes
    .map((n) => [n.bypass === true, n.ui?.collapsed === true]);`);
  // 选区自己设（不靠上面那次 Ctrl+A），这一条只钉「第一个选中节点的状态从哪一层找」
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection(window.__lyflow.snapshot().level.nodes, []); return true;`,
  );
  const flagsAre = (
    cond,
  ) => `window.__lyflow.stores.graph.getState().doc.subgraphs[${lit(inner.subgraphId)}].nodes
    .every((n) => ${cond})`;
  const flagsBefore = await innerFlags();
  await pressCtrl(cdp, 'm');
  await settle(cdp, flagsAre('n.bypass === true'), 'Ctrl+M 全静音');
  await pressCtrl(cdp, 'e');
  await settle(cdp, flagsAre('n.ui?.collapsed === true'), 'Ctrl+E 全折叠');
  const flagsOn = await innerFlags();
  await pressCtrl(cdp, 'm');
  await settle(cdp, flagsAre('n.bypass !== true'), '再按 Ctrl+M 全部取消静音');
  await pressCtrl(cdp, 'e');
  await settle(cdp, flagsAre('n.ui?.collapsed !== true'), '再按 Ctrl+E 全部展开');
  report.ok(
    '在第二层里 Ctrl+A 选上这一层的全部节点；Ctrl+M / Ctrl+E 按两次：先全静音、全折叠，再全部还原',
    JSON.stringify(selectedAll[0]) === JSON.stringify(selectedAll[1]) &&
      flagsOn.every(([b, c]) => b && c) &&
      JSON.stringify(await innerFlags()) === JSON.stringify(flagsBefore),
    JSON.stringify({ selectedAll, flagsBefore, flagsOn }),
  );
  await pressEscape(cdp);
  await settle(
    cdp,
    `window.__lyflow.stores.ui.getState().path.length === 1
      && !!document.querySelector('[data-testid="node-${inner.nodeId}"]')`,
    'Esc 退到第一层',
  );
  await pressEscape(cdp);
  await settle(
    cdp,
    `(() => { const s = window.__lyflow.stores.ui.getState();
      return s.path.length === 0 && s.selectedNodes.has(${lit(outer.nodeId)})
        && document.activeElement?.closest('.react-flow__node')?.getAttribute('data-id') === ${lit(outer.nodeId)}; })()`,
    '再按 Esc 回到顶层、焦点落在外层子图节点上',
  );
  // 出来之后选中刚出来的那个子图节点、焦点在它上面（以前什么都没选中，刚才在看哪一个得自己再找）
  report.eq(
    '连按两次 Esc 回到顶层，选中的是刚出来的外层子图节点、焦点在它上面',
    await cdp.eval(`
    const s = window.__lyflow.stores.ui.getState();
    return { depth: s.path.length, selected: [...s.selectedNodes],
             focused: document.activeElement?.closest('.react-flow__node')?.getAttribute('data-id') ?? null };
  `),
    { depth: 0, selected: [outer.nodeId], focused: outer.nodeId },
  );

  // 查找节点（Ctrl+F）：在顶层按名字找，直接跳进两层子图里的那个节点
  const finderReady = `document.activeElement?.getAttribute('data-testid') === 'node-finder-input'`;
  await pressCtrl(cdp, 'f');
  await settle(
    cdp,
    `${finderReady} && document.activeElement.value === ""`,
    '查找节点打开、输入框拿到焦点且是空查询',
  );
  const voxelLabel = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.get('filter.voxel_grid').label;`,
  );
  await cdp.send('Input.insertText', { text: voxelLabel });
  await settle(
    cdp,
    `document.querySelector('[data-testid="node-finder-row"]')?.dataset.id === ${lit(nested)}`,
    '查找结果换成两层子图里的体素',
  );
  const found = await cdp.eval(`
    const row = document.querySelector('[data-testid="node-finder-row"]');
    return row ? { id: row.dataset.id, where: row.querySelector('.lyflow-finder__where')?.textContent ?? null } : null;
  `);
  await pressKey(cdp, 'Enter', 13);
  await settle(
    cdp,
    `(() => { const s = window.__lyflow.stores.ui.getState();
      return !s.finderOpen && s.path.length === 2 && s.selectedNodes.has(${lit(ids.voxel)})
        && !document.querySelector('[data-testid="node-finder"]'); })()`,
    '回车打开到第二层、选中体素、查找节点收起',
  );
  const jumped = await cdp.eval(`
    const s = window.__lyflow.stores.ui.getState();
    return { path: s.path.map((p) => p.nodeId), selected: [...s.selectedNodes], open: s.finderOpen };
  `);
  report.ok(
    'Ctrl+F 按名字找到两层子图里的体素（行上写着它在哪两层），回车打开到那一层、选中它、弹层关掉',
    found?.id === nested &&
      (found?.where ?? '').includes(' › ') &&
      JSON.stringify(jumped) ===
        JSON.stringify({ path: [outer.nodeId, inner.nodeId], selected: [ids.voxel], open: false }),
    JSON.stringify({ found, jumped }),
  );

  await cdp.eval(`window.__lyflow.stores.ui.getState().exitTo(0); return true;`);
}

// ------------------------------------------------------------ 库算子

async function suiteLibrary(cdp, report) {
  report.section('库算子：保存到库 → 面板里出现 → 新图拖出即用');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  const composed = await compose(cdp, [ids.voxel, ids.sor]);
  const libId = `e2e_clean_${Date.now().toString(36)}`;

  // 走真实的右键菜单 + 对话框
  const saved = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${composed.nodeId}"]');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
    await new Promise((d) => setTimeout(d, 150));
    const open = document.querySelector('[data-testid="ctx-save-library"]');
    if (!open) return 'no-menu-item';
    open.click();
    await new Promise((d) => setTimeout(d, 150));
    const idInput = document.querySelector('[data-testid="library-id"]');
    if (!idInput) return 'no-dialog';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(idInput, ${lit(libId)});
    idInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((d) => setTimeout(d, 80));
    document.querySelector('[data-testid="library-save"]').click();
    await new Promise((d) => setTimeout(d, 1500));
    return 'ok';
  `);
  const status = await cdp.eval(`return await window.__lyflow.transport.getLibraryStatus();`);
  const libFile = status.dirs?.[0] ? path.join(status.dirs[0], `${libId}.lyflow-op.json`) : null;
  const category = await cdp.eval(`
    return window.__lyflow.stores.manifest.getState().bundle.operators
      .find((o) => o.id === ${lit('lib.' + libId)})?.category ?? null;
  `);
  const inPalette = await cdp.eval(`
    const rows = [...document.querySelectorAll('[data-op-id]')].map((el) => el.getAttribute('data-op-id'));
    return rows.includes(${lit('lib.' + libId)});
  `);
  report.ok(
    '右键 → 保存到库 → 对话框走通：库文件写到 app data 的 library/，Library/ 分类下出现、节点面板里也有它',
    saved === 'ok' &&
      libFile != null &&
      fs.existsSync(libFile) &&
      (category ?? '').startsWith('Library/') &&
      inPalette === true,
    JSON.stringify({ saved, libFile, status, category, inPalette }),
  );

  // 新建一张图，从库里拖一个出来跑
  await newDoc(cdp);
  const fresh = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 40000, seed: 77 } },
      { key: 'lib', op: `lib.${libId}` },
    ],
    [{ from: ['gen', 'cloud'], to: ['lib', 'cloud'] }],
  );
  const run = await runAndWait(cdp, () => pressF5(cdp));
  const innerDone = Object.keys(run.nodes).filter((id) => id.startsWith(`${fresh.lib}/`));
  report.ok(
    '库算子在新图里跑通，展开成两个内部节点、都有结果',
    run.status === 'ok' &&
      innerDone.length === 2 &&
      innerDone.every((id) => ['done', 'skipped'].includes(run.nodes[id].state)),
    `内部=${JSON.stringify(innerDone)} ${JSON.stringify(run.nodes)}`,
  );

  // 展开为内联子图：定义由 core 给，是一条撤销
  const menuHit = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${fresh.lib}"]');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await new Promise((d) => setTimeout(d, 150));
    const item = document.querySelector('[data-testid="ctx-inline-library"]');
    if (!item) return false;
    item.click();
    return true;
  `);
  mustOk(menuHit, '库算子的右键菜单里有「展开为内联子图」');
  await cdp
    .waitFor(
      `window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(fresh.lib)})?.op.startsWith('sub:')`,
      { timeoutMs: 5000, what: '库算子节点换成 sub:' },
    )
    .catch(() => {});
  const inlined = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const n = g.doc.nodes.find((x) => x.id === ${lit(fresh.lib)});
    const sg = n.op.startsWith('sub:') ? g.doc.subgraphs?.[n.op.slice(4)] : null;
    return { op: n.op, inner: sg ? sg.nodes.length : 0, undo: g.past[g.past.length - 1]?.label ?? null };
  `);
  await pressCtrl(cdp, 'z');
  await settle(
    cdp,
    `window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(fresh.lib)})?.op === ${lit(`lib.${libId}`)}`,
    '撤销回到库算子',
  );
  const undone = await cdp.eval(`
    return { toast: window.__lyflow.stores.ui.getState().toast?.text ?? null,
             op: window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(fresh.lib)}).op };
  `);
  report.ok(
    '右键「展开为内联子图」：节点变成 sub:、两个内部节点的定义拷进了图；Ctrl+Z 一次回到库算子，toast 说撤掉的是「展开库算子」',
    inlined.op.startsWith('sub:') &&
      inlined.inner === 2 &&
      inlined.undo === '展开库算子' &&
      undone.toast === '已撤销：展开库算子' &&
      undone.op === `lib.${libId}`,
    JSON.stringify({ inlined, undone }),
  );

  // 库目录设置（docs/library-dirs.md）：工具栏「库 ▾」里粘贴一个目录、添加 → 当场重扫、manifest 里出现那个目录里的
  // 库算子；CLI 读同一份设置也认得它；× 去掉就没了。设置写在真的 app data 里，收尾一定还原
  if (libFile && fs.existsSync(libFile)) {
    const extraId = `e2e_extra_${Date.now().toString(36)}`;
    const extraDir = path.join(os.tmpdir(), `lyflow-e2e-libdir-${extraId}`);
    fs.mkdirSync(extraDir, { recursive: true });
    const body = JSON.parse(fs.readFileSync(libFile, 'utf8'));
    body.id = extraId;
    fs.writeFileSync(
      path.join(extraDir, `${extraId}.lyflow-op.json`),
      JSON.stringify(body, null, 2),
      'utf8',
    );
    const original = await cdp.eval(
      `return (await window.__lyflow.transport.getLibrarySettings()).extraDirs;`,
    );
    const hasOp = (id) =>
      cdp.eval(`return window.__lyflow.stores.manifest.getState().operatorsById.has(${lit(id)});`);
    try {
      await cdp.eval(
        `document.querySelector('[data-testid="library-toggle"]').click(); return true;`,
      );
      await cdp.waitFor(`!!document.querySelector('[data-testid="library-dir-input"]')`, {
        what: '库目录面板打开',
      });
      const added = await cdp.eval(`
        const input = document.querySelector('[data-testid="library-dir-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${lit(extraDir)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((d) => setTimeout(d, 80));
        document.querySelector('[data-testid="library-add"]').click();
        return true;
      `);
      mustOk(added, '在库目录面板里填了目录并点了添加');
      // 两样都等：面板先换 manifest、再去取一遍设置才刷新列表（又一次 IPC），只等 manifest 会读到还没刷新的列表
      await cdp
        .waitFor(
          `window.__lyflow.stores.manifest.getState().operatorsById.has(${lit('lib.' + extraId)})
          && [...document.querySelectorAll('[data-testid="library-dir"]')].some((li) => li.getAttribute('title') === ${lit(extraDir)})`,
          { what: '新加的目录里的库算子进了 manifest、列表里也有了那个目录', timeoutMs: 15_000 },
        )
        .catch(() => {});
      const listed = await cdp.eval(`
        return [...document.querySelectorAll('[data-testid="library-dir"]')].map((li) => li.getAttribute('data-kind') + ':' + li.getAttribute('title'));
      `);
      const opIn = await hasOp(`lib.${extraId}`);

      const cli = path.join(ROOT, 'target', 'debug', 'lyflow.exe');
      const r = spawnSync(cli, ['manifest'], { encoding: 'utf8' });

      await cdp.eval(`
        const li = [...document.querySelectorAll('[data-testid="library-dir"]')].find((x) => x.getAttribute('title') === ${lit(extraDir)});
        li.querySelector('[data-testid="library-remove"]').click();
        return true;
      `);
      await cdp
        .waitFor(
          `!window.__lyflow.stores.manifest.getState().operatorsById.has(${lit('lib.' + extraId)})`,
          { what: '去掉目录后库算子消失', timeoutMs: 15_000 },
        )
        .catch(() => {});
      const opGone = !(await hasOp(`lib.${extraId}`));
      report.ok(
        '面板里「添加」目录：当场重扫、manifest 里有了新目录里的库算子、列表多一行；CLI 读同一份设置也认得它；× 去掉就没了',
        opIn &&
          listed.includes(`extra:${extraDir}`) &&
          r.status === 0 &&
          r.stdout.includes(`lib.${extraId}`) &&
          opGone,
        JSON.stringify({
          opIn,
          listed,
          cli: `${cli} exit=${r.status} ${String(r.stderr).slice(0, 200)}`,
          opGone,
        }),
      );

      // 「浏览…」选目录（原生的文件对话框，验收里是桩）：选了就加上、当场重扫；再 × 去掉。上一步去掉目录时面板忙着（按钮灰着），等它退了再点
      await cdp.waitFor(
        `document.querySelector('[data-testid="library-browse"]')?.disabled === false`,
        { what: '去掉目录那次的 busy 退了、「浏览…」可点', timeoutMs: 15_000 },
      );
      const libPicks = await answerPickPath(cdp, extraDir);
      await cdp.eval(
        `document.querySelector('[data-testid="library-browse"]').click(); return true;`,
      );
      await cdp
        .waitFor(
          `window.__lyflow.stores.manifest.getState().operatorsById.has(${lit('lib.' + extraId)})`,
          { what: '浏览选的目录里的库算子进了 manifest', timeoutMs: 15_000 },
        )
        .catch(() => {});
      const [libReq] = await pickRequests(cdp, libPicks);
      report.ok(
        '库目录的「浏览…」：弹选目录的对话框，选的目录加上、它的库算子进了 manifest',
        libReq?.mode === 'dir' && (await hasOp(`lib.${extraId}`)),
        JSON.stringify({ libReq }),
      );
      await cdp.eval(`
        const li = [...document.querySelectorAll('[data-testid="library-dir"]')].find((x) => x.getAttribute('title') === ${lit(extraDir)});
        li?.querySelector('[data-testid="library-remove"]')?.click();
        return true;
      `);
      await cdp
        .waitFor(
          `!window.__lyflow.stores.manifest.getState().operatorsById.has(${lit('lib.' + extraId)})`,
          { what: '去掉目录后库算子消失', timeoutMs: 15_000 },
        )
        .catch(() => {});
    } finally {
      await cdp.eval(`
        const r = await window.__lyflow.transport.setLibraryDirs(${lit(original)});
        window.__lyflow.stores.manifest.getState().replaceBundle(r.manifest, 0);
        document.querySelector('[data-testid="library-toggle"]')?.click();
        return true;
      `);
      fs.rmSync(extraDir, { recursive: true, force: true });
    }
  }

  // 收尾：把库文件删掉，不然下一次跑会看到一堆积压的 e2e 算子
  if (libFile && fs.existsSync(libFile)) {
    fs.rmSync(libFile, { force: true });
    await cdp.eval(`
      const r = await window.__lyflow.transport.refreshLibrary();
      window.__lyflow.stores.manifest.getState().replaceBundle(r.manifest, 0);
      return r.status.count;
    `);
  }
}

// ------------------------------------------------------------ live preview

async function suitePreview(cdp, report) {
  report.section('live preview：拖参数跟手、松手补正式运行、钉住的下游跟着重算');

  await cdp.eval(`await window.__lyflow.transport.clearCache(); return true;`);
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 400000, seed: 31 } },
      {
        key: 'sample',
        op: 'filter.random_sample',
        params: { mode: 'ratio', keepRatio: 0.2, seed: 4 },
      },
    ],
    [{ from: ['gen', 'cloud'], to: ['sample', 'cloud'] }],
  );
  await runAndWait(cdp, () => pressF5(cdp));
  await select(cdp, ids.sample);
  await settle(
    cdp,
    `(() => { const v = document.querySelector('.lyflow-viewer');
      return v?.getAttribute('data-node') === ${lit(ids.sample)} && v.getAttribute('data-view') === 'cloud'
        && ${inspectorShows(ids.sample)}; })()`,
    '预览与检查器换到 sample',
    10_000,
  );
  // 预热预览的缓存：源头的 40 万点先在预览命名空间里算好一次（previewMaxPoints 取编辑器自己的，缓存键才对得上）。
  // 不预热的话拖动中的第一次预览要现算源头，机器一忙就超过拖动的一步（60 ms）、每次都被下一步取消，
  // 一次也画不出来
  await runAndWait(cdp, () =>
    cdp.eval(`
    const s = window.__lyflow.snapshot();
    await window.__lyflow.run({ targets: [${lit(ids.sample)}], preview: true, previewMaxPoints: s.preview.maxPoints });
    return true;
  `),
  );

  // 在页面里装一个观察器，记录 3D 视图**真的换了一片云**的时刻
  await cdp.eval(`
    window.__m4 = { marks: [] };
    const viewer = document.querySelector('.lyflow-viewer');
    window.__m4.observer = new MutationObserver(() => {
      window.__m4.marks.push({
        run: viewer.getAttribute('data-run'),
        view: viewer.getAttribute('data-view'),
        preview: viewer.getAttribute('data-preview'),
        at: performance.now(),
      });
    });
    window.__m4.observer.observe(viewer, { attributes: true, attributeFilter: ['data-run', 'data-view'] });
    window.__lyflow.clearTransitions();
    return true;
  `);

  // 真实鼠标拖动滑块：从中间往右拖一段
  const slider = await centerOf(cdp, '[data-testid="param-slider-keepRatio"]');
  mustOk(slider != null, '找到 keepRatio 的滑块', JSON.stringify(slider));
  // 拖得像人一样慢一点（每步约 60 ms）：dragMouse 的 12 ms 一步整段只要 100 ms，预览运行来不及画就被
  // 下一次取消，最后画出来的总是松手后补的那次正式运行
  {
    const from = { x: slider.x - 40, y: slider.y };
    const common = { button: 'left', buttons: 1, clickCount: 1 };
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x,
      y: from.y,
      buttons: 0,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: from.x,
      y: from.y,
      ...common,
    });
    for (let i = 1; i <= 8; i += 1) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: from.x + i * 10,
        y: from.y,
        ...common,
      });
      // 拖动的节奏：每步停 60 ms，像人拖（见上）
      await sleep(60);
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: from.x + 80,
      y: from.y,
      ...common,
    });
  }

  // 拖动触发了预览运行：等不到就超时抛出，分组中断
  await cdp.waitFor(`window.__lyflow.runMarks.some((m) => m.status !== 'running')`, {
    timeoutMs: 20_000,
    what: '预览运行结束',
  });

  // 等松手后补的那次正式运行也画出来：机器一忙，它还没跑完时最后一次画出来的是预览
  const timing = await cdp.waitFor(
    `(() => {
       const runs = window.__lyflow.runMarks.filter((m) => m.status === 'ok');
       const marks = window.__m4.marks.filter((m) => m.view === 'cloud');
       const drawn = runs.filter((r) => marks.some((m) => m.run === r.runId && m.at >= r.at)).map((r) => r.runId);
       const last = runs[runs.length - 1];
       const ex = window.__lyflow.stores.execution.getState();
       if (ex.preview || ex.runStatus === 'running' || !last || last.runId !== ex.runId) return null;
       if (!drawn.includes(last.runId)) return null;
       return { previewDrawn: drawn.filter((id) => id !== last.runId).length };
     })()`,
    { timeoutMs: 20_000, what: '视图画出预览与正式结果' },
  );
  const afterDrag = await cdp.eval(`
    window.__m4.observer.disconnect();
    return { preview: window.__lyflow.snapshot().run.preview,
             emptied: window.__m4.marks.filter((m) => m.view === 'empty').length };
  `);
  // 没有 pointerup 的三种结束：右键在滑块上按下、到外面松开（不算拖动），系统取消，拖到一半滑块被卸掉
  const dragState = () =>
    cdp.eval(`return { previewing: window.__lyflow.stores.ui.getState().previewing,
      pending: window.__lyflow.stores.graph.getState().pendingSnapshot !== null };`);
  const onSlider = (type) =>
    cdp.eval(`
      document.querySelector('[data-testid="param-slider-keepRatio"]').dispatchEvent(
        new PointerEvent(${lit(type)}, { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true }));
      return true;
    `);
  const ended = {};
  await dragMouse(cdp, slider, await centerOf(cdp, '[data-testid="viewer3d-canvas"]'), {
    button: 'right',
  });
  ended.right = await dragState();
  await onSlider('pointerdown');
  ended.down = await dragState();
  await onSlider('pointercancel');
  ended.cancel = await dragState();
  await onSlider('pointerdown');
  await select(cdp, ids.gen);
  await settle(
    cdp,
    `!document.querySelector('[data-testid="param-slider-keepRatio"]')`,
    '换选中，滑块被卸掉',
  );
  ended.unmount = await dragState();
  await cdp.waitFor(`window.__lyflow.stores.execution.getState().runStatus !== 'running'`, {
    timeoutMs: 20_000,
    what: '收尾补的正式运行结束',
  });
  // 拖动中每次重跑，预览都留着上一片云（只在角上写「正在计算…」），不先摘掉点再盖上整块「正在计算…」
  const idle = { previewing: false, pending: false };
  report.ok(
    '真鼠标拖滑块：拖动中的预览运行画到了视图上、预览一直没变空，松手补了一次正式运行；右键不算拖动，被系统取消、拖到一半卸掉都收尾',
    timing.previewDrawn >= 1 &&
      afterDrag.preview === false &&
      afterDrag.emptied === 0 &&
      JSON.stringify(ended) ===
        JSON.stringify({
          right: idle,
          down: { previewing: true, pending: true },
          cancel: idle,
          unmount: idle,
        }),
    JSON.stringify({ timing, afterDrag, ended }),
  );

  // 预览钉在下游（真按 P），去拖上游的比例：钉住的那个跟着重算（以前只算改的节点，画面一动不动，像是参数没起作用）。
  // 敲数回车不触发运行：预览左上角说「画面是上一次的结果」，点它的 ▶ 算到钉住的节点；再按 P 取消钉住，预览回到选中的
  await newDoc(cdp);
  const pin = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 20000, seed: 7 } },
      { key: 's1', op: 'filter.random_sample', params: { mode: 'ratio', keepRatio: 0.5, seed: 1 } },
      { key: 's2', op: 'filter.random_sample', params: { mode: 'ratio', keepRatio: 0.5, seed: 2 } },
    ],
    [
      { from: ['gen', 'cloud'], to: ['s1', 'cloud'] },
      { from: ['s1', 'cloud'], to: ['s2', 'cloud'] },
    ],
  );
  await runAndWait(cdp, () => pressF5(cdp));
  const pinState = () =>
    cdp.eval(`
    const s = window.__lyflow.snapshot();
    const v = document.querySelector('.lyflow-viewer');
    return { pinned: window.__lyflow.stores.ui.getState().pinnedNode, node: v?.getAttribute('data-node') ?? null,
             s1: s.run.nodes[${lit(pin.s1)}]?.elementCount ?? null, s2: s.run.nodes[${lit(pin.s2)}]?.elementCount ?? null,
             targets: s.run.targets, preview: s.run.preview, runId: s.run.runId,
             stale: !!document.querySelector('[data-testid="viewer-stale"]'),
             toast: window.__lyflow.stores.ui.getState().toast?.text ?? null };
  `);
  await select(cdp, pin.s2);
  await nextFrames(cdp);
  await cdp.eval(`document.activeElement?.blur(); return true;`);
  await pressKey(cdp, 'p', 80);
  await settle(
    cdp,
    `window.__lyflow.stores.ui.getState().pinnedNode === ${lit(pin.s2)}`,
    '按 P 钉住 s2',
  );
  await select(cdp, pin.s1);
  await settle(cdp, inspectorShows(pin.s1), '检查器换到 s1');
  const p0 = await pinState();

  // 真拖 s1 的比例滑块（往左一段）：拖动中的预览与松手后的正式运行都算到 s2
  const pinSlider = await centerOf(cdp, '[data-testid="param-slider-keepRatio"]');
  mustOk(pinSlider != null, '找到 s1 的 keepRatio 滑块');
  await dragMouse(cdp, pinSlider, { x: pinSlider.x - 50, y: pinSlider.y }, { steps: 10 });
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId !== ${lit(p0.runId)} && !s.preview && s.runStatus !== 'running' && s.runStatus !== 'idle'; })()`,
    { timeoutMs: 30_000, what: '松手后补的正式运行结束' },
  );
  await settle(
    cdp,
    `!document.querySelector('[data-testid="viewer-stale"]')
      && document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(pin.s2)}`,
    '预览停在 s2、没标过时',
  );
  const p1 = await pinState();
  report.ok(
    '拖上游 s1 的比例：钉住的下游 s2 跟着重算（正式运行的目标带着 s2，点数变了），预览没标「上一次的结果」',
    p1.targets.includes(pin.s2) &&
      p1.s2 !== p0.s2 &&
      p1.s2 != null &&
      p1.s1 !== p0.s1 &&
      !p1.stale &&
      p1.node === pin.s2,
    JSON.stringify({ p0, p1 }),
  );

  const typeS1Ratio = async (text) => {
    // 点进数字框；跑完一次之后检查器会重排，偶尔第一下没点进去（焦点不在输入框里时 Ctrl+A 是全选节点）—— 再点一次
    for (let i = 0; i < 3; i += 1) {
      await clickAt(cdp, await centerOf(cdp, '[data-testid="param-drag-keepRatio"]'));
      if (
        await cdp
          .waitFor(`document.activeElement?.tagName === 'INPUT'`, {
            timeoutMs: 2000,
            what: '点进数字框',
          })
          .catch(() => false)
      )
        break;
    }
    await pressCtrl(cdp, 'a');
    await cdp.send('Input.insertText', { text });
    await pressKey(cdp, 'Enter', 13);
  };

  // 关了自动运行敲数回车：不触发运行，钉住的 s2 过时了 —— 预览左上角说一声，点它的 ▶ 一次算到 s2
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(false); return true;`);
  const p1off = await pinState();
  await typeS1Ratio('0.3'); // 没跑过的值：缓存里有的值不算过时
  await cdp.eval(`document.activeElement?.blur(); return true;`);
  await replan(cdp);
  // 反向断言：关着自动运行，等过它的防抖（250 ms）确认没有补跑（runId 不变）
  await sleep(400);
  const p2 = await pinState();
  const dbg2 =
    await cdp.eval(`const g = window.__lyflow.stores.graph.getState(); const ui = window.__lyflow.stores.ui.getState();
    return { ratio: g.doc.nodes.find((n) => n.id === ${lit(pin.s1)})?.params.keepRatio ?? null, last: g.past.at(-1)?.label ?? null,
             selected: [...ui.selectedNodes], autoRun: ui.autoRun, active: document.activeElement?.tagName ?? null };`);
  const staleText = await cdp.eval(
    `return document.querySelector('[data-testid="viewer-stale"]')?.textContent ?? '';`,
  );
  const ranStale = await runAndWait(cdp, async () =>
    clickAt(cdp, await centerOf(cdp, '[data-testid="viewer-stale-run"]')),
  );
  await replan(cdp);
  await nextFrames(cdp);
  const p3 = await pinState();
  report.ok(
    '关了自动运行敲数回车改上游：钉住的 s2 在预览左上角标「画面是上一次的结果」、没补跑；点角标上的 ▶ 算到 s2，点数变了、角标消失',
    p2.stale &&
      p2.s2 === p1off.s2 &&
      p2.runId === p1off.runId &&
      /上一次的结果/.test(staleText) &&
      ranStale.targets.length === 1 &&
      ranStale.targets[0] === pin.s2 &&
      p3.s2 !== p2.s2 &&
      p3.s2 != null &&
      !p3.stale,
    JSON.stringify({ p2, dbg2, staleText, targets: ranStale.targets, p3 }),
  );

  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(true); return true;`);

  // 再按 P：取消钉住，预览回到选中的 s1
  await pressKey(cdp, 'p', 80);
  await settle(
    cdp,
    `window.__lyflow.stores.ui.getState().pinnedNode === null
      && document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(pin.s1)}`,
    '取消钉住、预览回到 s1',
  );
  const p4 = await pinState();
  report.ok(
    '选中下游 s2 按 P 钉住它，再选上游 s1 预览仍是 s2；再按 P 取消钉住，预览跟着选中回到 s1',
    p0.pinned === pin.s2 &&
      p0.node === pin.s2 &&
      /已钉住/.test(p0.toast ?? '') &&
      p4.pinned === null &&
      p4.node === pin.s1 &&
      /取消钉住/.test(p4.toast ?? ''),
    JSON.stringify({ p0, p4 }),
  );
}

// ------------------------------------------------------------------ 大图

async function suiteBigGraph(cdp, report) {
  report.section('大图：Alt+→ 沿连线走到视野外的节点');

  await newDoc(cdp);
  const built = await cdp.eval(`
    const g = () => window.__lyflow.stores.graph.getState();
    // 30 条链 × 10 个节点 = 300 个节点。每条链里穿插 4 个 util.merge，
    // 它们的第二个输入从同链更靠前的节点引一条边过来，凑到 ~400 条边。
    const lanes = [];
    for (let lane = 0; lane < 30; lane += 1) {
      const ids = [];
      const outPort = [];
      for (let step = 0; step < 10; step += 1) {
        const op = step === 0 ? 'gen.synthetic' : (step % 2 === 0 ? 'util.merge' : 'util.reroute');
        const id = g().addNode(op, { x: step * 250, y: lane * 140 });
        ids.push(id);
        outPort.push(step === 0 ? 'cloud' : (op === 'util.merge' ? 'cloud' : 'out'));
        if (step > 0) {
          g().connect(
            { node: ids[step - 1], port: outPort[step - 1] },
            { node: id, port: op === 'util.merge' ? 'a' : 'in' },
          );
        }
      }
      // merge 的第二个输入：从链头拉一条，制造扇出
      for (let step = 2; step < 10; step += 2) {
        g().connect({ node: ids[0], port: 'cloud' }, { node: ids[step], port: 'b' });
      }
      lanes.push(ids);
    }
    const doc = g().doc;
    return { nodes: doc.nodes.length, edges: doc.edges.length, lane0: lanes[0] };
  `);
  mustOk(
    built.nodes === 300 && built.edges >= 380,
    '搭出 300 节点 / ≥ 380 边',
    JSON.stringify(built),
  );

  // 键盘沿连线走（Alt+→）：从链头一路走到链尾，链尾一开始在视野外、没挂 DOM；每一步选中跟着走、画布只挪一点把它移进来，
  // 焦点落在它上面、预览跟着换；React Flow 自己的方向键挪节点不跟着响（原来的节点不动、不记撤销）
  const [head, tail] = [built.lane0[0], built.lane0[9]];
  await setViewport(cdp, { x: 60, y: 60, zoom: 1 });
  mustOk(
    await cdp.eval(`return !document.querySelector('.react-flow__node[data-id="${tail}"]');`),
    '链尾一开始不在 DOM 里',
  );
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${head}"] .lyflow-node__head`));
  await settle(
    cdp,
    `(() => { const s = window.__lyflow.stores.ui.getState().selectedNodes;
      return s.size === 1 && s.has(${lit(head)}); })()`,
    '点中链头',
  );
  const walk0 = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { past: g.past.length, pos: JSON.stringify(g.doc.nodes.find((n) => n.id === ${lit(head)}).ui.position) };
  `);
  const focusOnSelected = `(() => { const s = [...window.__lyflow.stores.ui.getState().selectedNodes];
      return s.length === 1 && document.activeElement?.closest('.react-flow__node')?.getAttribute('data-id') === s[0]; })()`;
  for (let i = 0; i < 9; i += 1) {
    await pressKey(cdp, 'ArrowRight', 39, ['alt']);
    await settle(cdp, focusOnSelected, `Alt+→ 第 ${i + 1} 下：画布挪完、焦点落到选中的节点上`);
  }
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(tail)}`,
    '预览换到链尾',
  );
  const walked = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const el = document.querySelector('.react-flow__node[data-id="${tail}"]');
    const r = el?.getBoundingClientRect();
    const p = document.querySelector('.react-flow__pane').getBoundingClientRect();
    return {
      selected: [...window.__lyflow.stores.ui.getState().selectedNodes],
      focused: document.activeElement?.closest('.react-flow__node')?.getAttribute('data-id') ?? null,
      inPane: !!r && r.left >= p.left && r.right <= p.right && r.top >= p.top && r.bottom <= p.bottom,
      viewer: document.querySelector('.lyflow-viewer')?.getAttribute('data-node') ?? null,
      pastDelta: g.past.length - ${walk0.past},
      headMoved: JSON.stringify(g.doc.nodes.find((n) => n.id === ${lit(head)}).ui.position) !== ${lit(walk0.pos)},
    };
  `);
  // 链尾再按一下：走不动（选中不换），React Flow 自己的方向键挪节点也不能接过去把链尾挪一格
  const tailBefore = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { past: g.past.length, pos: JSON.stringify(g.doc.nodes.find((n) => n.id === ${lit(tail)}).ui.position) };
  `);
  await pressKey(cdp, 'ArrowRight', 39, ['alt']);
  // 反向断言：确认链尾上再按一下之后它没被挪、没记撤销
  await sleep(250);
  const tailAfter = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { past: g.past.length, pos: JSON.stringify(g.doc.nodes.find((n) => n.id === ${lit(tail)}).ui.position),
             selected: [...window.__lyflow.stores.ui.getState().selectedNodes] };
  `);
  report.eq(
    'Alt+→ 九下从链头走到链尾：选中、焦点、预览都跟着走，链尾移进了视野，节点没被挪、不记撤销；链尾上再按走不动',
    { walked, tailAfter },
    {
      walked: {
        selected: [tail],
        focused: tail,
        inPane: true,
        viewer: tail,
        pastDelta: 0,
        headMoved: false,
      },
      tailAfter: { ...tailBefore, selected: [tail] },
    },
  );
}

// ------------------------------------------------------ Ctrl+G / Ctrl+Shift+G

async function suiteShortcuts(cdp, report) {
  report.section('子图快捷键：Ctrl+G 合成、Ctrl+Shift+G 解散');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES.slice(0, 4), CHAIN_EDGES.slice(0, 3));
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.voxel)}, ${lit(ids.sor)}], []);
    return true;
  `);
  await pressCtrl(cdp, 'G');
  mustOk(
    await settle(
      cdp,
      `window.__lyflow.stores.graph.getState().doc.nodes.some((n) => n.op.startsWith('sub:'))`,
      'Ctrl+G 合成了子图',
    ),
    'Ctrl+G 合成了子图',
  );
  const composed = await snapshot(cdp);
  const subNode = composed.doc.nodes.find((n) => n.op.startsWith('sub:'));
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.__lyflow.stores.ui.getState().setSelection([${lit(subNode.id)}], []);
    return true;
  `);
  await pressCtrl(cdp, 'G', ['shift']);
  await settle(
    cdp,
    `!window.__lyflow.stores.graph.getState().doc.nodes.some((n) => n.op.startsWith('sub:'))`,
    'Ctrl+Shift+G 解散了子图',
  );
  const dissolved = await snapshot(cdp);
  report.ok(
    'Ctrl+G 把选中的两个节点合成子图；Ctrl+Shift+G 解散回四个节点、子图定义一并清掉',
    composed.level.nodes.length === 3 &&
      Object.keys(composed.subgraphs).length === 1 &&
      dissolved.level.nodes.length === 4 &&
      Object.keys(dissolved.subgraphs).length === 0,
    JSON.stringify({ composed: composed.level.nodes, dissolved: dissolved.level.nodes }),
  );
}

// -------------------------------------------------------- 法线着色与 PNG 导出

async function suiteNormalsAndPngExport(cdp, report, ws) {
  report.section('法线着色可用、PNG 导出走保存对话框');

  await cdp.eval(`await window.__lyflow.transport.clearCache(); return true;`);
  // 读文件节点的源文件（中文路径），下面「浏览…」从它的路径开
  const colored = path.join(ws.dir, '彩色 三点.pcd');
  fs.writeFileSync(
    colored,
    '# .PCD v0.7\nVERSION 0.7\nFIELDS x y z rgb\nSIZE 4 4 4 4\nTYPE F F F U\nCOUNT 1 1 1 1\n' +
      'WIDTH 3\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS 3\nDATA ascii\n' +
      '0 0 0 16711680\n0.1 0 0 65280\n0.2 0 0 255\n',
  );
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 20000, seed: 61 } },
      { key: 'nrm', op: 'features.normals', params: { kSearch: 10 } },
      { key: 'rgb', op: 'io.load_pcd', params: { path: colored } },
    ],
    [{ from: ['gen', 'cloud'], to: ['nrm', 'cloud'] }],
  );
  // 跑通与否不单独断言：下面「带法线的点云画出来了」要靠这次运行的结果
  await runAndWait(cdp, () => pressF5(cdp));

  await selectAndReadViewer(cdp, ids.gen);
  const normalDisabled = () =>
    cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-shading"]');
    return [...sel.options].find((o) => o.value === 'normal').disabled;
  `);
  const withoutNormals = await normalDisabled();
  const withNormals = await selectAndReadViewer(cdp, ids.nrm);
  const withNormalsDisabled = await normalDisabled();
  const setShading = (value) =>
    cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-shading"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, ${lit(value)});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((d) => setTimeout(d, 250));
    return document.querySelector('.lyflow-viewer').getAttribute('data-shading');
  `);
  const shaded = await setShading('normal');
  report.ok(
    '「法线」着色：没有法线通道时禁用；带法线的点云画出来、可选，切过去视图按 normal 着色',
    withoutNormals === true &&
      withNormals.count > 0 &&
      withNormalsDisabled === false &&
      shaded === 'normal',
    JSON.stringify({ withoutNormals, withNormals, withNormalsDisabled, shaded }),
  );
  // 着色选择跨分组保留：切回默认的「强度」
  await setShading('intensity');

  // PNG 导出的落盘那一半：中文路径一字不差（真点「PNG」、保存框打桩的那条在 editor-core 的 suiteViewer）
  const target = path.join(ws.dir, '导出 视图.png');
  const wrote = await cdp.eval(`
    const bytes = [137, 80, 78, 71, 13, 10, 26, 10];
    await window.__lyflow.transport.writeFileBytes(${lit(target)}, new Uint8Array(bytes));
    return true;
  `);
  const head = fs.existsSync(target) ? fs.readFileSync(target) : null;
  report.ok(
    'write_file_bytes 把字节一字不差地写到了用户指定的路径',
    wrote === true && head !== null && head.length === 8 && head[1] === 0x50,
    `${target} ${head === null ? '文件不存在' : head.toString('hex')}`,
  );

  const copy = path.join(ws.dir, '彩色 副本.pcd');
  fs.copyFileSync(colored, copy);
  const pathInput = `document.querySelector('[data-testid="param-path"] input.lyflow-ctl--str')`;
  const rgbPath = `window.__lyflow.stores.graph.getState().doc.nodes.find((x) => x.id === ${lit(ids.rgb)}).params.path`;
  await select(cdp, ids.rgb);
  await cdp.waitFor(`${inspectorShows(ids.rgb)} && !!${pathInput}`, {
    timeoutMs: 5000,
    what: '检查器换到读文件节点、有路径框',
  });

  // 真点「浏览…」：弹文件对话框 —— 从框里的那个路径开、按参数声明的类型过滤（打开 .pcd）；选了就写进参数，一条撤销
  const picksBefore = await answerPickPath(cdp, copy);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="param-path"] .lyflow-ctl-btn'));
  await settle(cdp, `${rgbPath} !== ${lit(colored)}`, '「浏览…」选的路径写进参数');
  const [pickReq] = await pickRequests(cdp, picksBefore);
  const browsed = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().doc.nodes.find((x) => x.id === ${lit(ids.rgb)}).params.path;`,
  );
  await pressCtrl(cdp, 'z');
  await settle(cdp, `${rgbPath} === ${lit(colored)}`, 'Ctrl+Z 回到原来的路径');
  report.ok(
    '真点路径参数的「浏览…」：弹文件对话框（打开、从框里的路径开、按 .pcd 过滤），选的路径写进参数；Ctrl+Z 回去',
    browsed === copy &&
      pickReq?.mode === 'open' &&
      pickReq?.defaultPath === colored &&
      JSON.stringify(pickReq?.filters ?? []).includes('pcd') &&
      (await cdp.eval(
        `return window.__lyflow.stores.graph.getState().doc.nodes.find((x) => x.id === ${lit(ids.rgb)}).params.path;`,
      )) === colored,
    JSON.stringify({ pickReq, browsed }),
  );
}

/** 子图内部节点出错（事件 id 是路径，ADR-0010）：顶层原来只看得到「这个子图红了」，
 *  跳过去选中的是一个顶层没有的 id。 */
async function suiteInnerError(cdp, report) {
  report.section('子图内部出错：子图节点上写明是哪个内部节点，点它或按 F8 都打开到那个节点');
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 2000 } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0, 0.01, 0.01] } },
      { key: 'sor', op: 'filter.statistical_outlier', params: { meanK: 10 } },
    ],
    [
      { from: ['gen', 'cloud'], to: ['voxel', 'cloud'] },
      { from: ['voxel', 'cloud'], to: ['sor', 'cloud'] },
    ],
  );
  const composed = await compose(cdp, [ids.voxel, ids.sor]);
  mustOk(Boolean(composed?.nodeId), 'voxel 与 sor 合成了子图', JSON.stringify(composed));
  // 坏参数让这次运行失败；失败本身不单独断言，下面子图节点上写着的那条就是证据
  await runAndWait(cdp, () => pressF5(cdp));
  const voxelLabel = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.get('filter.voxel_grid').label;`,
  );
  const where = () =>
    cdp.eval(`
    const s = window.__lyflow.stores.ui.getState();
    return { path: s.path.map((p) => p.nodeId), selected: [...s.selectedNodes], param: s.focusedDiagnostic?.paramPath ?? null };
  `);
  const opened = `(() => { const s = window.__lyflow.stores.ui.getState();
      return s.path.length === 1 && s.selectedNodes.has(${lit(ids.voxel)}); })()`;

  const atVoxel = { path: [composed.nodeId], selected: [ids.voxel], param: 'leafSize' };

  const err = await cdp.eval(
    `return document.querySelector('[data-testid="node-err-${composed.nodeId}"]')?.textContent ?? null;`,
  );
  await cdp.eval(
    `document.querySelector('[data-testid="node-err-${composed.nodeId}"]').click(); return true;`,
  );
  await settle(cdp, opened, '点子图节点上的错误：打开到体素');
  const viaNode = await where();
  report.ok(
    `子图节点上的错误写明是内部的「${voxelLabel}」，点它打开到子图、选中出错的节点、参数红框标在 leafSize 上`,
    typeof err === 'string' &&
      err.startsWith(`${voxelLabel}：`) &&
      JSON.stringify(viaNode) === JSON.stringify(atVoxel),
    JSON.stringify({ err, viaNode }),
  );

  await cdp.eval(
    `const u = window.__lyflow.stores.ui.getState(); u.exitTo(0); u.setSelection([], []); return true;`,
  );
  await nextFrames(cdp);
  await pressKey(cdp, 'F8', 119);
  await settle(cdp, opened, '按 F8：打开到体素');
  report.eq('按 F8：跳到子图里出错的那个节点', await where(), atVoxel);
  await cdp.eval(`window.__lyflow.stores.ui.getState().exitTo(0); return true;`);
}

/** 合成 → 进出子图 → 参数提升，三段共用合成出来的那一张图。要有名字：`pnpm e2e --only subgraph:suiteCompose`
 *  按函数名挑组，原来这里是个匿名箭头函数（name 是空串），挑不出来。 */
async function suiteCompose(cdp, report) {
  const fixture = await composeChecks(cdp, report);
  await suiteNavigate(cdp, report, fixture);
  await suitePromote(cdp, report, fixture);
}

export const subgraphSuites = [
  suiteCompose,
  suiteInnerError,
  suiteShortcuts,
  suiteNested,
  suiteLibrary,
  suitePreview,
  suiteBigGraph,
  suiteNormalsAndPngExport,
];
