// 参数面板的分组：
//
// - 面板开关（工具栏按钮 / Ctrl+Shift+P）、真鼠标拖宽、窄窗口让位、最大化与还原；画布选中 ↔ 面板定位双向联动。
// - 真键盘改数字框（回车提交、Esc 撤回）、下拉框里 Ctrl+Z、真鼠标拖曲线控制点；运行后 core 收到的就是改过的值（echo）。
// - advanced 默认折叠；visibleWhen / enabledWhen 随另一个参数的改动即时生效。
// - 真键盘输入搜索词，列表只剩匹配的行，Esc 清空。
// - 子图定义行有「N 个实例共享」标记，在一个实例下改定义，另一个实例跟着变。
// - ROI 缩略图 →「拖框」进 2D 拖框视图，真鼠标拖框，参数变，一次撤销还原。
//
// test.param_showcase 只在 LYFLOW_TEST_OPS=1 时注册进 core（harness.mjs 起 app 时设）。
// 面板的行是虚拟化的：要操作的行先 reveal（滚到它挂上为止），再走真实 DOM 事件；指针手势用 CDP 的真鼠标。

import fs from 'node:fs';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import { ROOT } from './harness.mjs';
import {
  blurActive,
  buildGraph,
  docOf,
  dragMouse,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  placeAtScreen,
  rightPaneFill,
  pressCtrl,
  pressF5,
  pressKey,
  revealInList as reveal,
  runAndWait,
  snap,
  undoByKey,
} from './page.mjs';

const SHOW = 'test.param_showcase';
const PANEL_WIDTH_KEY = 'lyflow.paramPanel.width';

// ------------------------------------------------------------ 页面侧的小工具

const paramsOf = async (cdp, id) => (await docOf(cdp)).nodes.find((n) => n.id === id)?.params ?? {};

async function openPanel(cdp) {
  await cdp.eval(`window.__lyflow.stores.ui.getState().toggleParamPanel(true); return true;`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="pp-list"]')`, {
    what: '参数面板挂上',
  });
  await nextFrames(cdp);
}

/** 收尾：面板关掉、视图还原，别影响后面的分组。 */
async function resetPanel(cdp) {
  await cdp.eval(`
    const ui = window.__lyflow.stores.ui.getState();
    ui.setParamPanelMaximized(false);
    ui.toggleParamPanel(false);
    ui.setPanelViewerOpen(false);
    ui.setViewerMode('3d');
    ui.setPath([]);
    return true;
  `);
  await cdp.waitFor(`!document.querySelector('[data-testid="param-panel"]')`, {
    what: '参数面板关上',
    timeoutMs: 5_000,
  });
}

/** 在一行里的某个输入框里「打字」再失焦：原生 value setter + input 事件（React 才看得见），失焦才提交。 */
async function typeIn(cdp, rowSel, text, { index = 0, tag = 'input' } = {}) {
  if (!(await reveal(cdp, rowSel))) return 'no-row';
  return cdp.eval(`
    const row = document.querySelector(${lit(rowSel)});
    const el = row?.querySelectorAll(${lit(tag)})[${index}];
    if (!el) return 'no-input';
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${lit(text)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.blur();
    await new Promise((d) => setTimeout(d, 80));
    return 'ok';
  `);
}

/** 真按键：聚焦 selector 指的输入框、全选、打字。 */
async function focusAndType(cdp, selector, text) {
  const found = await cdp.eval(`
    const el = document.querySelector(${lit(selector)});
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.focus();
    return true;
  `);
  if (!found) return false;
  await pressKey(cdp, 'a', 65, ['ctrl']);
  await cdp.send('Input.insertText', { text });
  return true;
}

/** 行里的下拉框选一项（原生 setter + change 事件）。 */
async function chooseIn(cdp, rowSel, value, selector = 'select') {
  if (!(await reveal(cdp, rowSel))) return 'no-row';
  return cdp.eval(`
    const el = document.querySelector(${lit(rowSel)})?.querySelector(${lit(selector)});
    if (!el) return 'no-select';
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${lit(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((d) => setTimeout(d, 80));
    return 'ok';
  `);
}

/** 点一个元素（先 reveal 它所在的行）。 */
async function clickIn(cdp, rowSel, selector = null) {
  if (!(await reveal(cdp, rowSel))) return 'no-row';
  return cdp.eval(`
    const row = document.querySelector(${lit(rowSel)});
    const el = ${selector ? `row?.querySelector(${lit(selector)})` : 'row'};
    if (!el) return 'no-target';
    el.click();
    await new Promise((d) => setTimeout(d, 80));
    return 'ok';
  `);
}

/** 真鼠标点一下屏幕上的一个点。 */
async function mouseClick(cdp, p) {
  const common = { x: p.x, y: p.y, button: 'left', clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...common });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...common });
  await nextFrames(cdp);
}

const panelMounted = `!!document.querySelector('[data-testid="param-panel"]')`;

async function pressCtrlShiftP(cdp) {
  const was = await cdp.eval(`return ${panelMounted};`);
  await pressKey(cdp, 'P', 80, ['ctrl', 'shift']);
  await cdp
    .waitFor(`${panelMounted} !== ${was}`, { what: 'Ctrl+Shift+P 开合参数面板', timeoutMs: 5_000 })
    .catch(() => {});
}

const rowSel = (key) => `[data-testid="prow-${key}"]`;

/** 一个 showcase 节点接在 gen 后面（ROI 的底图、echo 都要跑一遍）。 */
async function showcaseGraph(cdp, { seed = 11, extra = [] } = {}) {
  await newDoc(cdp);
  return buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 8000, seed } },
      { key: 'show', op: SHOW },
      ...extra,
    ],
    [{ from: ['gen', 'cloud'], to: ['show', 'cloud'] }],
  );
}

/** 把虚拟化列表从头滚到尾，收齐所有挂过的行的键（gp:名字 / 节点.参数）。 */
async function listedKeys(cdp) {
  return cdp.eval(`
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const list = document.querySelector('[data-testid="pp-list"]');
    const keys = new Set();
    list.scrollTop = 0;
    await frame();
    for (let i = 0; i < 400; i += 1) {
      for (const el of list.querySelectorAll('.lyflow-prow')) {
        const gp = el.getAttribute('data-graph-param');
        const id = el.getAttribute('data-testid');
        keys.add(id.startsWith('pp-gp-') ? 'gp:' + gp : id.slice('prow-'.length));
      }
      if (list.scrollTop + list.clientHeight >= list.scrollHeight - 1) break;
      list.scrollTop += Math.max(80, list.clientHeight * 0.7);
      await frame();
    }
    list.scrollTop = 0;
    return [...keys].sort();
  `);
}

// ------------------------------------------------------------ 面板开关与联动

async function suiteLayout(cdp, report) {
  report.section('参数面板：开关、拖宽、窄窗口、最大化与还原；画布 ↔ 面板联动');
  await resetPanel(cdp);
  const hasOp = await cdp.eval(
    `return !!window.__lyflow.stores.manifest.getState().operatorsById.get(${lit(SHOW)});`,
  );
  mustOk(hasOp, 'test.param_showcase 没注册：起 app 时要 LYFLOW_TEST_OPS=1');

  // 六个节点，面板的列表足够长，才验得出「画布选中 → 面板滚过去」
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 4000 } },
      { key: 's1', op: SHOW },
      { key: 's2', op: SHOW },
      { key: 's3', op: SHOW, row: 1 },
      { key: 's4', op: SHOW, row: 1 },
      { key: 's5', op: SHOW, row: 1 },
    ],
    [{ from: ['gen', 'cloud'], to: ['s1', 'cloud'] }],
  );
  await cdp.eval(`localStorage.removeItem(${lit(PANEL_WIDTH_KEY)}); return true;`);

  const dom = () =>
    cdp.eval(`
      const r = (sel) => { const el = document.querySelector(sel); if (!el) return null;
        const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), x: Math.round(b.left) }; };
      return {
        panel: !!document.querySelector('[data-testid="param-panel"]'),
        inspector: !!document.querySelector('.lyflow__inspector'),
        pressed: document.querySelector('[data-testid="nav-parameters"]')?.getAttribute('aria-pressed'),
        right: r('[data-testid="right-pane"]'),
        canvas: r('.lyflow__canvas'),
        sidebar: r('.lyflow__sidebar'),
        navOpen:
          document.querySelector('[data-testid="navigation-rail"] [aria-expanded="true"]')?.dataset
            .testid ?? null,
      };
    `);

  await blurActive(cdp);
  await pressCtrlShiftP(cdp);
  const opened = await dom();
  await pressCtrlShiftP(cdp);
  const closed = await dom();
  await cdp.eval(`document.querySelector('[data-testid="nav-parameters"]').click(); return true;`);
  await cdp
    .waitFor(panelMounted, { what: '「参数」按钮打开面板', timeoutMs: 5_000 })
    .catch(() => {});
  let d = await dom();
  report.ok(
    'Ctrl+Shift+P 打开面板、Inspector 不显示，再按关上、Inspector 回来；左侧导航「参数」按钮也能打开',
    opened.panel &&
      !opened.inspector &&
      opened.pressed === 'true' &&
      !closed.panel &&
      closed.inspector &&
      d.panel &&
      !d.inspector &&
      d.pressed === 'true',
    JSON.stringify({ opened, closed, nav: d }),
  );
  const width0 = d.right.w;

  // 拖宽：真鼠标拖分栏把手 120 px。画布最窄留 320，画布让不出 120 时往窄里拖
  const handle = await cdp.eval(`
    const b = document.querySelector('[data-testid="right-splitter"]').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  `);
  const room = d.canvas.w - 320;
  const delta = room >= 120 + 6 ? 120 : -120;
  await dragMouse(cdp, handle, { x: handle.x - delta, y: handle.y }, { steps: 10 });
  d = await dom();
  const width1 = d.right.w;
  report.ok(
    `真鼠标拖分栏：面板宽度变了约 ${delta} px`,
    Math.abs(width1 - width0 - delta) <= 6,
    `${width0} → ${width1}（画布可让 ${room}）`,
  );

  // 窗口窄了（1920 屏半屏贴靠是 960，桌面窗口最小 900）：两侧到最窄还放不下，左侧侧栏（节点 / 工作流面板）自动收起，画布留够 320、
  // 参数面板不出窗口；这时点导航栏打开侧栏仍收着并提示。拉回来侧栏照原样回来，两侧还是记住的宽度
  if (d.navOpen === null) {
    await cdp.eval(`document.querySelector('[data-testid="nav-nodes"]').click(); return true;`);
    await nextFrames(cdp);
    d = await dom();
  }
  const sidebarWide = d.sidebar?.w ?? 0;
  const navWide = d.navOpen;
  mustOk(sidebarWide > 0 && navWide !== null, '窄窗口之前侧栏开着', d);
  const { w: vw0, h: vh } = await cdp.eval(
    `return { w: window.innerWidth, h: window.innerHeight };`,
  );
  /** 窄到 900，点一下导航栏想打开侧栏，记下那一刻的布局与提示，再拉回原宽。 */
  const narrowAndClick = async () => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 900,
      height: vh,
      deviceScaleFactor: 0,
      mobile: false,
    });
    await cdp.waitFor(`window.innerWidth === 900`, { what: '视口窄到 900', timeoutMs: 5_000 });
    await nextFrames(cdp);
    const narrow = await dom();
    await cdp.eval(`window.__lyflow.stores.ui.getState().hideToast(); return true;`);
    await cdp.eval(`document.querySelector('[data-testid="${navWide}"]').click(); return true;`);
    await nextFrames(cdp);
    const clicked = await dom();
    const hint = await cdp.eval(`return window.__lyflow.stores.ui.getState().toast?.text ?? null;`);
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.waitFor(`window.innerWidth === ${vw0}`, { what: '视口宽度复原', timeoutMs: 5_000 });
    await nextFrames(cdp);
    return { narrow, clicked, hint, back: await dom() };
  };
  const open = await narrowAndClick();
  report.ok(
    '窗口窄到 900：侧栏自动收起，画布留够 320、参数面板整个在窗口里；点开侧栏仍收着、提示加宽窗口',
    open.narrow.sidebar.w === 0 &&
      open.narrow.navOpen === null &&
      open.narrow.canvas.w >= 318 &&
      open.narrow.right.x + open.narrow.right.w <= 901 &&
      open.clicked.sidebar.w === 0 &&
      open.clicked.right.w === open.narrow.right.w &&
      /窗口太窄/.test(open.hint ?? ''),
    JSON.stringify({ narrow: open.narrow, clicked: open.clicked, hint: open.hint }),
  );

  // 侧栏先被用户关上、再窄到 900 时点开：同样仍收着并提示（关着时没算作「自动收起」也要提示）。拉回来按点的那个展开
  await cdp.eval(`document.querySelector('[data-testid="${navWide}"]').click(); return true;`);
  await nextFrames(cdp);
  mustOk((await dom()).navOpen === null, '宽窗口里先关上侧栏');
  const closedFirst = await narrowAndClick();
  d = closedFirst.back;
  report.ok(
    '拉回来侧栏照原样展开、两侧还是记住的宽度；侧栏先关上再窄时点开，同样仍收着并提示',
    open.back.navOpen === navWide &&
      Math.abs(open.back.sidebar.w - sidebarWide) <= 2 &&
      Math.abs(open.back.right.w - width1) <= 2 &&
      closedFirst.clicked.sidebar.w === 0 &&
      /窗口太窄/.test(closedFirst.hint ?? '') &&
      d.navOpen === navWide &&
      Math.abs(d.sidebar.w - sidebarWide) <= 2,
    JSON.stringify({ back: open.back, closedFirst }),
  );

  // 最大化 → 画布收起、面板占满；还原 → 画布回来，宽度不变
  await cdp.eval(`document.querySelector('[data-testid="pp-maximize"]').click(); return true;`);
  await cdp
    .waitFor(
      `document.querySelector('[data-testid="param-panel"]')?.getAttribute('data-maximized') === '1'`,
      { what: '面板最大化', timeoutMs: 5_000 },
    )
    .catch(() => {});
  await nextFrames(cdp);
  const max = await dom();
  const fill = await rightPaneFill(cdp);
  await cdp.eval(`document.querySelector('[data-testid="pp-maximize"]').click(); return true;`);
  await cdp
    .waitFor(
      `document.querySelector('[data-testid="param-panel"]')?.getAttribute('data-maximized') === '0'`,
      { what: '面板还原', timeoutMs: 5_000 },
    )
    .catch(() => {});
  await nextFrames(cdp);
  d = await dom();
  report.ok(
    '最大化：画布与算子面板收起，面板占满导航栏右侧；还原：画布回来、面板回到拖过的宽度',
    max.canvas.w <= 1 &&
      (max.sidebar === null || max.sidebar.w === 0) &&
      fill.others.length === 0 &&
      Math.abs(fill.rightGap) <= 1 &&
      d.canvas.w > 300 &&
      Math.abs(d.right.w - width1) <= 2,
    JSON.stringify({ max, fill, restored: { canvas: d.canvas.w, right: d.right.w, width1 } }),
  );

  // 画布选中 → 面板滚过去并高亮。先把列表滚到底，再在画布上真鼠标点 s1
  await cdp.eval(
    `const l = document.querySelector('[data-testid="pp-list"]'); l.scrollTop = l.scrollHeight; return true;`,
  );
  await nextFrames(cdp);
  await cdp.eval(`window.__lyflow.stores.ui.getState().clearSelection(); return true;`);
  // 画布被面板挤得很窄：先把 s1 摆进画布左上角再点（placeAtScreen 的坐标相对画布容器，见 page.mjs）
  await placeAtScreen(cdp, { [ids.s1]: { x: 30, y: 80 } });
  const nodeBox = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${ids.s1}"] .lyflow-node__head') ?? document.querySelector('[data-testid="node-${ids.s1}"]');
    const b = el.getBoundingClientRect();
    const x = Math.round(b.left + Math.min(30, b.width / 3)), y = Math.round(b.top + b.height / 2);
    const top = document.elementFromPoint(x, y);
    return { x, y, hit: top?.closest('[data-testid^="node-"]')?.getAttribute('data-testid') ?? (top ? top.tagName + '.' + top.className : null) };
  `);
  await mouseClick(cdp, nodeBox);
  await cdp
    .waitFor(
      `(() => {
      const head = document.querySelector('[data-testid="pp-node-${ids.s1}"]');
      if (!head || head.getAttribute('data-focused') !== '1') return false;
      const b = head.getBoundingClientRect();
      const list = document.querySelector('[data-testid="pp-list"]').getBoundingClientRect();
      return b.top >= list.top - 1 && b.bottom <= list.bottom + 1;
    })()`,
      { what: '面板滚到 s1 那一节并高亮', timeoutMs: 5_000 },
    )
    .catch(() => {});
  const located = await cdp.eval(`
    const head = document.querySelector('[data-testid="pp-node-${ids.s1}"]');
    const list = document.querySelector('[data-testid="pp-list"]').getBoundingClientRect();
    const selected = [...window.__lyflow.stores.ui.getState().selectedNodes];
    if (!head) return { mounted: false, selected };
    const b = head.getBoundingClientRect();
    return { mounted: true, focused: head.getAttribute('data-focused'), inView: b.top >= list.top - 1 && b.bottom <= list.bottom + 1,
             selected };
  `);

  // 面板里点 s5 的标题 → 画布选中并居中 s5
  const s5 = await reveal(cdp, `[data-testid="pp-node-title-${ids.s5}"]`);
  mustOk(Boolean(s5), '面板里 s5 那一节找得到');
  await cdp.eval(
    `document.querySelector('[data-testid="pp-node-title-${ids.s5}"]').click(); return true;`,
  );
  // 动画：画布居中 s5 是一段平移动画，等它播完再量位置
  await sleep(700);
  const centered = await cdp.eval(`
    const c = document.querySelector('.lyflow__canvas').getBoundingClientRect();
    const n = document.querySelector('[data-testid="node-${ids.s5}"]').getBoundingClientRect();
    return { selected: [...window.__lyflow.stores.ui.getState().selectedNodes],
             dx: Math.round(n.left + n.width / 2 - (c.left + c.width / 2)),
             dy: Math.round(n.top + n.height / 2 - (c.top + c.height / 2)) };
  `);
  report.ok(
    '画布上真鼠标点 s1 → 选中它、面板滚到那一节并高亮；面板里点 s5 标题 → 画布选中 s5 并居中（偏差 ≤ 12 px）',
    nodeBox.hit === `node-${ids.s1}` &&
      JSON.stringify(located.selected) === JSON.stringify([ids.s1]) &&
      located.mounted &&
      located.inView &&
      located.focused === '1' &&
      JSON.stringify(centered.selected) === JSON.stringify([ids.s5]) &&
      Math.abs(centered.dx) <= 12 &&
      Math.abs(centered.dy) <= 12,
    JSON.stringify({ hit: nodeBox.hit, located, centered }),
  );
  await resetPanel(cdp);
}

// ------------------------------------------------------------ 控件交互写回 core

async function suiteAllTypes(cdp, report) {
  report.section(
    '参数面板：真键盘改数字（回车提交、Esc 撤回）、下拉框 Ctrl+Z、真鼠标拖曲线，core 收到改过的值',
  );
  await resetPanel(cdp);
  const ids = await showcaseGraph(cdp);
  await openPanel(cdp);
  const pastNow = () => cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`);

  // 数字框：真键盘打 42 回车提交；再打 77 按 Esc，值不变、不记撤销，框里回到 42
  const numSel = `${rowSel(`${ids.show}.iterations`)} input.lyflow-ctl--num`;
  await reveal(cdp, rowSel(`${ids.show}.iterations`));
  mustOk(await focusAndType(cdp, numSel, '42'), '找到 iterations 的数字框');
  await pressKey(cdp, 'Enter', 13);
  await nextFrames(cdp);
  const committed = { value: (await paramsOf(cdp, ids.show)).iterations, past: await pastNow() };
  await focusAndType(cdp, numSel, '77');
  await pressKey(cdp, 'Escape', 27);
  await nextFrames(cdp);
  const escaped = {
    value: (await paramsOf(cdp, ids.show)).iterations,
    past: await pastNow(),
    shown: await cdp.eval(`return document.querySelector(${lit(numSel)})?.value ?? null;`),
  };
  report.ok(
    '数字框真键盘打 42 回车：写进 doc；再打 77 按 Esc：值不变、没记撤销，框里回到 42',
    committed.value === 42 &&
      escaped.value === 42 &&
      escaped.past === committed.past &&
      escaped.shown === '42',
    JSON.stringify({ committed, escaped }),
  );

  // 下拉框里选了一项（焦点还在它上面）就按 Ctrl+Z：撤得掉
  {
    const modeSel = `${rowSel(`${ids.show}.mode`)} select`;
    await reveal(cdp, rowSel(`${ids.show}.mode`));
    const shownNow = () =>
      cdp.eval(`return document.querySelector(${lit(modeSel)})?.value ?? null;`);
    const before = {
      mode: (await paramsOf(cdp, ids.show)).mode,
      past: await pastNow(),
      shown: await shownNow(),
    };
    await cdp.eval(`document.querySelector(${lit(modeSel)}).focus(); return true;`);
    await pressKey(cdp, 'ArrowDown', 40);
    await cdp
      .waitFor(`window.__lyflow.stores.graph.getState().past.length !== ${before.past}`, {
        what: '下拉框换了一项（记一条撤销）',
        timeoutMs: 5_000,
      })
      .catch(() => {});
    const chosen = {
      mode: (await paramsOf(cdp, ids.show)).mode,
      past: await pastNow(),
      shown: await shownNow(),
    };
    await pressCtrl(cdp, 'z');
    await cdp
      .waitFor(
        `window.__lyflow.stores.graph.getState().past.length === ${before.past} && document.querySelector(${lit(modeSel)})?.value === ${lit(before.shown)}`,
        { what: 'Ctrl+Z 撤掉下拉框的改动', timeoutMs: 5_000 },
      )
      .catch(() => {});
    const undone = {
      mode: (await paramsOf(cdp, ids.show)).mode,
      past: await pastNow(),
      shown: await shownNow(),
    };
    report.ok(
      '下拉框里按 ↓ 换了一项，焦点还在上面就按 Ctrl+Z：撤掉、框里也回去',
      chosen.shown !== before.shown &&
        chosen.mode === chosen.shown &&
        chosen.past === before.past + 1 &&
        undone.mode === before.mode &&
        undone.past === before.past &&
        undone.shown === before.shown,
      JSON.stringify({ before, chosen, undone }),
    );
  }

  // curve：真鼠标拖第 2 个控制点，一次拖动一条撤销
  const ptSel = `[data-testid="curve-pt-response-1"]`;
  await reveal(cdp, rowSel(`${ids.show}.response`));
  const pt = await cdp.eval(`
    const b = document.querySelector(${lit(ptSel)}).getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  `);
  const p0 = await pastNow();
  await dragMouse(cdp, pt, { x: pt.x + 30, y: pt.y - 25 }, { steps: 8 });
  const curve = (await paramsOf(cdp, ids.show)).response;
  const afterDrag = await snap(cdp);
  report.ok(
    'curve：真鼠标拖第 2 个点 → x、y 都变大，记成一条「拖动曲线控制点」',
    curve &&
      curve.points[1][0] > 0.5 &&
      curve.points[1][1] > 0.35 &&
      afterDrag.undoLabel === '拖动曲线控制点' &&
      (await pastNow()) - p0 === 1,
    JSON.stringify({ curve, undoLabel: afterDrag.undoLabel }),
  );

  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '改完之后运行成功', run.status);
  const echo = await cdp.eval(`
    const n = window.__lyflow.stores.execution.getState().nodes.get(${lit(ids.show)});
    return n?.stats?.outputs?.find((o) => o.port === 'echo')?.value?.data ?? null;
  `);
  const now = await paramsOf(cdp, ids.show);
  report.ok(
    'echo 回显的 iterations、response 就是面板里改出来的值',
    echo?.params?.iterations === 42 &&
      JSON.stringify(echo?.params?.response) ===
        JSON.stringify({ interp: now.response.interp, points: now.response.points }),
    JSON.stringify({ iterations: echo?.params?.iterations, response: echo?.params?.response }),
  );
  await resetPanel(cdp);
}

// ------------------------------------------------------------ advanced 与条件显隐

async function suiteConditions(cdp, report) {
  report.section('参数面板：advanced 默认折叠；visibleWhen / enabledWhen 随另一个参数即时生效');
  await resetPanel(cdp);
  const ids = await showcaseGraph(cdp, { seed: 12 });
  await openPanel(cdp);
  const adv = `[data-testid="pp-group-n:${ids.show}|g:高级|a"]`;
  await reveal(cdp, adv);
  const state = () =>
    cdp.eval(`
      const q = (s) => document.querySelector(s);
      return {
        advOpen: q(${lit(adv)})?.getAttribute('data-open') ?? null,
        seed: !!q('[data-testid="prow-${ids.show}.seed"]'),
      };
    `);
  const folded = await state();
  await clickIn(cdp, adv);
  await cdp
    .waitFor(
      `document.querySelector(${lit(adv)})?.getAttribute('data-open') === '1' && !!document.querySelector('[data-testid="prow-${ids.show}.seed"]')`,
      { what: '高级组展开、里面的行挂上', timeoutMs: 5_000 },
    )
    .catch(() => {});
  const expanded = await state();
  report.ok(
    'advanced 组（高级）默认收起、里面的行不挂；点开标题：展开，行出来',
    folded.advOpen === '0' && !folded.seed && expanded.advOpen === '1' && expanded.seed,
    JSON.stringify({ folded, expanded }),
  );

  const has = (param) => reveal(cdp, rowSel(`${ids.show}.${param}`)).then(Boolean);
  const enabled = async (param) => {
    await reveal(cdp, rowSel(`${ids.show}.${param}`));
    return cdp.eval(`
      const row = document.querySelector(${lit(rowSel(`${ids.show}.${param}`))});
      return row ? { attr: row.getAttribute('data-enabled'), disabled: row.querySelector('input, select')?.disabled ?? null } : null;
    `);
  };
  const hiddenFast = await has('customFactor');
  await chooseIn(cdp, rowSel(`${ids.show}.mode`), 'custom');
  const shownCustom = await has('customFactor');
  const tolOn = await enabled('tolerance');
  await clickIn(cdp, rowSel(`${ids.show}.enabled`), 'input[type="checkbox"]');
  const tolOff = await enabled('tolerance');
  report.ok(
    'visibleWhen：Mode 改成自定义 → Custom Factor 立刻出现；enabledWhen：关掉 Enabled → Tolerance 立刻置灰',
    !hiddenFast &&
      shownCustom &&
      tolOn?.attr === '1' &&
      tolOn?.disabled === false &&
      tolOff?.attr === '0' &&
      tolOff?.disabled === true,
    JSON.stringify({ hiddenFast, shownCustom, tolOn, tolOff }),
  );
  await resetPanel(cdp);
}

// ------------------------------------------------------------ 搜索

async function suiteSearchFilter(cdp, report) {
  report.section('参数面板：真键盘输入搜索词，列表只剩匹配的行；Esc 清空');
  await resetPanel(cdp);
  const ids = await showcaseGraph(cdp, {
    seed: 13,
    extra: [
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.03, 0.03, 0.03] }, row: 1 },
    ],
  });
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().connect({ node: ${lit(ids.gen)}, port: 'cloud' }, { node: ${lit(ids.voxel)}, port: 'cloud' });
    return true;
  `);
  await openPanel(cdp);
  const allCount = () =>
    cdp.eval(
      `return Number(document.querySelector('[data-testid="pp-chip-all"]').getAttribute('data-count'));`,
    );
  const total = await allCount();
  mustOk(await focusAndType(cdp, '[data-testid="pp-search"]', 'LEAF'), '找到搜索框');
  await nextFrames(cdp);
  const hit = await listedKeys(cdp);
  const hitCount = await allCount();
  await cdp.eval(`document.querySelector('[data-testid="pp-search"]').focus(); return true;`);
  await pressKey(cdp, 'Escape', 27);
  await nextFrames(cdp);
  const cleared = {
    query: await cdp.eval(`return document.querySelector('[data-testid="pp-search"]').value;`),
    count: await allCount(),
  };
  report.ok(
    '搜索框真键盘打「LEAF」：只剩体素节点的 leafSize 行（大小写不敏感），计数跟着变；Esc 清空恢复全部',
    hit.includes(`${ids.voxel}.leafSize`) &&
      hit.every((k) => k.startsWith(`${ids.voxel}.`)) &&
      hitCount === hit.length &&
      hitCount < total &&
      cleared.query === '' &&
      cleared.count === total,
    JSON.stringify({ total, hit, hitCount, cleared }),
  );
  await resetPanel(cdp);
}

// ------------------------------------------------------------ 子图定义共享

async function suiteSubgraphShared(cdp, report) {
  report.section('参数面板：子图定义行标「N 个实例共享」，在一个实例下改定义，另一个实例跟着变');
  await resetPanel(cdp);
  const example = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'examples', 'param-showcase.lyflow.json'), 'utf8'),
  );
  await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    g.newDoc();
    window.__lyflow.stores.graph.getState().loadDoc(${lit(example)}, null);
    return true;
  `);
  await nextFrames(cdp);
  await openPanel(cdp);

  const defA = `[data-testid="pp-def-n_pre_a"]`;
  mustOk(Boolean(await reveal(cdp, defA)), '子图实例下面有「子图定义」一栏');
  const defText = await cdp.eval(
    `return document.querySelector(${lit(defA)})?.textContent ?? null;`,
  );
  await clickIn(cdp, defA);
  const typedDef = await typeIn(cdp, rowSel('n_pre_a/s_voxel.leafSize'), '0.03');
  mustOk(typedDef === 'ok', '在实例 A 下面改定义里的 leafSize（x → 0.03）', typedDef);
  const def = (await docOf(cdp)).subgraphs.sg_pre.nodes[0].params;
  await clickIn(cdp, `[data-testid="pp-def-n_pre_b"]`);
  await reveal(cdp, rowSel('n_pre_b/s_voxel.leafSize'));
  const shownB = await cdp.eval(
    `return [...(document.querySelector('[data-testid="prow-n_pre_b/s_voxel.leafSize"]')?.querySelectorAll('input') ?? [])].map((i) => i.value);`,
  );
  report.ok(
    '标着「子图定义 · 2 个实例共享」；在实例 A 下改 leafSize 改的是定义本身，实例 B 下面同一行也显示 0.03',
    (defText ?? '').includes('子图定义 · 2 个实例共享') &&
      JSON.stringify(def.leafSize) === JSON.stringify([0.03, 0.01, 0.01]) &&
      JSON.stringify(shownB) === JSON.stringify(['0.03', '0.01', '0.01']),
    JSON.stringify({ defText, leafSize: def.leafSize, shownB }),
  );
  await resetPanel(cdp);
}

// ------------------------------------------------------------ ROI 拖框

async function suiteRoi(cdp, report) {
  report.section('参数面板：ROI 缩略图 →「拖框」进 2D 拖框视图，拖动后参数变，一次撤销还原');
  await resetPanel(cdp);
  const ids = await showcaseGraph(cdp, { seed: 14 });
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '先跑一遍（2D 视图要一片底图）', run.status);
  await openPanel(cdp);
  const key = `${ids.show}.roi`;
  await reveal(cdp, rowSel(key));

  await cdp.eval(
    `document.querySelector('[data-testid="pp-roi-edit-${key}"]').click(); return true;`,
  );
  await cdp.waitFor(`document.querySelector('[data-testid="roi-box-roi"]') !== null`, {
    what: '2D 拖框视图里出现 ROI 框',
    timeoutMs: 15_000,
  });
  await cdp
    .waitFor(
      `(() => {
      const v = document.querySelector('.lyflow-viewer');
      return !document.querySelector('.lyflow__viewer')?.classList.contains('lyflow-is-collapsed') && v?.getAttribute('data-camera') === '2d' &&
        v.getAttribute('data-node') === ${lit(ids.show)} && Number(v.getAttribute('data-roi-edit')) === 1 &&
        window.__lyflow.stores.ui.getState().selectedNodes.has(${lit(ids.show)});
    })()`,
      { what: '视图展开、切 2D、选中节点、进入拖框', timeoutMs: 10_000 },
    )
    .catch(() => {});
  const entered = await cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    return { collapsed: document.querySelector('.lyflow__viewer').classList.contains('lyflow-is-collapsed'),
             camera: v.getAttribute('data-camera'), node: v.getAttribute('data-node'),
             editing: Number(v.getAttribute('data-roi-edit')),
             selected: [...window.__lyflow.stores.ui.getState().selectedNodes] };
  `);
  report.eq('点「拖框」：视图展开、相机切 2D、选中这个节点、进入拖框', entered, {
    collapsed: false,
    camera: '2d',
    node: ids.show,
    editing: 1,
    selected: [ids.show],
  });
  // 视图要先把这个节点的云取回来（首次取要经 IPC 拿几千个点），框的位置才稳定
  await cdp
    .waitFor(
      `document.querySelector('.lyflow-viewer')?.getAttribute('data-view') === 'cloud' &&
              document.querySelector('.lyflow-viewer')?.getAttribute('data-node') === ${lit(ids.show)}`,
      { what: '3D 视图显示出这个节点的云', timeoutMs: 20_000 },
    )
    .catch(() => {});

  const before = (await paramsOf(cdp, ids.show)).roi;
  const box = await cdp.eval(`
    const b = document.querySelector('[data-testid="roi-box-roi"]').getBoundingClientRect();
    return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
  `);
  await dragMouse(cdp, { x: box.x, y: box.y }, { x: box.x + 30, y: box.y }, { steps: 10 });
  const after = (await paramsOf(cdp, ids.show)).roi;
  const shown = await cdp.eval(`
    const row = document.querySelector(${lit(rowSel(key))});
    return row ? [...row.querySelectorAll('input')].map((i) => Number(i.value)) : null;
  `);
  const dragLabel = (await snap(cdp)).undoLabel;
  await undoByKey(cdp);
  const undone = (await paramsOf(cdp, ids.show)).roi;
  report.ok(
    '真鼠标拖框身向右：xMin 与 xMax 都变大、宽度不变，面板那一行跟着变；记成一条「拖动 ROI」，一次 Ctrl+Z 还原',
    Array.isArray(after) &&
      after[0] > (before?.[0] ?? -0.3) &&
      after[2] > (before?.[2] ?? 0.3) &&
      Math.abs(after[2] - after[0] - 0.6) < 1e-6 &&
      Array.isArray(shown) &&
      Math.abs(shown[0] - after[0]) < 1e-9 &&
      dragLabel === '拖动 ROI' &&
      JSON.stringify(undone) === JSON.stringify(before),
    JSON.stringify({ before, after, shown, dragLabel, undone }),
  );
  await resetPanel(cdp);
}

export const paramsPanelSuites = [
  suiteLayout,
  suiteAllTypes,
  suiteConditions,
  suiteSearchFilter,
  suiteSubgraphShared,
  suiteRoi,
];
