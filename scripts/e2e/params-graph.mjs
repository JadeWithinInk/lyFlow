// 图参数成形的分组：
//
// - 右键「纳入配方」：Inspector 的行标成由图参数提供，图参数简表里出现这一项。
// - 子图内部参数纳入：子图参数 + 图参数两级，另一个实例不受影响。
// - 复制路径名带 nodeId；桌面壳放行剪贴板读取。
// - 撤销回到保存点时 dirty 复原，重做又脏。
//
// 右键菜单与输入框走真实 DOM 事件（与 subgraph 的「提升为子图参数」同一个做法）；搭图走 store 的语义化动作。

import path from 'node:path';

import {
  buildGraph,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  openInspectorAdvanced,
  pressCtrl,
  restoreClipboard,
  saveGraphTo,
  select,
  snap,
  stubClipboard,
  undoByKey,
} from './page.mjs';

// ------------------------------------------------------------ 页面侧的小工具

/** 在 Inspector 的参数行上右键，点菜单里的一项。返回 'ok' 或卡在哪一步。 */
async function paramMenu(cdp, param, item) {
  return cdp.eval(`
    const row = document.querySelector('[data-testid="param-${param}"]');
    if (!row) return 'no-row';
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10,
    }));
    await new Promise((done) => setTimeout(done, 120));
    const btn = document.querySelector('[data-testid="${item}"]');
    if (!btn) {
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      return 'no-item';
    }
    btn.click();
    await new Promise((done) => setTimeout(done, 150));
    return 'ok';
  `);
}

/** Inspector 里这一行的样子：是否由图参数提供、标签文字、输入框里显示的值。 */
const rowOf = (cdp, param) =>
  cdp.eval(`
    const row = document.querySelector('[data-testid="param-${param}"]');
    if (!row) return null;
    return {
      graphParam: row.getAttribute('data-graph-param'),
      tag: row.querySelector('[data-testid="param-graph-${param}"]')?.textContent ?? null,
      values: [...row.querySelectorAll('input')].map((i) => i.value),
    };
  `);

const SEED = 60000 + (Date.now() % 9000);

// ------------------------------------------------------------ 纳入配方、复制路径

async function suiteIncludeTopLevel(cdp, report) {
  report.section('普通节点参数右键「纳入配方」——行上与图参数简表里看得到');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 20000, seed: SEED } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
      { key: 'cut', op: 'filter.passthrough', params: { max: 0.8 } },
    ],
    [
      { from: ['gen', 'cloud'], to: ['voxel', 'cloud'] },
      { from: ['voxel', 'cloud'], to: ['cut', 'cloud'] },
    ],
  );

  await select(cdp, ids.voxel);
  await cdp.waitFor(`!!document.querySelector('[data-testid="param-leafSize"]')`, {
    what: 'Inspector 显示体素节点的参数',
    timeoutMs: 10_000,
  });
  const viaMenu = await paramMenu(cdp, 'leafSize', 'param-menu-include');
  mustOk(viaMenu === 'ok', '走真实右键菜单「纳入配方」', viaMenu);
  await nextFrames(cdp);

  const row = await rowOf(cdp, 'leafSize');
  const table = await cdp.eval(`
    return [...document.querySelectorAll('[data-testid="graph-params"] [data-graph-param]')]
      .map((el) => el.getAttribute('data-graph-param'));
  `);
  const gp = (await snap(cdp)).doc.params?.leafSize;
  report.ok(
    '纳入之后：Inspector 这一行标着「由图参数 leafSize 提供」、显示原来的值，图参数简表里出现 leafSize，图参数绑着这个节点参数',
    row?.graphParam === 'leafSize' &&
      (row?.tag ?? '').includes('由图参数 leafSize 提供') &&
      row?.values?.join() === '0.02,0.02,0.02' &&
      table.includes('leafSize') &&
      gp?.binds?.join() === `${ids.voxel}.leafSize`,
    JSON.stringify({ row, table, binds: gp?.binds }),
  );

  report.section('参数右键：复制路径名带 nodeId');
  await select(cdp, ids.cut);
  await cdp.waitFor(
    `!!document.querySelector('[data-testid="param-max"]') && !document.querySelector('[data-testid="param-leafSize"]')`,
    { what: 'Inspector 显示直通滤波的参数', timeoutMs: 10_000 },
  );
  // 主窗口放行了剪贴板读取（bridge/src/lib.rs 的 open_main_window）：真的 readText 马上回来，
  // 不弹「想要查看剪贴板」的框、不挂住。只看它回没回来，不看内容
  const realRead = await cdp.eval(`
    return await Promise.race([
      navigator.clipboard.readText().then(() => 'ok', (e) => 'err:' + (e && e.message)),
      new Promise((r) => setTimeout(() => r('hang'), 1500)),
    ]);`);
  report.ok('读剪贴板不弹权限框、不挂住（桌面壳放行了剪贴板读取）', realRead !== 'hang', realRead);
  // 剪贴板换成页面里的桩（不动用户真的剪贴板），菜单走的还是它自己的那条 copyText
  await stubClipboard(cdp);
  const copied = await paramMenu(cdp, 'max', 'param-menu-path');
  mustOk(copied === 'ok', '右键 → 复制路径名', copied);
  await cdp
    .waitFor(`window.__lyClip !== ''`, { what: '复制路径名写进剪贴板', timeoutMs: 5_000 })
    .catch(() => {});
  report.eq('剪贴板里是「节点.参数」', await cdp.eval(`return window.__lyClip;`), `${ids.cut}.max`);
  await restoreClipboard(cdp);
}

// ------------------------------------------------------------ 子图内部参数纳入配方

async function suiteIncludeInSubgraph(cdp, report) {
  report.section('子图内部参数右键纳入配方 —— 两级提升，另一个实例不变');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 20000, seed: SEED + 1 } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] }, row: 0 },
    ],
    [{ from: ['gen', 'cloud'], to: ['voxel', 'cloud'] }],
  );
  // 合成子图，再复制出第二个实例，两个实例都接上 gen
  const made = await cdp.eval(`
    const g = window.__lyflow.stores.graph;
    const composed = g.getState().composeSubgraph([${lit(ids.voxel)}]);
    const dup = g.getState().duplicateNodes([composed.nodeId]).nodeIds[0];
    const v = g.getState().connect({ node: ${lit(ids.gen)}, port: 'cloud' }, { node: dup, port: 'cloud' });
    return { a: composed.nodeId, b: dup, subgraphId: composed.subgraphId, wired: v.ok };
  `);
  mustOk(made.wired && made.a !== made.b, '两个实例共用同一份子图定义', made);

  await cdp.eval(`
    window.__lyflow.stores.ui.getState().enterSubgraph({ nodeId: ${lit(made.a)}, subgraphId: ${lit(made.subgraphId)} });
    return true;
  `);
  await cdp.waitFor(`!!document.querySelector('[data-testid="node-${ids.voxel}"]')`, {
    what: '画布进到子图里、内部的体素节点挂上',
    timeoutMs: 10_000,
  });
  await select(cdp, ids.voxel);
  await cdp.waitFor(`!!document.querySelector('[data-testid="param-leafSize"]')`, {
    what: 'Inspector 显示子图里体素节点的参数',
    timeoutMs: 10_000,
  });
  // minPointsPerVoxel 在「高级」组里，Inspector 默认收起
  await openInspectorAdvanced(cdp);
  const includedInner = await paramMenu(cdp, 'minPointsPerVoxel', 'param-menu-include');
  mustOk(includedInner === 'ok', '在实例 A 里右键内参 → 纳入配方', includedInner);

  const s = await snap(cdp);
  const sp = s.doc.subgraphs[made.subgraphId].params.find((p) => p.name === 'minPointsPerVoxel');
  const gp = s.doc.params?.minPointsPerVoxel;
  const instanceB = s.doc.nodes.find((n) => n.id === made.b)?.params ?? {};
  await openInspectorAdvanced(cdp);
  const inner = await rowOf(cdp, 'minPointsPerVoxel');
  report.ok(
    '两级提升：子图定义里多了绑着内参的提升参数、图参数绑在实例 A 上、实例 B 上没写任何东西，子图里这一行标着由图参数提供',
    sp?.binds?.[0]?.node === ids.voxel &&
      gp?.binds?.join() === `${made.a}.minPointsPerVoxel` &&
      Object.keys(instanceB).length === 0 &&
      inner?.graphParam === 'minPointsPerVoxel',
    JSON.stringify({ sp, gp, instanceB, inner }),
  );

  await cdp.eval(`window.__lyflow.stores.ui.getState().exitTo(0); return true;`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="node-${made.a}"]')`, {
    what: '画布回到顶层',
    timeoutMs: 10_000,
  });
}

// ------------------------------------------------------------ 撤销回到保存点

async function suiteDirtyAfterUndo(cdp, report, ws) {
  report.section('撤销回到保存点时 dirty 复原');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, [{ key: 'gen', op: 'gen.synthetic' }], []);
  await saveGraphTo(cdp, path.join(ws.dir, '图参数 保存点.lyflow.json'));
  await nextFrames(cdp);
  // ● 在当前工作流的标签上（图与配方合并的 dirty）
  const marker = () =>
    cdp.eval(
      `return !!document.querySelector('[data-testid="flow-tab-select"][aria-selected="true"] [data-testid="flow-tab-dirty"]');`,
    );
  const saved = [(await snap(cdp)).dirty, await marker()];
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().setParam(${lit(ids.gen)}, 'seed', 99); return true;`,
  );
  await nextFrames(cdp);
  const edited = [(await snap(cdp)).dirty, await marker()];
  await undoByKey(cdp);
  report.eq(
    '存盘后不脏、改一下就脏，Ctrl+Z 回到保存点：dirty 复原、工作流标签上的 ● 消失（[dirty, ●]）',
    { saved, edited, undone: [(await snap(cdp)).dirty, await marker()] },
    { saved: [false, false], edited: [true, true], undone: [false, false] },
  );
  await cdp.eval(`
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return true;
  `);
  await pressCtrl(cdp, 'Y');
  await cdp
    .waitFor(`window.__lyflow.snapshot().dirty === true`, {
      what: 'Ctrl+Y 重做之后变脏',
      timeoutMs: 5_000,
    })
    .catch(() => {});
  report.eq('Ctrl+Y 重做：又脏了', (await snap(cdp)).dirty, true);
}

export const paramsGraphSuites = [
  suiteIncludeTopLevel,
  suiteIncludeInSubgraph,
  suiteDirtyAfterUndo,
];
