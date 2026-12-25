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
  report.section('缓存复用：改中间节点只标它和下游过时、重跑只算它们');

  await cdp.eval(`await window.__lyflow.transport.clearCache(); return true;`);
  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await runAndWait(cdp, () => pressF5(cdp));

  await cdp.eval(`
    window.__lyflow.stores.graph.getState()
      .setParam(${lit(ids.voxel)}, 'leafSize', [0.05, 0.05, 0.05]);
    return true;
  `);
  await replan(cdp);
  const staleView = await cdp.eval(`
    return {
      stale: document.querySelectorAll('.lyflow-node.lyflow-is-stale').length,
      gen: document.querySelector('[data-testid="node-${ids.gen}"]')?.getAttribute('data-stale') ?? null,
      toolbar: !!document.querySelector('.lyflow-toolbar__stat--stale'),
    };
  `);
  const rerun = await runAndWait(cdp, () => pressF5(cdp));
  report.ok(
    '改 voxel 参数：画布上恰好两个虚线框、上游不连坐、工具栏显示「已过时」；重跑时上游命中缓存、voxel 与下游重算',
    staleView.stale === 2 &&
      staleView.gen === '0' &&
      staleView.toolbar &&
      rerun.nodes[ids.gen]?.state === 'skipped' &&
      rerun.nodes[ids.voxel]?.state === 'done' &&
      rerun.nodes[ids.tail]?.state === 'done',
    JSON.stringify({ staleView, nodes: rerun.nodes }),
  );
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
  report.section('静音透传；在连线上插入、删除中间节点、替换算子、Tab 续接');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await waitForNodes(cdp, ids);

  // Ctrl+M 静音。这是 change 动作，要进撤销栈。
  await select(cdp, ids.voxel);
  await pressCtrl(cdp, 'M');
  await settle(
    cdp,
    `document.querySelector('[data-testid="node-${ids.voxel}"]')?.getAttribute('data-bypass') === '1'`,
    'Ctrl+M 之后节点标成静音',
  );
  const muteUndo = await cdp.eval(`return window.__lyflow.snapshot().undoLabel;`);
  const muted = await runAndWait(cdp, () => pressF5(cdp));
  report.ok(
    'Ctrl+M 静音：画布标出、进撤销栈；运行时它标 skipped、原因是静音',
    muteUndo === '静音节点' &&
      muted.nodes[ids.voxel]?.state === 'skipped' &&
      muted.nodes[ids.voxel]?.bypassed === true,
    JSON.stringify({ muteUndo, voxel: muted.nodes[ids.voxel] }),
  );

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
  // 焦点给它。以前 Tab 不管选中的节点：放在鼠标处，自动连线在几个来源之间挑不出就不接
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
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${genId}"] .lyflow-node__head`));
  await settle(cdp, `${SELECTED}.has(${lit(genId)})`, '真点选中了 gen');
  await pressKey(cdp, 'Tab', 9);
  await settle(cdp, SEARCH_READY, 'Tab 打开搜索弹层');
  const branchNote = await cdp.eval(
    `return document.querySelector('.lyflow-search-popup__input')?.placeholder ?? null;`,
  );
  await typeQuery(cdp, '随机采样', 'filter.random_sample');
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
    return { node: out.doc.nodes.find(x => x.id === 's'),
             dirty: b.stores.graph.getState().dirty, undo: s.undoLabel,
             diags: (s.validation['s'] ?? []).map(d => ({ kind: d.kind, severity: d.severity, notes: d.notes?.length ?? 0 })) };
  `);
  report.ok(
    '旧图原样打开：参数与 opVersion 不改、不标脏、没有撤销记录；节点 s 带 error 级迁移诊断与手动修改说明',
    loaded.node?.params?.count === 777 &&
      loaded.node?.opVersion === '1.0.0' &&
      loaded.dirty === false &&
      loaded.undo === null &&
      loaded.diags.some((d) => d.kind === 'migration' && d.severity === 'error' && d.notes > 0),
    JSON.stringify(loaded),
  );

  await cdp.waitFor(`!!document.querySelector('[data-testid="node-invalid-s"]')`, {
    timeoutMs: 5000,
    what: '旧节点在画布上标红',
  });
  const codes = await domOf(cdp, '[data-testid="node-invalid-s"]', "el.getAttribute('data-codes')");
  await select(cdp, 's');
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="inspector-migration-notes"] li')`,
    '检查器列出手动修改说明',
  );
  const notes = await domOf(
    cdp,
    '[data-testid="inspector-migration-notes"]',
    "el.querySelectorAll('li').length",
  );
  report.ok(
    '画布上旧节点标红（码是 migration），检查器逐条列出手动修改说明',
    (codes ?? '').split(',').includes('migration') &&
      notes === loaded.diags.find((d) => d.kind === 'migration')?.notes,
    JSON.stringify({ codes, notes }),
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
    '运行被拒：状态是 error、节点 s 没有跑完；图仍未改动，磁盘上的旧图一个字节都没变',
    run === true &&
      after.status === 'error' &&
      after.sState !== 'done' &&
      after.dirty === false &&
      fs.readFileSync(fixture, 'utf8') === before,
    JSON.stringify(after),
  );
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
  const newTarget = await centerOf(
    cdp,
    `[data-testid="port-${ids.crop}-cloud"] .react-flow__handle`,
  );
  mustOk(Boolean(newTarget), '找到新的落点端口', JSON.stringify(newTarget));
  await edited(cdp, () => dragMouse(cdp, anchor, newTarget, { steps: 18 }), '拖线头改接');

  const after = await cdp.eval(`
    const s = window.__lyflow.snapshot();
    return { edges: s.doc.edges, undoLabel: s.undoLabel };
  `);
  report.ok(
    '重连端点没被上游节点盖住；拖离输入端改接到另一个端口，一条撤销「改接连线」',
    String(hit).includes('edgeupdater') &&
      after.edges.length === 1 &&
      after.edges[0].to.node === ids.crop &&
      after.undoLabel === '改接连线',
    JSON.stringify({ hit, after }),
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
  mustOk(Boolean(plan), '拿到拖动的起止点');
  const freeAt = await cdp.eval(
    `return window.__lyflow.snapshot().doc.nodes.find((n) => n.id === ${lit(ids.free)}).ui.position;`,
  );
  const pastBeforeDrag = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await edited(cdp, () => dragMouse(cdp, plan.grab, plan.drop, { steps: 20 }), '把节点拖到连线上');

  const edges = await cdp.eval(`return window.__lyflow.snapshot().doc.edges;`);
  // 拖动与插入一条撤销：以前先记「移动节点」再记一条插入，Ctrl+Z 一次节点还插在线上
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回拖到线上');
  const back = await cdp.eval(`
    const d = window.__lyflow.snapshot().doc;
    return { edges: d.edges.map((e) => e.from.node + '>' + e.to.node), at: d.nodes.find((n) => n.id === ${lit(ids.free)}).ui.position,
             past: window.__lyflow.stores.graph.getState().past.length };
  `);
  report.ok(
    '拖到连线上自动插入到中间（原来那条边没了）；Ctrl+Z 一次：原来那条边回来、节点回到拖之前的地方',
    edges.length === 2 &&
      edges.some((e) => e.to.node === ids.free) &&
      edges.some((e) => e.from.node === ids.free) &&
      JSON.stringify(back) ===
        JSON.stringify({ edges: [`${ids.gen}>${ids.crop}`], at: freeAt, past: pastBeforeDrag }),
    JSON.stringify({ edges, back }),
  );
}

// ------------------------------------------------------------ 搜索接上

async function suiteDropToSearch(cdp, report) {
  report.section('连线中途松手 → 搜索面板 → 自动接上；松在已接线的输入上换来源');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [{ key: 'gen', op: 'gen.synthetic', params: { pointCount: 1000 } }],
    [],
  );
  await waitForNodes(cdp, ids);
  await normalizeZoom(cdp);
  await placeAtScreen(cdp, { [ids.gen]: { x: 40, y: 60 } });

  const source = await centerOf(cdp, `[data-testid="port-${ids.gen}-cloud"] .react-flow__handle`);
  mustOk(Boolean(source), '找到源端口');
  const pastBeforePick = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().past.length;`,
  );
  await dragMouse(cdp, source, { x: source.x + 320, y: source.y + 160 }, { steps: 14 });
  await settle(cdp, `!!document.querySelector('.lyflow-search-popup')`, '松手在空白处弹出搜索面板');
  const popup = await cdp.eval(`return window.__lyflow.stores.ui.getState().searchPopup;`);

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
  // 加节点与接线一条撤销：以前两条，Ctrl+Z 一次线没了、节点还在
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤掉新节点与连线');
  const undone = await cdp.eval(
    `const d = window.__lyflow.snapshot().doc; return { nodes: d.nodes.length, edges: d.edges.length, past: window.__lyflow.stores.graph.getState().past.length };`,
  );
  report.ok(
    '从端口拖到空白处松手：弹出记着来源端口的搜索面板，选体素后新节点接上那个端口；Ctrl+Z 一次节点与线一起撤掉',
    popup?.pendingFrom?.node === ids.gen &&
      popup?.pendingFrom?.port === 'cloud' &&
      doc.nodes.length === 2 &&
      doc.edges.length === 1 &&
      doc.edges[0].from.node === ids.gen &&
      JSON.stringify(undone) === JSON.stringify({ nodes: 1, edges: 0, past: pastBeforePick }),
    JSON.stringify({ popup, edges: doc.edges, undone }),
  );

  const extra = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { voxel: g.addNode('filter.voxel_grid', { x: 0, y: 0 }), merge: window.__lyflow.stores.graph.getState().addNode('util.merge', { x: 0, y: 0 }) };
  `);
  const dropBox = await canvasBox(cdp);
  await placeAtScreen(cdp, {
    [ids.gen]: { x: 40, y: 60 },
    [extra.voxel]: { x: Math.round(dropBox.w * 0.5), y: 40 },
    [extra.merge]: { x: Math.round(dropBox.w * 0.5), y: Math.round(dropBox.h * 0.45) },
  });
  await settle(cdp, shown([ids.gen, extra.voxel, extra.merge]), '体素与合并点云画出来了');
  await nextFrames(cdp);
  const wired = () =>
    cdp.eval(
      `return window.__lyflow.snapshot().doc.edges.map((e) => e.from.node + '>' + e.to.node + '.' + e.to.port);`,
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
  report.ok(
    '真拖动后位置吸到 8 px 网格；Ctrl+L 把三个节点排成从左到右、进了撤销栈',
    pos.x % 8 === 0 &&
      pos.y % 8 === 0 &&
      xs[0] < xs[1] &&
      xs[1] < xs[2] &&
      String(laid.undoLabel).includes('整理'),
    JSON.stringify({ pos, xs, undoLabel: laid.undoLabel }),
  );
}

// ------------------------------------------ 编辑与输入

async function suiteEditing(cdp, report) {
  report.section(
    '空画布添加、折叠改名、拖动改值、框选拖动与删除、平移与右键菜单、剪贴板、按键焦点、快捷键面板',
  );

  await newDoc(cdp);
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.7 });
  // 视口刚定死、面板还在重排：按钮位置连续两次读数不变了再点，否则落点会错开按钮
  let addAt = null;
  for (let i = 0; i < 30; i += 1) {
    const now = await centerOf(cdp, '[data-testid="canvas-add-operator"]');
    if (now && addAt && now.x === addAt.x && now.y === addAt.y) break;
    addAt = now;
    await nextFrames(cdp);
  }
  await clickAt(cdp, addAt);
  const addOpened = await settle(
    cdp,
    `!!document.querySelector('.lyflow-search-popup__input')`,
    '空画布的添加按钮打开算子搜索',
  );
  await pressEscape(cdp);
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  const hintGone = await settle(
    cdp,
    `!document.querySelector('[data-testid="canvas-empty-hint"]')`,
    '有了节点空画布提示消失',
  );
  report.ok(
    '真点空画布的添加按钮打开算子搜索；有了节点空画布提示消失',
    addOpened && hintGone,
    JSON.stringify({ addOpened, hintGone }),
  );
  await select(cdp, ids.voxel);
  await nextFrames(cdp);

  await pressCtrl(cdp, 'E');
  const collapsed = await settle(
    cdp,
    `!!document.querySelector('[data-testid="node-collapsed-${ids.voxel}"]')`,
    'Ctrl+E 折叠节点',
  );
  await pressCtrl(cdp, 'E');
  const expanded = await settle(
    cdp,
    `!document.querySelector('[data-testid="node-collapsed-${ids.voxel}"]')`,
    '再按 Ctrl+E 展开节点',
  );

  const head = await steadyCenter(
    cdp,
    `[data-testid="node-${ids.voxel}"] .lyflow-node__head`,
    '展开后的体素标题停稳、点得着',
  );
  mustOk(Boolean(head), '展开后的体素标题点得着');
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
  report.ok(
    'Ctrl+E 折叠、再按一次展开；双击标题改名写进 ui.title',
    collapsed && expanded && renamed === '粗降采样',
    JSON.stringify({ collapsed, expanded, renamed }),
  );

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
  mustOk(Boolean(dragTarget), '找到可拖动的数字框');
  const undoBefore = await cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`);
  await edited(
    cdp,
    () => dragMouse(cdp, dragTarget, { x: dragTarget.x + 80, y: dragTarget.y }, { steps: 16 }),
    '拖动数字框改值',
  );
  const dragged = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    return { value: g.doc.nodes.find(n => n.id === ${lit(ids.gen)}).params.pointCount, past: g.past.length };
  `);
  // 拖完紧接着按 Ctrl+Z：撤得掉，框里也回到原值。以前拖完焦点留在框里，Ctrl+Z 落进输入框、什么也没撤
  await edited(cdp, () => pressCtrl(cdp, 'z'), '拖完按 Ctrl+Z');
  const undoneDrag = await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const el = document.querySelector('[data-testid="param-drag-pointCount"]');
    return { value: g.doc.nodes.find(n => n.id === ${lit(ids.gen)}).params.pointCount, past: g.past.length,
             shown: el?.value ?? null, focused: document.activeElement === el };
  `);
  report.ok(
    '数字框水平拖动改了数值、整段一条撤销；紧接着按 Ctrl+Z 撤掉这一下，框里回到 30000、焦点不在框里',
    dragged.value !== 30000 &&
      dragged.past - undoBefore === 1 &&
      JSON.stringify(undoneDrag) ===
        JSON.stringify({ value: 30000, past: undoBefore, shown: '30000', focused: false }),
    JSON.stringify({ dragged, undoneDrag }),
  );

  await pressCtrl(cdp, 'f', ['shift']); // 先看全图：gen 与 voxel 都在屏幕上
  // 视口动画：看全图的取景动画，没有可等的「播完」信号
  await sleep(500);
  const posOf = (id) =>
    cdp.eval(
      `return window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(id)}).ui.position;`,
    );
  const pastLen = () => cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`);

  // 框选 gen 与 voxel（从左上角外面的空白处拖到右下角外面），再拖那个选区。
  // 框的两个角都要离画布边 48 px 以上：框选时指针进了离边 40 px 那一圈，React Flow 会自动平移画布
  // （autoPanOnSelection），算好的框就套不住节点了。先缩小一点给四周留出地方
  await normalizeZoom(cdp, 0.7);
  const box = await cdp.eval(`
    const flow = document.querySelector('.react-flow').getBoundingClientRect();
    const clear = (x, y) => x - flow.left >= 48 && flow.right - x >= 48 && y - flow.top >= 48 && flow.bottom - y >= 48;
    const rects = ${lit([ids.gen, ids.voxel])}.map((id) => document.querySelector('[data-testid="node-' + id + '"]').getBoundingClientRect());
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
  // 框选之后选中的节点照样点得着：以前 React Flow 的选区框盖在它们上面，端口拖不出线、运行按钮点不着、右键双击都没反应
  const reach = await cdp.eval(`
    const g = '[data-testid="node-${ids.gen}"]';
    const hit = (sel) => { const e = document.querySelector(sel); if (!e) return 'missing'; const b = e.getBoundingClientRect();
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return top?.closest('.react-flow__nodesselection-rect') ? 'selection-rect' : (top?.closest(g) ? 'node' : String(top?.className ?? null)); };
    return { head: hit(g + ' .lyflow-node__head'), port: hit(g + ' .react-flow__handle.source') };
  `);
  const genHeadSel = await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`);
  const b0 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel), past: await pastLen() };
  await edited(
    cdp,
    () => dragMouse(cdp, genHeadSel, { x: genHeadSel.x + 48, y: genHeadSel.y + 32 }, { steps: 12 }),
    '拖选中的节点',
  );
  const b1 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel), past: await pastLen() };
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回拖动');
  const b2 = { gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) };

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
  await edited(cdp, () => pressCtrl(cdp, 'z'), 'Ctrl+Z 撤回删除');
  const restored = await docCount();
  report.ok(
    '框选 gen 与 voxel：都选上、仍点得着；拖其中一个两个一起挪、一条撤销，Ctrl+Z 都回去；Delete 连同相连的边一起删、一条撤销、选中清空，Ctrl+Z 都回来',
    boxed.includes(ids.gen) &&
      boxed.includes(ids.voxel) &&
      reach.head === 'node' &&
      reach.port === 'node' &&
      b1.gen.x !== b0.gen.x &&
      b1.voxel.x !== b0.voxel.x &&
      b1.past - b0.past === 1 &&
      JSON.stringify(b2) === JSON.stringify({ gen: b0.gen, voxel: b0.voxel }) &&
      del.gone &&
      del.edges < beforeDel.edges &&
      del.past - beforeDel.past === 1 &&
      del.selected === 0 &&
      restored.nodes === beforeDel.nodes &&
      restored.edges === beforeDel.edges,
    JSON.stringify({ boxed, reach, b0, b1, b2, beforeDel, del, restored }),
  );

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
  const panned =
    Math.abs(v1.x - v0.x - 60) <= 2 &&
    Math.abs(v1.y - v0.y - 40) <= 2 &&
    JSON.stringify({ gen: await posOf(ids.gen), voxel: await posOf(ids.voxel) }) ===
      JSON.stringify(panPositions);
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
  const afterRight = { viewport: await vpAt(), node: await posOf(ids.gen) };
  report.ok(
    '左键从空白处拖：画布平移、节点不动；右键在节点上拖：画布与节点都不动',
    panned && JSON.stringify(afterRight) === JSON.stringify(beforeRight),
    JSON.stringify({ v0, v1, beforeRight, afterRight }),
  );
  await pressEscape(cdp);

  // 右键菜单：Esc 收起；在菜单外面（检查器上）按下鼠标也收起。以前 Esc 不管它，只有点画布才收
  await clickAt(cdp, await centerOf(cdp, `[data-testid="node-${ids.gen}"] .lyflow-node__head`), {
    button: 'right',
  });
  const menuShown = await settle(cdp, `!!${NODE_MENU}`, '右键单击节点弹出节点菜单');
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
  const menuAfterOutside = await anyMenu();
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
    '右键单击节点弹菜单；Esc 收起，在检查器上点一下也收起；画布下沿的节点上右键，菜单整个在窗口里',
    menuShown &&
      !menuAfterEsc &&
      !menuAfterOutside &&
      menuBox != null &&
      menuBox.left >= 0 &&
      menuBox.top >= 0 &&
      menuBox.right <= menuBox.vw &&
      menuBox.bottom <= menuBox.vh,
    JSON.stringify({ menuShown, menuAfterEsc, menuAfterOutside, menuBox }),
  );
  await pressEscape(cdp);
  await settle(cdp, `!${NODE_MENU}`, 'Esc 收起节点菜单');

  // 复制粘贴走系统剪贴板（另一个窗口、重开之后也粘得进来）。系统剪贴板换成页面里的桩（stubClipboard）：
  // 这里要验的是「写的是什么、粘的是哪一份」，不该动用户真的剪贴板
  await stubClipboard(cdp);
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}, ${lit(ids.voxel)}], []);
    return true;
  `);
  await nextFrames(cdp);
  const clipHasNodes = `(() => { try { return JSON.parse(window.__lyClip).kind === 'lyflow.nodes'; } catch { return false; } })()`;
  await pressCtrl(cdp, 'c');
  await settle(cdp, clipHasNodes, 'Ctrl+C 写进剪贴板');
  const copied = await cdp.eval(`
    try { const v = JSON.parse(window.__lyClip); return { kind: v.kind, nodes: v.nodes.length }; } catch { return null; }
  `);
  const countNodes = () =>
    cdp.eval(`return window.__lyflow.stores.graph.getState().doc.nodes.length;`);
  const before = await countNodes();
  // 清掉应用内的那一份：粘进来的只能是系统剪贴板里的
  await cdp.eval(`window.__lyflow.stores.ui.setState({ clipboard: null }); return true;`);
  await edited(cdp, () => pressCtrl(cdp, 'v'), 'Ctrl+V 粘回两个节点');
  const pastedTwo = (await countNodes()) - before;
  // 文本编辑器里复制来的整张图也认
  await cdp.eval(`
    window.__lyClip = JSON.stringify({ schemaVersion: 1, id: 'clip', nodes: [{ id: 'p', op: 'gen.synthetic', ui: { position: { x: 0, y: 0 } } }], edges: [] });
    return true;
  `);
  await edited(cdp, () => pressCtrl(cdp, 'v'), 'Ctrl+V 粘进整张图的 JSON');
  const pastedDoc = (await countNodes()) - before;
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
  // 内容是从 paste 事件里拿的：readText 在 WebView2 里会弹权限框，没人点就一直挂着，Ctrl+V 什么也粘不上
  const clipReads = await cdp.eval(`return window.__lyClipReads;`);
  // 鼠标停在检查器上按 Ctrl+V：节点落在画布里（画布中间），不落到检查器底下。以前照鼠标的位置算，粘出来看不见
  await cdp.eval(`
    window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return true;
  `);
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
  report.ok(
    'Ctrl+C 往系统剪贴板写带标记的 JSON；Ctrl+V 从系统剪贴板粘回两个节点、整张图的 JSON 也认，撤销后选中不留 id，不调 readText；鼠标停在检查器上粘的落在画布里',
    copied?.kind === 'lyflow.nodes' &&
      copied.nodes === 2 &&
      pastedTwo === 2 &&
      pastedDoc === 3 &&
      pastedSel.length === 1 &&
      afterUndo.added === 2 &&
      afterUndo.stale.length === 0 &&
      clipReads === 0 &&
      landed?.insideX === true &&
      landed.insideY === true,
    JSON.stringify({ copied, pastedTwo, pastedDoc, pastedSel, afterUndo, clipReads, landed }),
  );
  await restoreClipboard(cdp);

  // 键盘焦点在控件上：Tab / Space 归控件（挪焦点、按下去），不开算子搜索；空白处 Tab 照样开搜索。焦点在勾选框上
  // Ctrl+Z 照样撤销。以前 Tab / Space 一律开搜索（键盘按不了工具栏的按钮），勾选框、滑块又当成输入框，快捷键全被拦
  await cdp.eval(
    `if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true;`,
  );
  await pressKey(cdp, 'Tab', 9);
  const tabSearch = await settle(
    cdp,
    `!!document.querySelector('.lyflow-search-popup')`,
    '空白处 Tab 打开搜索',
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
  const spaceButton = await cdp.eval(
    `return { menu: !!document.querySelector('[data-testid="library-menu"]'), search: !!document.querySelector('.lyflow-search-popup') };`,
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
    '空白处按 Tab 开算子搜索；焦点在工具栏按钮上按 Space 按下它、不开搜索；焦点在勾选框上 Space 勾掉它、Ctrl+Z 撤回来',
    tabSearch &&
      spaceButton.menu &&
      !spaceButton.search &&
      c1.value === false &&
      c1.past === c0.past + 1 &&
      c2.value === c0.value &&
      c2.past === c0.past,
    JSON.stringify({ tabSearch, spaceButton, c0, c1, c2 }),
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
      mouse: [...el.querySelectorAll('[data-testid^="mouse-gestures-"]')].map((g) => g.querySelectorAll('li').length),
    };
  `);
  report.ok(
    '? 打开快捷键面板：列着键表，还有画布、预览两组鼠标用法',
    Boolean(sheet) && sheet.rows >= 20 && sheet.mouse.length === 2,
    JSON.stringify(sheet),
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().setHelpOpen(false); return true;`);
}

// ------------------------------------------------- 面板、最近文件、备份

async function checkWindowChrome(cdp, report) {
  const chrome = await cdp.eval(`
    return {
      decorated: await window.__TAURI_INTERNALS__.invoke('plugin:window|is_decorated', { label: 'main' }),
      buttons: document.querySelectorAll('.lyflow-flow-tabs--titlebar .window-controls button').length,
      height: document.querySelector('.lyflow-flow-tabs--titlebar')?.getBoundingClientRect().height,
    };
  `);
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
  const maxed = await maximized();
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
  const restoredWin = !(await maximized());
  await clickAt(cdp, await centerOf(cdp, '[data-testid="window-minimize"]'));
  await cdp.waitFor(
    `await window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized', { label: 'main' })`,
    { what: '最小化原生窗口' },
  );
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
  report.ok(
    '自定义标题栏去掉系统装饰、带三个窗口按钮；按钮最大化、双击标题栏还原、按钮最小化原生窗口',
    chrome.decorated === false &&
      chrome.buttons === 3 &&
      chrome.height === 44 &&
      maxed &&
      restoredWin,
    JSON.stringify({ chrome, maxed, restoredWin }),
  );
}

async function suitePanels(cdp, report, ws) {
  report.section('窗口、拓扑锁、备份恢复、关窗口与工作流标签、浏览器默认行为、未存盘备份');

  await newDoc(cdp);
  await checkWindowChrome(cdp, report);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 2000 } },
      { key: 'voxel', op: 'filter.voxel_grid' },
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
    const navVisible = await cdp.eval(
      `return ['nav-parameters','nav-logs','nav-help'].every(id=>{const b=document.querySelector('[data-testid="'+id+'"]');return b && b.getBoundingClientRect().width>0;});`,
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
    const lockKept = await cdp.eval(
      `const g=window.__lyflow.stores.graph.getState();return g.topologyLocked && g.doc === window.__navigationLockBefore.doc;`,
    );
    report.ok(
      '拓扑锁：隐藏节点/工作流入口，参数、日志、帮助仍可见；参数与日志可展开收起，锁状态和文档不变',
      navVisible && lockKept,
      JSON.stringify({ navVisible, lockKept }),
    );
  } finally {
    await cdp.eval(
      `const b=window.__lyflow,s=window.__navigationLockBefore;b.stores.graph.getState().setTopologyLocked(s.locked);b.stores.graph.setState({past:s.past,future:s.future});b.stores.ui.setState(s.ui);delete window.__navigationLockBefore;return true;`,
    );
  }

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

  // 备份：写一份比正文新的 `<file>~`，backup_status 要认出来
  await cdp.eval(`
    const b = window.__lyflow;
    await b.transport.writeBackup(${lit(graphPath)}, b.stores.graph.getState().doc);
    return true;
  `);
  mustOk(fs.existsSync(`${graphPath}~`), '备份文件写出来了', `${graphPath}~`);
  fs.utimesSync(`${graphPath}~`, new Date(), new Date(Date.now() + 60_000));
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
  const keptOnEsc = fs.existsSync(`${graphPath}~`);
  await openRecentAndAsk();
  await clickAt(cdp, await centerOf(cdp, '[data-testid="modal-choice-discard"]'));
  await cdp.waitFor(`window.__lyflow.stores.graph.getState().filePath === ${lit(graphPath)}`, {
    timeoutMs: 10_000,
    what: '丢弃备份后打开正文',
  });
  report.ok(
    '从空画布的最近打开里点有新备份的图：编辑器里问「恢复 / 丢弃 / 取消」；按 Esc 不打开、备份留着；选「丢弃备份」删掉备份、打开正文（没标改动）',
    /恢复备份.*丢弃备份，打开上次保存的.*取消（备份留着）/.test(asked) &&
      backupEsc.path === null &&
      !backupEsc.modal &&
      keptOnEsc &&
      !fs.existsSync(`${graphPath}~`) &&
      (await cdp.eval(`return window.__lyflow.stores.graph.getState().dirty;`)) === false,
    JSON.stringify({ asked, backupEsc, keptOnEsc }),
  );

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

  // 关窗口前问一句（app/src/closeGuard.ts）。原生对话框脚本点不了，tauri 的 invoke 也换不掉（只读属性），
  // 所以经 devbridge 换个对话框走一遍「要不要关」；监听装没装上、destroy 有没有权限另外查
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', 9);
    return true;
  `);
  await settle(cdp, `window.__lyflow.stores.graph.getState().dirty`, '改了参数、图标成没存');
  const guardInstalled = await cdp.eval(`return window.__lyflow.shell.closeGuardInstalled();`);
  await clickAt(cdp, await centerOf(cdp, '[data-testid="window-close"]'));
  await cdp.waitFor(`!!document.querySelector('[data-testid="modal-choice-cancel"]')`, {
    what: '标题栏关闭经过未保存确认',
  });
  await clickAt(cdp, await centerOf(cdp, '[data-testid="modal-choice-cancel"]'));
  const titlebarCancel = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().dirty && !document.querySelector('[data-testid="modal"]');`,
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
  const closing = {
    cancel: await shouldClose('cancel'),
    discard: { ...(await shouldClose('discard')), file: savedSeed() },
    save: { ...(await shouldClose('save')), file: savedSeed() },
    clean: await shouldClose(null),
  };
  // Alt+F4 不经过页面里的点击，正在打字的框不会先失焦：图是干净的，但框里的字还没进图
  await cdp.eval(
    `document.querySelector('[data-testid="param-drag-pointCount"]').focus(); return true;`,
  );
  await pressKey(cdp, 'a', 65, ['ctrl']);
  await cdp.send('Input.insertText', { text: '1357' });
  closing.typing = {
    ...(await shouldClose('cancel')),
    pointCount: await cdp.eval(
      `return window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(ids.gen)}).params.pointCount;`,
    ),
  };
  // 有监听时 tauri 不自己关、由 JS 来 destroy：壳得有这个权限，没有的话点 × 就再也关不掉。
  // 拿一个不存在的窗口名真调一次：权限不够是 ACL 先拒，够了才走到「找不到窗口」
  const destroyCheck = await cdp.eval(`
    try {
      await window.__TAURI_INTERNALS__.invoke('plugin:window|destroy', { label: 'lyflow-e2e-no-such-window' });
      return 'ok';
    } catch (e) { return String(e); }
  `);
  report.ok(
    '有没存的改动时点 ×：问「保存 / 不保存 / 取消」——取消不关、不保存关且文件不动、保存先存盘再关；没改动直接关不问，框里有没提交的字先提交再问；壳有 destroy 窗口的权限',
    guardInstalled === true &&
      titlebarCancel === true &&
      JSON.stringify(closing) ===
        JSON.stringify({
          cancel: { asked: true, close: false, dirty: true },
          discard: { asked: true, close: true, dirty: true, file: seedOnDisk },
          save: { asked: true, close: true, dirty: false, file: 9 },
          clean: { asked: false, close: true, dirty: false },
          typing: { asked: true, close: false, dirty: true, pointCount: 1357 },
        }) &&
      !/not allowed|denied|permission/i.test(destroyCheck),
    JSON.stringify({ guardInstalled, titlebarCancel, closing, destroyCheck }),
  );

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
  const newTab = {
    added: (await tabIds()).length === beforeTabs.length + 1,
    path: (await tabState()).path,
    bgDirty: await cdp.eval(`return !document.querySelector('[data-testid="modal"]') &&
      !!document.querySelector('[data-testid="flow-tab"][data-id="${originalTab}"] [data-testid="flow-tab-dirty"]');`),
  };
  const backgroundClose = await shouldClose('cancel');
  const afterBgClose = { active: await activeTab(), tabs: await tabIds() };
  await selectTab(originalTab);
  const switchedBack = await tabState();
  await edited(cdp, () => pressCtrl(cdp, 'z'), '切回原标签后 Ctrl+Z');
  const tabUndo = await tabState();
  await edited(cdp, () => pressCtrl(cdp, 'z', ['shift']), 'Ctrl+Shift+Z 重做');
  await selectTab(emptyTab);
  await selectTab(originalTab);
  const redone = await tabState();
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
  const reopened = {
    sameTabs: JSON.stringify(await tabIds()) === JSON.stringify(beforeDuplicate),
    active: await activeTab(),
    seed: (await tabState()).seed,
    modal: await cdp.eval(`return !!document.querySelector('[data-testid="modal"]');`),
  };
  report.ok(
    '改了参数点新建：不问保存、新增空白标签、原图未保存留在后台；关窗口仍问后台的、取消保留全部标签；切回原标签参数与撤销栈都在、撤销作用于它；再打开同一路径只激活已有标签',
    newTab.added &&
      newTab.path === null &&
      newTab.bgDirty &&
      backgroundClose.asked &&
      !backgroundClose.close &&
      afterBgClose.active === emptyTab &&
      JSON.stringify(afterBgClose.tabs) === JSON.stringify([...beforeTabs, emptyTab]) &&
      JSON.stringify(switchedBack) === JSON.stringify(beforeNew) &&
      tabUndo.seed === 9 &&
      tabUndo.past === beforeNew.past - 1 &&
      JSON.stringify(redone) === JSON.stringify(beforeNew) &&
      reopened.sameTabs &&
      reopened.active === originalTab &&
      reopened.seed === 11 &&
      !reopened.modal,
    JSON.stringify({
      newTab,
      backgroundClose,
      afterBgClose,
      beforeNew,
      switchedBack,
      tabUndo,
      redone,
      reopened,
    }),
  );

  await tabButton('flow-tab-close', originalTab);
  await pickChoice('cancel');
  await settle(cdp, `!document.querySelector('[data-testid="modal"]')`, '选取消关掉对话框');
  await nextFrames(cdp);
  const keptOnCancel = { ids: await tabIds(), state: await tabState() };
  await tabButton('flow-tab-close', originalTab);
  await pickChoice('save');
  await cdp.waitFor(
    `!document.querySelector('[data-testid="flow-tab"][data-id="${originalTab}"]')`,
    { timeoutMs: 5000, what: '保存后关闭工作流标签' },
  );
  const closedSaved = {
    file: savedSeed(),
    emptyKept: (await tabIds()).includes(emptyTab),
    active: await activeTab(),
  };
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
  report.ok(
    '关闭未保存标签：取消则标签和改动都在；保存先写入原文件再移除标签；不保存则关闭、磁盘保留上次保存的参数',
    JSON.stringify(keptOnCancel) === JSON.stringify({ ids: beforeDuplicate, state: beforeNew }) &&
      closedSaved.file === 11 &&
      closedSaved.emptyKept &&
      closedSaved.active === emptyTab &&
      savedSeed() === 11,
    JSON.stringify({ keptOnCancel, closedSaved, disk: savedSeed() }),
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
  const reloadMark = await cdp.eval(`return window.__lyReloadMark ?? null;`);
  await pressEscape(cdp);
  // 别的浏览器快捷键也挡（编辑器不接键的时候按下去，弹的是「网页另存为」、打印、浏览器的查找条）。合成事件发在 <html> 上：
  // 壳的挡板挂在 window 的捕获阶段收得到，编辑器的两个监听（根元素上的、body 上的）都收不到 —— 不会真去保存、开查找
  const blocked = await cdp.eval(`
    const fire = (init) => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      document.documentElement.dispatchEvent(ev);
      // 配一次 keyup：React Flow 记着按下的键，只按不松会让后面的 Ctrl 多选认不出来
      document.documentElement.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, ...init }));
      return ev.defaultPrevented;
    };
    return { save: fire({ key: 's', ctrlKey: true }), print: fire({ key: 'p', ctrlKey: true }), find: fire({ key: 'f', ctrlKey: true }),
             f3: fire({ key: 'F3' }), back: fire({ key: 'ArrowLeft', altKey: true }), plainS: fire({ key: 's' }), zoom: fire({ key: '=', ctrlKey: true }) };
  `);
  report.ok(
    'Ctrl+R、搜索面板开着时的 F5 不重新载入页面；浏览器快捷键（另存为、打印、查找、后退）挡掉，普通按键与缩放不挡',
    reloadMark === 7 &&
      JSON.stringify(blocked) ===
        JSON.stringify({
          save: true,
          print: true,
          find: true,
          f3: true,
          back: true,
          plainS: false,
          zoom: false,
        }),
    JSON.stringify({ reloadMark, blocked }),
  );

  // 没存过盘的图也定时备份（lib/autosave.ts；逻辑的单测在 packages/editor/test/autosave.test.ts）：
  // 这里验真的 app data 位置与真的写盘（app data 是 harness 给这次运行专用的目录，收尾时整个删掉）
  await newDoc(cdp);
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().addNode('gen.synthetic', { x: 0, y: 0 }); return true;`,
  );
  const untitled = await cdp.eval(`return await window.__lyflow.autosave.untitledPath();`);
  await cdp.eval(`await window.__lyflow.autosave.tick(); return true;`);
  const written = fs.existsSync(UNTITLED_BACKUP);
  await newDoc(cdp); // 相当于重开 app：一张空白的新图
  const back = await cdp.eval(`
    const ok = await window.__lyflow.autosave.restoreUntitled();
    await new Promise((d) => setTimeout(d, 100));
    const g = window.__lyflow.stores.graph.getState();
    return { ok, nodes: g.doc.nodes.length, path: g.filePath, dirty: g.dirty, title: document.title };
  `);
  await cdp.eval(`await window.__lyflow.autosave.discardUntitled(); return true;`);
  report.ok(
    '没存过盘的图备份在 app data 里：走一拍真的写出 ~ 文件；重开后换上是一个节点、没有路径、标题带 *；删掉之后文件没了',
    typeof untitled === 'string' &&
      path.isAbsolute(untitled) &&
      `${untitled}~` === UNTITLED_BACKUP &&
      written &&
      back.ok &&
      back.nodes === 1 &&
      back.path === null &&
      back.dirty &&
      / \* — LyFlow$/.test(back.title) &&
      !fs.existsSync(UNTITLED_BACKUP),
    JSON.stringify({ untitled, written, back }),
  );
}

// ------------------------------------------------------------ 3D 视图

const VIEWER_PREFS_KEY = 'lyflow.viewer.display';

async function suiteViewer(cdp, report) {
  report.section('3D 视图：着色与色带、钉住、导出 PNG、选看哪个点云输出');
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
    ],
    [{ from: ['gen', 'cloud'], to: ['voxel', 'cloud'] }],
  );
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '先跑一次', run.status);

  const view = await selectAndReadViewer(cdp, ids.gen);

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
  report.ok(
    '3D 视图画出了点；着色切到高度、色带可切换',
    view.count > 0 && view.hasCanvas && shaded === 'height' && ramped === 'gray',
    JSON.stringify({ view, shaded, ramped }),
  );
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

  // 钉住：钉住 gen 之后选中 voxel，视图不该切过去
  await cdp.eval(`document.querySelector('[data-testid="viewer-pin"]').click(); return true;`);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-pinned') === '1'`,
    '点钉住',
  );
  const pinned = await domOf(cdp, '.lyflow-viewer', "el.getAttribute('data-pinned')");
  await select(cdp, ids.voxel);
  // 反向断言：选了别的节点之后等一会儿，确认视图没切过去
  await sleep(600);
  const stayed = await domOf(cdp, '.lyflow-viewer', "el.getAttribute('data-node')");
  await cdp.eval(`document.querySelector('[data-testid="viewer-pin"]').click(); return true;`);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(ids.voxel)}`,
    '取消钉住后视图跟到 voxel',
    10_000,
  );
  const followed = await domOf(cdp, '.lyflow-viewer', "el.getAttribute('data-node')");
  report.ok(
    '点钉住后选别的节点视图不切换；取消钉住后立刻跟随选中',
    pinned === '1' && stayed === ids.gen && followed === ids.voxel,
    JSON.stringify({ pinned, stayed, followed }),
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
  await setVal('viewer-port', 'rest');
  await cdp
    .waitFor(
      `document.querySelector('.lyflow-viewer .lyflow-viewer__count')?.textContent.replace(/\D/g, '').endsWith(${lit(String(nRest))})`,
      { timeoutMs: 10_000, what: '预览换成 rest 的点云' },
    )
    .catch(() => {});
  const pRest = await portView();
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
  const pSel = await portView();
  // 从接在 rest 上的那条线开连线查看器，点「在主 3D 视图打开」：主视图钉住 pick、看的是 rest。
  // 开窗时拿不到 WebGL 上下文：编辑器还在，窗口里写原因
  const restEdge = await cdp.eval(`
    return window.__lyflow.stores.graph.getState().doc.edges.find((e) => e.from.node === ${lit(sp.pick)} && e.from.port === 'rest')?.id ?? null;
  `);
  const noWebgl = await cdp.eval(`
    const canvas = HTMLCanvasElement.prototype;
    const getContext = canvas.getContext;
    const consoleError = console.error;
    const doc = window.__lyflow.stores.graph.getState().doc;
    canvas.getContext = function (type, ...rest) {
      return type === 'webgl2' ? null : getContext.call(this, type, ...rest);
    };
    // three 抛错之前自己先往控制台写一条，不算进「没有控制台报错」
    console.error = (...args) => {
      if (!String(args[0]).startsWith('THREE.WebGLRenderer')) consoleError(...args);
    };
    try {
      window.__lyflow.stores.peek.getState().open({ edgeId: ${lit(restEdge)}, path: [], from: { node: ${lit(sp.pick)}, port: 'rest' },
        screen: { x: 260, y: 160 }, view: 'cloud3d' });
      await new Promise((d) => setTimeout(d, 500));
    } finally {
      canvas.getContext = getContext;
      console.error = consoleError;
    }
    return {
      editor: !!document.querySelector('.lyflow-viewer'),
      reason: /WebGL/.test(document.querySelector('[data-testid="edge-peek"] [data-testid="peek-cloud-status"]')?.textContent ?? ''),
      docKept: window.__lyflow.stores.graph.getState().doc === doc,
    };
  `);
  mustOk(noWebgl.editor, '拿不到 WebGL 上下文时编辑器没被卸掉', JSON.stringify(noWebgl));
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
  report.ok(
    '多个点云输出：预览栏下拉框默认 selected，换到 rest 画 rest 的点；检查器里真点 selected 那一行换回来；连线查看器（rest 那条线）拿不到 WebGL 上下文时写原因、图不动，点「在主 3D 视图打开」：主视图钉住 pick、看 rest',
    JSON.stringify({ p0, pRest, pSel, noWebgl, mainView }) ===
      JSON.stringify({
        p0: { port: 'selected', total: nSel },
        pRest: { port: 'rest', total: nRest },
        pSel: { port: 'selected', total: nSel },
        noWebgl: { editor: true, reason: true, docKept: true },
        mainView: { node: sp.pick, port: 'rest' },
      }),
    JSON.stringify({ p0, pRest, pSel, noWebgl, mainView, nSel, nRest }),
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

  await pressKey(cdp, 'm', 77);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-measuring') === '1' && !!document.querySelector('[data-testid="measure-readout"]')`,
    '按 M 开测量工具',
  );
  const on = await readMeasure(cdp);

  const center = await centerOf(cdp, '[data-testid="viewer3d-canvas"]');
  const first = await clickUntilPicked(
    cdp,
    center,
    async () => (await readMeasure(cdp)).count === 1,
  );
  mustOk(Boolean(first), '在画面中心附近点中了一个点');
  const one = await readMeasure(cdp);

  await dragMouse(cdp, { x: center.x + 40, y: center.y }, { x: center.x + 100, y: center.y + 30 });
  // 反向断言：拖完等一会儿，确认没有多选出一个点
  await sleep(300);
  const afterDrag = (await readMeasure(cdp)).count;

  const second = await clickUntilPicked(
    cdp,
    { x: center.x - 50, y: center.y + 20 },
    async () => (await readMeasure(cdp)).count === 2,
  );
  mustOk(Boolean(second), '又点中了第二个点');
  const two = await readMeasure(cdp);
  report.ok(
    '按 M 开测量：单击选出 P1；拖动转视角不算选点；再单击得到两点距离与 Δ',
    on.on === '1' &&
      on.readout &&
      on.count === 0 &&
      one.p1?.length === 3 &&
      JSON.stringify(one.rows) === JSON.stringify(['p1']) &&
      afterDrag === 1 &&
      two.dist > 0 &&
      two.rows.includes('dist') &&
      two.rows.includes('delta'),
    JSON.stringify({ on, one, afterDrag, two }),
  );

  await cdp.eval(`window.__lyflow.stores.ui.getState().setViewerMode("2d"); return true;`);
  await settle(
    cdp,
    `!!document.querySelector('[data-testid="measure-readout"] .lyflow-measure-readout__row[data-key="distXY"]')`,
    '2D 剖面下读数多一行',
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
  // 等相机阻尼停下再当基准。按渲染帧数等，不按时间 —— 窗口被挡住时帧会被节流，隔一段时间读两次相同不代表停了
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
  const maxOk =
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
    restored.buf === beforeMax.buf;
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
  report.ok(
    '预览最大化：真点按钮占满工作区、WebGL 跟着变大、2D 转心与测量点不动、Delete 不删看不见的节点，Esc 还原原来的宽度；焦点在节点上按 Shift+Space 最大化、Esc 还原，选中与预览都不丢',
    maxOk &&
      JSON.stringify({ byKey, afterEsc }) ===
        JSON.stringify({
          byKey: { max: true, selected: [ids.gen], viewer: ids.gen },
          afterEsc: { max: false, selected: [ids.gen] },
        }),
    JSON.stringify({ beforeMax, maxed, fill, keptNodes, measuredMax, restored, byKey, afterEsc }),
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
  const cleared = (await readMeasure(cdp)).count;
  const cam2 = await cameraOf();
  // 阻尼的尾巴还会挪个千分之一（没有新的一帧时读数停在半路）：按 1 cm 比。重新取景挪的是米级
  const sameCam = (a, b) =>
    a.target === b.target &&
    a.pos !== null &&
    b.pos !== null &&
    a.pos.split(',').every((v, i) => Math.abs(Number(v) - Number(b.pos.split(',')[i])) <= 0.01);
  await pressKey(cdp, 'm', 77);
  await settle(
    cdp,
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-measuring') === '0' && !document.querySelector('[data-testid="measure-readout"]')`,
    '再按 M 关掉测量工具',
  );
  const off = await readMeasure(cdp);
  report.ok(
    '同一节点重跑：两个点位留着、标「云已更新」；换节点测量清掉；重跑与换到同一坐标系的 voxel 后相机位置与转心都没动；再按 M 关掉工具',
    stale.count === 2 &&
      stale.stale === '1' &&
      cleared === 0 &&
      cam0.pos !== null &&
      cam0.target !== null &&
      sameCam(cam1, cam0) &&
      sameCam(cam2, cam0) &&
      off.on === '0' &&
      !off.readout,
    JSON.stringify({ stale, cleared, cam0, cam1, cam2, off }),
  );
}

// ---------------------------------------------------------- Shift+F5 精确运行

async function suiteRunToSelected(cdp, report) {
  report.section('Shift+F5 与多选浮动条精确运行到选中节点');

  await newDoc(cdp);
  await setViewport(cdp, { x: 0, y: 0, zoom: 0.7 });
  const ids = await buildGraph(cdp, CHAIN_NODES, CHAIN_EDGES);
  await select(cdp, ids.voxel);
  const run = await runAndWait(cdp, () => pressShiftF5(cdp));
  report.ok(
    '选中 voxel 按 Shift+F5：运行 ok，目标就是它，下游没进计划',
    run.status === 'ok' &&
      JSON.stringify(run.targets) === JSON.stringify([ids.voxel]) &&
      run.nodes[ids.tail] === undefined,
    JSON.stringify({ status: run.status, targets: run.targets, nodes: Object.keys(run.nodes) }),
  );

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
  await cdp.waitFor(
    `!!document.querySelector('[data-testid="selection-toolbar"] [data-testid="selection-run"]')`,
    { timeoutMs: 4000, what: '两个节点选中后出现多选运行浮动条' },
  );
  const selectionRun = await centerOf(cdp, '[data-testid="selection-run"]');
  mustOk(selectionRun != null, '浮动条运行按钮可以真实点击');
  const floated = await runAndWait(cdp, () => clickAt(cdp, selectionRun));
  const kept = await cdp.eval(
    `return [...window.__lyflow.stores.ui.getState().selectedNodes].sort();`,
  );
  report.ok(
    'Ctrl+单击多选两个节点，真点浮动条运行：targets 正是它们、计划不含选区外下游、运行 ok，多选仍保留',
    JSON.stringify(selected) === JSON.stringify([picked.gen, picked.voxel].sort()) &&
      JSON.stringify([...floated.targets].sort()) === JSON.stringify(selected) &&
      JSON.stringify(Object.keys(floated.nodes).sort()) === JSON.stringify(selected) &&
      floated.status === 'ok' &&
      JSON.stringify(kept) === JSON.stringify(selected),
    JSON.stringify({
      selected,
      targets: floated.targets,
      nodes: Object.keys(floated.nodes),
      status: floated.status,
      kept,
    }),
  );
}

async function suiteExamples(cdp, report) {
  report.section('示例：复制到 app data 后打开、运行，改动保留，关掉标签后恢复原样');

  await newDoc(cdp);
  await cdp.eval(
    `const nav = document.querySelector('[data-testid="nav-flows"]'); if (nav.getAttribute('aria-expanded') !== 'true') nav.click(); return true;`,
  );
  const exampleSel = '[data-testid="library-example"][data-id="flatness"]';
  const resetSel = '[data-testid="library-example-reset"][data-id="flatness"]';
  await settle(
    cdp,
    `!!document.querySelector(${lit(exampleSel)})`,
    'SDK 的示例清单列出平面度',
    10_000,
  );
  await clickAt(cdp, await centerOf(cdp, exampleSel));
  await cdp.waitFor(
    `(window.__lyflow.stores.graph.getState().filePath ?? '').endsWith('flatness.lyflow.json')`,
    { timeoutMs: 10_000, what: '打开平面度示例的副本' },
  );
  const graphPath = await cdp.eval(`return window.__lyflow.stores.graph.getState().filePath;`);
  const original = fs.readFileSync(graphPath, 'utf8');
  const run = await runAndWait(cdp, async () =>
    clickAt(cdp, await centerOf(cdp, '[data-testid="run-button"]')),
  );
  const copyDir = path.join(path.dirname(UNTITLED_BACKUP), 'examples', 'flatness');
  report.ok(
    '点开示例：图和点云复制到 app data 的 examples/flatness，副本按图里的相对路径运行成功',
    path.dirname(graphPath) === copyDir &&
      fs.existsSync(path.join(copyDir, 'flatness-plate.pcd')) &&
      run.status === 'ok',
    JSON.stringify({ graphPath, copyDir, status: run.status }),
  );

  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam('judge', 'nominal', 1e-6); return true;`,
  );
  await pressCtrl(cdp, 's');
  await settle(cdp, `!window.__lyflow.stores.graph.getState().dirty`, '改过的示例存盘');
  const edited = fs.readFileSync(graphPath, 'utf8');
  await settle(cdp, `!!document.querySelector(${lit(resetSel)})`, '复制过的示例出现恢复按钮');
  await clickAt(cdp, await centerOf(cdp, resetSel));
  const blocked = await cdp.waitFor(
    `document.querySelector('[data-testid="toast"]')?.textContent ?? null`,
    { timeoutMs: 5000, what: '正开着时恢复被拦下' },
  );
  const keptWhileOpen = fs.readFileSync(graphPath, 'utf8') === edited;

  const tab = await cdp.eval(
    `return document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"]')?.dataset.id ?? null;`,
  );
  mustOk(tab != null, '示例有工作流标签');
  await clickAt(cdp, await centerOf(cdp, `[data-testid="flow-tab-close"][data-id="${tab}"]`));
  await settle(
    cdp,
    `window.__lyflow.stores.graph.getState().filePath !== ${lit(graphPath)}`,
    '关掉示例标签',
  );
  await clickAt(cdp, await centerOf(cdp, resetSel));
  await cdp.waitFor(`!!document.querySelector('[data-testid="modal-choice-reset"]')`, {
    what: '恢复原样前确认',
  });
  await clickAt(cdp, await centerOf(cdp, '[data-testid="modal-choice-reset"]'));
  await cdp.waitFor(`window.__lyflow.stores.graph.getState().filePath === ${lit(graphPath)}`, {
    timeoutMs: 10_000,
    what: '恢复后重新打开示例',
  });
  report.ok(
    '改过并存盘的示例：开着时“恢复原样”只提示先关标签、副本不动；关掉标签后确认恢复，副本回到附带的原件',
    edited !== original &&
      /正开着/.test(blocked) &&
      keptWhileOpen &&
      fs.readFileSync(graphPath, 'utf8') === original,
    JSON.stringify({ blocked, keptWhileOpen }),
  );
}

export const editorCoreSuites = [
  suiteCache,
  suiteParallel,
  suiteBypassReroute,
  suiteMigration,
  suiteSnap,
  suiteReconnect,
  suiteInsertOnEdge,
  suiteDropToSearch,
  suiteLayout,
  suiteEditing,
  suitePanels,
  suiteExamples,
  suiteViewer,
  suiteMeasure,
  suiteRunToSelected,
];
