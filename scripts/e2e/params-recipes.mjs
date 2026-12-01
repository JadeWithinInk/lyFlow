// 配方的分组：
//
// - 新建两个配方、各改几项、Ctrl+S：磁盘上两个配方文件与 index.json，图文件同时保存；重开后下拉框（默认配方）与值都还原。
// - 外部修改：保存前发现配方文件被外部修改 → 提示覆盖 / 重新载入。
// - 切换配方后运行：结果标成已过时，F5 照常跑完；自动运行开着时切配方照常触发。
// - 失配：越界的配方文件，F5 被拦下并写明原因。
// - 管理：重命名、删除（确认对话框）之后存盘，看磁盘结果。
//
// 配方目录是图文件旁边的 <图名>.recipes/：每组用自己的图名，开始前把上一轮的目录删掉。
// 对话框（起名、确认删除、外部修改的三选一）是编辑器自己画的，照常点。
// Ctrl+S 之前图必须已经有路径（saveGraphTo），否则会弹另存为。

import fs from 'node:fs';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import {
  blurActive,
  buildGraph,
  clickSelector,
  docOf,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  pickRecipe,
  pressCtrl,
  pressF5,
  pressKey,
  replan,
  revealInList as reveal,
  runAndWait,
  saveGraphTo,
  snap,
} from './page.mjs';

// ------------------------------------------------------------ 小工具

/** 当前配方与取值（snapshot().recipe）合上配方集合（snapshot().recipes）。 */
const recipeState = async (cdp) => {
  const s = await snap(cdp);
  return { ...s.recipe, ...s.recipes };
};
const valuesOf = async (cdp, name) =>
  (await recipeState(cdp)).recipes.find((r) => r.name === name)?.values ?? null;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const rowSel = (key) => `[data-testid="prow-${key}"]`;

/** 返回 'ok' 的界面动作（打字、点按钮、对话框）当前提：不是 'ok' 就中断这一组，原因写明卡在哪。 */
async function must(what, action) {
  const r = await action;
  mustOk(r === 'ok', what, r);
}

async function openPanel(cdp, tab) {
  await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    ui.toggleParamPanel(true);
    ui.setParamPanelTab(${lit(tab)});
    return true;
  `);
  await cdp.waitFor(
    `document.querySelector('[data-testid="param-panel"]')?.getAttribute('data-tab') === ${lit(tab)}`,
    { what: `参数面板打开到 ${tab} 页`, timeoutMs: 10_000 },
  );
}

async function closePanel(cdp) {
  await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    ui.setParamPanelTab('nodes');
    ui.setParamPanelMaximized(false);
    ui.toggleParamPanel(false);
    return true;
  `);
}

/** 在一个元素（或它里面第一个 input）里「打字」再失焦：原生 setter + input 事件，失焦才提交。 */
async function typeInto(cdp, selector, text, { inList = true } = {}) {
  if (inList && !(await reveal(cdp, selector))) return 'no-row';
  return cdp.eval(`
    const host = document.querySelector(${lit(selector)});
    const el = host?.matches('input, textarea') ? host : host?.querySelector('input, textarea');
    if (!el) return 'no-input';
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${lit(text)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.blur();
    await new Promise((d) => setTimeout(d, 120));
    return 'ok';
  `);
}

/** 编辑器自己的起名对话框：填名字、点确定。返回 'ok' 或卡在哪。 */
async function answerText(cdp, value, { check = null } = {}) {
  await cdp.waitFor(`!!document.querySelector('[data-testid="modal"][data-kind="text"]')`, {
    what: '起名对话框',
  });
  const r = await typeInto(cdp, '[data-testid="modal-input"]', value, { inList: false });
  if (r !== 'ok') return r;
  if (check !== null) {
    await cdp.eval(`
      const c = document.querySelector('[data-testid="modal-check"]');
      if (c && c.checked !== ${check}) c.click();
      return true;
    `);
  }
  await cdp
    .waitFor(`document.querySelector('[data-testid="modal-ok"]')?.disabled === false`, {
      what: '起名对话框的确定按钮可点',
      timeoutMs: 5_000,
    })
    .catch(() => {});
  const ok = await clickSelector(cdp, '[data-testid="modal-ok"]');
  await cdp
    .waitFor(`!document.querySelector('[data-testid="modal"]')`, {
      what: '起名对话框关上',
      timeoutMs: 5_000,
    })
    .catch(() => {});
  return ok;
}

async function answerChoice(cdp, id) {
  await cdp.waitFor(`!!document.querySelector('[data-testid="modal"][data-kind="choice"]')`, {
    what: '选择对话框',
  });
  return clickSelector(cdp, `[data-testid="modal-choice-${id}"]`);
}

async function newRecipeFromMenu(cdp, name) {
  await clickSelector(cdp, '[data-testid="recipe-toggle"]');
  await clickSelector(cdp, '[data-testid="recipe-new"]');
  return answerText(cdp, name, { check: false });
}

/** 真按 Ctrl+S，等图与配方都存完（两个脏标记都落下）。 */
async function saveByKey(cdp) {
  await blurActive(cdp);
  await pressCtrl(cdp, 'S');
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.snapshot(); return !s.dirty && !s.recipes.dirty; })()`,
    { what: 'Ctrl+S 存完（图与配方都不脏）', timeoutMs: 20_000 },
  );
  await nextFrames(cdp);
}

/** 按 F5，等这次运行被拦下（配方有失配：startRun 直接 failRun，不会有 runId）。返回执行 store 的 error。 */
async function f5Blocked(cdp) {
  await cdp.eval(`window.__lyflow.stores.execution.getState().reset(); return true;`);
  await pressF5(cdp);
  await cdp.waitFor(`window.__lyflow.stores.execution.getState().runStatus === 'error'`, {
    what: '运行被拦下',
  });
  return cdp.eval(`return window.__lyflow.stores.execution.getState().error;`);
}

/** 经 transport 读图、loadDoc（与「打开文件」同一条路：订阅跟着读配方目录），等配方读完。 */
async function reopen(cdp, file) {
  await cdp.eval(`
    const b = window.__lyflow;
    const loaded = await b.transport.loadGraph(${lit(file)});
    b.stores.graph.getState().loadDoc(loaded.doc, ${lit(file)});
    await b.recipes.loaded();
    return true;
  `);
  await nextFrames(cdp);
}

/** 这几组共用的图：gen → 体素 → 直通，gen → 统计离群。
 *  leafSize、直通的 max（改名 cutMax）、meanK 纳入配方；存盘到工作区（有路径才能建配方）。 */
async function recipeGraph(cdp, ws, name) {
  const dir = path.join(ws.dir, `${name}.recipes`);
  fs.rmSync(dir, { recursive: true, force: true });
  await newDoc(cdp);
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(false); return true;`);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 20000, seed: 7 } },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
      { key: 'cut', op: 'filter.passthrough', params: { min: -1, max: 1.2 } },
      { key: 'sor', op: 'filter.statistical_outlier', row: 1 },
    ],
    [
      { from: ['gen', 'cloud'], to: ['voxel', 'cloud'] },
      { from: ['voxel', 'cloud'], to: ['cut', 'cloud'] },
      { from: ['gen', 'cloud'], to: ['sor', 'cloud'] },
    ],
  );
  await cdp.eval(`
    const g = () => window.__lyflow.stores.graph.getState();
    if (g().promoteToGraphParam(${lit(ids.voxel)}, 'leafSize') !== 'leafSize') throw new Error('纳入 leafSize 失败');
    const m = g().promoteToGraphParam(${lit(ids.cut)}, 'max');
    if (!g().renameGraphParam(m, 'cutMax')) throw new Error('改名 cutMax 失败');
    if (g().promoteToGraphParam(${lit(ids.sor)}, 'meanK') !== 'meanK') throw new Error('纳入 meanK 失败');
    return true;
  `);
  const file = path.join(ws.dir, `${name}.lyflow.json`);
  await saveGraphTo(cdp, file);
  await nextFrames(cdp);
  return { ids, file, dir };
}

const recipeFile = (dir, name) => path.join(dir, `${name}.lyflow-recipe.json`);

// ------------------------------------------------------------ 新建、保存与重开

const A = '车型A·左前门';
const B = '车型B·尾门';

async function suiteCreateSaveReopen(cdp, report, ws) {
  report.section(
    '配方：新建两个配方、各改几项、Ctrl+S → 两个配方文件 + index.json，图同时保存；重开后都还原',
  );
  const { ids, file, dir } = await recipeGraph(cdp, ws, '车门缝隙 新建');

  // 对话框开着、焦点不在它里面时按 Delete：画布上选中的节点不能跟着没了（快捷键那边对话框开着时一个都不响）
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection([${lit(ids.voxel)}], []); return true;`,
  );
  await clickSelector(cdp, '[data-testid="recipe-toggle"]');
  await clickSelector(cdp, '[data-testid="recipe-new"]');
  await cdp.waitFor(`!!document.querySelector('[data-testid="modal"][data-kind="text"]')`, {
    what: '起名对话框',
  });
  await blurActive(cdp);
  await pressKey(cdp, 'Delete', 46);
  // 反向断言：按下之后留 150 ms，确认选中的节点没被删
  await sleep(150);
  report.ok(
    '起名对话框开着时按 Delete，画布上选中的节点还在',
    await cdp.eval(
      `return window.__lyflow.stores.graph.getState().doc.nodes.some((n) => n.id === ${lit(ids.voxel)});`,
    ),
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().clearSelection(); return true;`);
  await must('起名对话框：新建配方 A', answerText(cdp, A));
  await openPanel(cdp, 'nodes');
  // 在按节点页被绑定的行上打字：选着配方 → 写进配方
  await must(
    'A：leafSize 第一个分量改成 0.03',
    typeInto(cdp, rowSel(`${ids.voxel}.leafSize`), '0.03'),
  );
  await must('A：cutMax 改成 2.5', typeInto(cdp, `[data-testid="pp-gp-cutMax"]`, '2.5'));
  await must('起名对话框：新建配方 B', newRecipeFromMenu(cdp, B));
  await must('B：meanK 改成 40', typeInto(cdp, rowSel(`${ids.sor}.meanK`), '40'));

  // 设 B 为默认（管理页的按钮），然后真按 Ctrl+S
  await openPanel(cdp, 'recipes');
  await clickSelector(cdp, `[data-testid="mg-item"][data-name=${lit(B)}]`);
  await must('管理页：设 B 为默认', clickSelector(cdp, '[data-testid="mg-default"]'));
  const dotBefore = await cdp.eval(
    `return !!document.querySelector('[data-testid="recipe-dirty"]');`,
  );
  await saveByKey(cdp);

  const disk = {
    files: listDir(dir),
    A: readJson(recipeFile(dir, A)).values,
    B: readJson(recipeFile(dir, B)).values,
    index: readJson(path.join(dir, 'index.json')),
    graphParams: Object.keys(readJson(file).params ?? {}).join(),
  };
  const dotAfter = await cdp.eval(
    `return !!document.querySelector('[data-testid="recipe-dirty"]');`,
  );
  report.eq(
    'Ctrl+S：下拉框的脏标记从亮到灭；配方目录里两个配方文件 + index.json（default 是 B），图文件带着三个图参数一起存下',
    { dot: [dotBefore, dotAfter], ...disk },
    {
      dot: [true, false],
      files: [`${A}.lyflow-recipe.json`, `${B}.lyflow-recipe.json`, 'index.json'].sort(),
      A: { leafSize: [0.03, 0.02, 0.02], cutMax: 2.5 },
      B: { meanK: 40 },
      index: { default: B, order: [A, B] },
      graphParams: 'leafSize,cutMax,meanK',
    },
  );

  // 重开：换一张空图再打开这张
  await newDoc(cdp);
  await reopen(cdp, file);
  const st = await recipeState(cdp);
  report.eq(
    '重开：两个配方按顺序读回，下拉框选中默认配方 B，值还原，不脏',
    {
      names: st.recipes.map((r) => r.name),
      current: st.current,
      shown: await cdp.eval(
        `return document.querySelector('[data-testid="recipe-current"]')?.textContent;`,
      ),
      values: st.recipes.map((r) => r.values),
      dirty: st.dirty || (await snap(cdp)).dirty,
    },
    {
      names: [A, B],
      current: B,
      shown: B,
      values: [{ leafSize: [0.03, 0.02, 0.02], cutMax: 2.5 }, { meanK: 40 }],
      dirty: false,
    },
  );
  await closePanel(cdp);
}

// ------------------------------------------------------------ 外部修改

async function suiteExternalChange(cdp, report, ws) {
  report.section('配方：保存前发现配方文件被外部修改 → 提示覆盖 / 重新载入 / 取消');
  const { dir } = await recipeGraph(cdp, ws, '车门缝隙 编辑');
  await must('起名对话框：新建配方 A', newRecipeFromMenu(cdp, A));
  await pickRecipe(cdp, A);
  await openPanel(cdp, 'nodes');
  await must('A：cutMax 改成 2', typeInto(cdp, `[data-testid="pp-gp-cutMax"]`, '2'));
  await saveByKey(cdp);

  // A 的文件被别人改了，编辑器里也改了 A，Ctrl+S → 提示；先选「重新载入」
  const external = { ...readJson(recipeFile(dir, A)), values: { cutMax: 4.5 } };
  fs.writeFileSync(recipeFile(dir, A), `${JSON.stringify(external, null, 2)}\n`);
  await must('A：cutMax 改成 3.3', typeInto(cdp, `[data-testid="pp-gp-cutMax"]`, '3.3'));
  await blurActive(cdp);
  await pressCtrl(cdp, 'S');
  const prompt = await cdp.eval(`
    for (let i = 0; i < 60; i += 1) {
      const m = document.querySelector('[data-testid="modal"][data-kind="choice"]');
      if (m) return m.textContent;
      await new Promise((d) => setTimeout(d, 100));
    }
    return null;
  `);
  const choices = await cdp.eval(
    `return ['overwrite','reload','cancel'].every((id) => !!document.querySelector('[data-testid="modal-choice-' + id + '"]'));`,
  );
  report.ok(
    '外部修改：Ctrl+S 前弹出「配方文件已被外部修改」并列出文件，给了覆盖 / 重新载入 / 取消三个选项',
    (prompt ?? '').includes('已被外部修改') &&
      (prompt ?? '').includes(`${A}.lyflow-recipe.json`) &&
      choices,
    JSON.stringify({ prompt, choices }),
  );
  await clickSelector(cdp, '[data-testid="modal-choice-reload"]');
  await cdp.waitFor(`!window.__lyflow.snapshot().recipes.dirty`, {
    what: '重新载入之后存完',
    timeoutMs: 15_000,
  });
  report.eq(
    '重新载入：内存里 A 换成磁盘上的版本，磁盘上的文件没被编辑器的版本覆盖',
    { memory: await valuesOf(cdp, A), disk: readJson(recipeFile(dir, A)).values },
    { memory: { cutMax: 4.5 }, disk: { cutMax: 4.5 } },
  );

  // 再来一次，这次选「覆盖」
  fs.writeFileSync(
    recipeFile(dir, A),
    `${JSON.stringify({ ...external, values: { cutMax: 0.5 } }, null, 2)}\n`,
  );
  await must('A：cutMax 改成 3.3', typeInto(cdp, `[data-testid="pp-gp-cutMax"]`, '3.3'));
  await blurActive(cdp);
  await pressCtrl(cdp, 'S');
  await must('外部修改对话框：点「覆盖」', answerChoice(cdp, 'overwrite'));
  await cdp.waitFor(`!window.__lyflow.snapshot().recipes.dirty`, {
    what: '覆盖之后存完',
    timeoutMs: 15_000,
  });
  report.eq('覆盖：磁盘上是编辑器里的版本', readJson(recipeFile(dir, A)).values.cutMax, 3.3);
  await closePanel(cdp);
}

// ------------------------------------------------------------ 切换配方后运行

async function suiteSwitchAndRun(cdp, report, ws) {
  report.section('配方：切换配方后结果过时，F5 照常跑完；自动运行开着时切配方照常触发');
  await recipeGraph(cdp, ws, '车门缝隙 切换');
  await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    g.createRecipe(${lit(A)}); g.createRecipe(${lit(B)});
    g.setRecipeValue(${lit(A)}, 'leafSize', [0.03, 0.03, 0.03]);
    g.setRecipeValue(${lit(B)}, 'cutMax', 0.9);
    return true;
  `);
  await pickRecipe(cdp, A);
  const runA = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(runA.status === 'ok', 'A 下跑一遍：成功', runA.status);
  await pickRecipe(cdp, B);
  await replan(cdp);
  await nextFrames(cdp);
  const stale = (await snap(cdp)).run.stale;
  const runB = await runAndWait(cdp, () => pressF5(cdp));
  report.ok(
    '切到 B：结果标成已过时；F5 在 B 下跑完',
    stale && runB.status === 'ok',
    JSON.stringify({ stale, status: runB.status }),
  );
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(true); return true;`);
  const auto = await runAndWait(cdp, () => pickRecipe(cdp, A));
  report.eq('自动运行开着：切回 A 自动跑了一遍', auto.status, 'ok');
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(false); return true;`);
}

// ------------------------------------------------------------ 失配

async function suiteMismatch(cdp, report, ws) {
  report.section('配方：越界的配方文件，F5 被拦下并写明原因');
  const { file, dir } = await recipeGraph(cdp, ws, '车门缝隙 失配');
  const doc = await docOf(cdp);
  const digest = await cdp.eval(`return window.__lyflow.recipes.specDigest();`);
  const name = '失配-越界';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    recipeFile(dir, name),
    `${JSON.stringify({ schemaVersion: 1, name, graph: { id: doc.id, specDigest: digest }, values: { leafSize: [0.02, 20, 0.00001], meanK: 1 }, updatedAt: '2026-09-24T08:00:00.000Z' }, null, 2)}\n`,
  );
  await reopen(cdp, file);
  await pickRecipe(cdp, name);
  const blocked = await f5Blocked(cdp);
  report.ok(
    '越界配方的运行被阻止，原因写明配方与参数',
    /失配-越界/.test(blocked ?? '') && /leafSize/.test(blocked ?? ''),
    blocked,
  );
  await pickRecipe(cdp, '');
}

// ------------------------------------------------------------ 管理

async function suiteManage(cdp, report, ws) {
  report.section('配方：管理页重命名、删除（确认对话框）后存盘，看磁盘');
  const { dir } = await recipeGraph(cdp, ws, '车门缝隙 管理');
  await openPanel(cdp, 'recipes');
  await clickSelector(cdp, '[data-testid="mg-new"]');
  await must('新建：起名对话框', answerText(cdp, A));
  await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    g.setRecipeValue(${lit(A)}, 'cutMax', 2.2);
    g.createRecipe(${lit(B)});
    return true;
  `);
  await saveByKey(cdp);
  mustOk(fs.existsSync(recipeFile(dir, A)), '新建 → 存盘：A 的文件出现', listDir(dir).join(' | '));

  await clickSelector(cdp, `[data-testid="mg-item"][data-name=${lit(A)}]`);
  await clickSelector(cdp, '[data-testid="mg-rename"]');
  const R = '车型A·左前门（改）';
  await must('重命名：起名对话框', answerText(cdp, R));
  await saveByKey(cdp);
  report.ok(
    '重命名 → 存盘：旧文件没了、新文件在、文件里的 name 与值跟着走',
    !fs.existsSync(recipeFile(dir, A)) &&
      fs.existsSync(recipeFile(dir, R)) &&
      readJson(recipeFile(dir, R)).name === R &&
      readJson(recipeFile(dir, R)).values.cutMax === 2.2,
    listDir(dir).join(' | '),
  );

  await clickSelector(cdp, `[data-testid="mg-item"][data-name=${lit(R)}]`);
  await clickSelector(cdp, '[data-testid="mg-delete"]');
  await must('删除：确认对话框点「删除」', answerChoice(cdp, 'delete'));
  await saveByKey(cdp);
  report.ok(
    '删除 → 存盘：文件没了，另一个配方还在',
    !fs.existsSync(recipeFile(dir, R)) && fs.existsSync(recipeFile(dir, B)),
    listDir(dir).join(' | '),
  );
  await closePanel(cdp);
}

// ------------------------------------------------------------ 收尾

async function suiteCleanup(cdp) {
  await newDoc(cdp);
  await cdp.eval(`window.__lyflow.stores.ui.getState().setAutoRun(true); return true;`);
  await closePanel(cdp);
}

export const paramsRecipesSuites = [
  suiteCreateSaveReopen,
  suiteExternalChange,
  suiteSwitchAndRun,
  suiteMismatch,
  suiteManage,
  suiteCleanup,
];
