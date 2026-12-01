// 页面侧的公共动作：搭图、按键、真实鼠标拖拽、等一次运行结束。
// 各分组的验收脚本共用，避免各写一份之后互相漂移。

import { sleep } from './cdp.mjs';

/** JS 字符串字面量。路径里有反斜杠和中文，手工拼会出事。 */
export const lit = (v) => JSON.stringify(v);

/** 前提与动作结果（「图跑通了」「菜单点到了」「返回 'ok'」）：不成立就中断这一组 —— run.mjs 报「分组 X 中断」
 *  并带上 what 与实际值 —— 但不单独算一条断言。真正要验的行为照旧用 report.ok / report.eq。 */
export function mustOk(cond, what, detail = '') {
  if (!cond)
    throw new Error(
      `前提不成立：${what}${detail === '' ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`,
    );
}

export async function newDoc(cdp) {
  await cdp.eval(`
    const b = window.__lyflow;
    // 上一组万一留了个搜索面板没关，它的全屏 backdrop 会把整个画布盖住
    b.stores.ui.getState().closeSearch();
    b.stores.ui.getState().endConnection();
    b.stores.graph.getState().newDoc();
    b.stores.ui.getState().clearSelection();
    b.stores.execution.getState().reset();
    b.stores.cache.getState().reset();
    b.clearTransitions();
    return true;
  `);
}

/** 按声明搭一张图。走 store 的语义化动作而不是直接塞 doc（见 ./README.md）。 */
export async function buildGraph(cdp, nodes, edges) {
  return cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    const ids = {};
    const specs = ${lit(nodes)};
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const id = g.addNode(s.op, { x: 40 + i * 210, y: 80 + (s.row ?? 0) * 150 });
      if (!id) throw new Error('addNode 失败: ' + s.op);
      ids[s.key] = id;
      for (const [k, v] of Object.entries(s.params ?? {})) {
        window.__lyflow.stores.graph.getState().setParam(id, k, v);
      }
    }
    for (const e of ${lit(edges)}) {
      const verdict = window.__lyflow.stores.graph.getState().connect(
        { node: ids[e.from[0]], port: e.from[1] },
        { node: ids[e.to[0]], port: e.to[1] },
      );
      if (!verdict.ok) throw new Error('connect 失败 ' + JSON.stringify(e) + ': ' + verdict.reason);
    }
    return ids;
  `);
}

export async function saveGraphTo(cdp, filePath) {
  return cdp.eval(`
    const b = window.__lyflow;
    const g = b.stores.graph.getState();
    await b.transport.saveGraph(${lit(filePath)}, g.doc);
    b.stores.graph.getState().markSaved(${lit(filePath)});
    return b.stores.graph.getState().filePath;
  `);
}

const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

/** 真实按键，走完整的快捷键链路（CDP 的 Input 域 = 用户真的按下去）。 */
export async function pressKey(cdp, key, windowsVirtualKeyCode, mods = []) {
  const modifiers = mods.reduce((m, name) => m | (MODIFIER[name] ?? 0), 0);
  const base = {
    key,
    code: key,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
    modifiers,
  };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Ctrl+<字母>。字母的 virtual key code 就是它的大写 ASCII。 */
export const pressCtrl = (cdp, letter, extra = []) =>
  pressKey(cdp, letter.toLowerCase(), letter.toUpperCase().charCodeAt(0), ['ctrl', ...extra]);

/** e2e 不动用户的系统剪贴板：写进页面里的桩 `window.__lyClip`。Ctrl+V 照样真按、走浏览器的 paste 事件，
 *  只是事件里读到的换成桩里的那一段。readText 只记次数（`window.__lyClipReads`）：
 *  Ctrl+V 不该用它 —— WebView2 里它会弹一个「想要查看剪贴板」的框。用完 restoreClipboard。 */
export const stubClipboard = (cdp) =>
  cdp.eval(`
    if (!window.__lyClipSaved) window.__lyClipSaved = { getData: DataTransfer.prototype.getData };
    window.__lyClip = '';
    window.__lyClipReads = 0;
    navigator.clipboard.writeText = async (t) => { window.__lyClip = t; };
    navigator.clipboard.readText = async () => { window.__lyClipReads += 1; return window.__lyClip; };
    DataTransfer.prototype.getData = function (type) {
      return type === 'text/plain' ? window.__lyClip : window.__lyClipSaved.getData.call(this, type);
    };
    return true;
  `);

export const restoreClipboard = (cdp) =>
  cdp.eval(`
    delete navigator.clipboard.writeText;
    delete navigator.clipboard.readText;
    if (window.__lyClipSaved) DataTransfer.prototype.getData = window.__lyClipSaved.getData;
    delete window.__lyClipSaved;
    return true;
  `);

/** 下一次文件对话框（run.mjs 起 app 时装的桩）答这个路径；返回之前记下的请求条数，配合 pickRequests 看这一次要的是什么。 */
export const answerPickPath = (cdp, answer) =>
  cdp.eval(`window.__lyPickAnswer = ${JSON.stringify(answer)}; return window.__lyPicks.length;`);

/** 从第 from 条起，文件对话框被要了哪几次（mode、filters、defaultPath）。 */
export const pickRequests = (cdp, from = 0) =>
  cdp.eval(`return window.__lyPicks.slice(${Number(from)});`);

/** 键盘快捷键之前先把焦点从输入框里拿出来，否则 Ctrl+Z 之类进的是输入框自己的撤销。 */
export const blurActive = (cdp) =>
  cdp.eval(
    `if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true;`,
  );

/** 真按 Ctrl+Z（先 blurActive），等 200 ms 让界面跟上。 */
export async function undoByKey(cdp) {
  await blurActive(cdp);
  await pressCtrl(cdp, 'Z');
  // 撤销落在图、配方、输入框等不同的栈里，没有统一的完成信号；要等具体结果的调用点自己再等条件
  await sleep(200);
}

/** 等页面里的条件成立，返回是否等到。等不到不抛错：交给紧跟着的断言报出实际值。 */
export async function settle(cdp, expression, what, timeoutMs = 5000) {
  try {
    await cdp.waitFor(expression, { timeoutMs, what });
    return true;
  } catch (e) {
    if (String(e?.message).startsWith('等待超时')) return false;
    throw e;
  }
}

/** 检查器正显示这个节点（子图里是路径 id）的页面表达式。 */
export const inspectorShows = (id) =>
  `document.querySelector('[data-testid="inspector-node-id"]')?.textContent === ${lit(`#${id}`)}`;

/** 等页面再过 n 帧（默认 2）：React 提交并绘制完。只适合纯前端的同步更新；牵涉 IPC、定时器、防抖的要等具体条件。 */
export const nextFrames = (cdp, n = 2) =>
  cdp.eval(
    `for (let i = 0; i < ${Number(n)}; i += 1) await new Promise((r) => requestAnimationFrame(r)); return true;`,
  );

export const pressF5 = (cdp) => pressKey(cdp, 'F5', 116);
export const pressShiftF5 = (cdp) => pressKey(cdp, 'F5', 116, ['shift']);
export const pressEscape = (cdp) => pressKey(cdp, 'Escape', 27);
export const pressQuestion = (cdp) => pressKey(cdp, '?', 191, ['shift']);

/** 参数面板是虚拟列表：要的行可能还没渲染。从顶上一段段往下滚找到它，
 *  再把它滚到列表里不贴边的位置。返回它在屏幕上的矩形；找不到返回 null。
 *  原来 params-panel / params-recipes / compare 各抄一份（返回值各不相同），统一到这里。 */
export async function revealInList(cdp, selector) {
  return cdp.eval(`
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const list = document.querySelector('[data-testid="pp-list"]');
    if (!list) return null;
    const find = () => document.querySelector(${lit(selector)});
    let el = find();
    if (!el) {
      list.scrollTop = 0;
      await frame();
      for (let i = 0; i < 400 && !(el = find()); i += 1) {
        if (list.scrollTop + list.clientHeight >= list.scrollHeight - 1) break;
        list.scrollTop += Math.max(80, list.clientHeight * 0.7);
        await frame();
      }
    }
    if (!el) return null;
    const lr = list.getBoundingClientRect();
    const r0 = el.getBoundingClientRect();
    if (r0.top < lr.top + 40 || r0.bottom > lr.bottom - 40) {
      list.scrollTop += r0.top - lr.top - lr.height / 3;
      await frame();
    }
    const r = find()?.getBoundingClientRect();
    return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  `);
}

/** 按选择器点一下（DOM click，不走真鼠标）再等 150 ms 让界面跟上。返回 'ok' 或 'missing'。
 *  调用点五花八门，没有统一的完成信号；要等具体结果的调用点自己再等条件。 */
export async function clickSelector(cdp, selector) {
  return cdp.eval(`
    const el = document.querySelector(${lit(selector)});
    if (!el) return 'missing';
    el.click();
    await new Promise((d) => setTimeout(d, 150));
    return 'ok';
  `);
}

/** 工具栏的配方下拉框里点一项（名字 "" = 基础）。 */
export async function pickRecipe(cdp, name) {
  await clickSelector(cdp, '[data-testid="recipe-toggle"]');
  const r = await clickSelector(cdp, `[data-testid="recipe-option"][data-name=${lit(name)}]`);
  await settle(cdp, `!document.querySelector('[data-testid="recipe-menu"]')`, '配方下拉框收起');
  return r;
}

/** 真实鼠标拖拽。连线吸附、拖节点到线上这类手感项只有真事件才验得到。 */
/** CDP 的 buttons 是「此刻按着哪些键」的位掩码，要与 button 对得上（右键拖动时 buttons 里没有右键，页面会当它已经松开了）。 */
const BUTTON_MASK = { left: 1, right: 2, middle: 4 };

/** modifiers 是 CDP 的位掩码（Alt 1、Ctrl 2、Meta 4、Shift 8），只进鼠标事件；要 React Flow 认的「按着」得另发按键。 */
export async function dragMouse(
  cdp,
  from,
  to,
  { steps = 12, button = 'left', modifiers = 0 } = {},
) {
  const common = { button, buttons: BUTTON_MASK[button] ?? 1, clickCount: 1, modifiers };
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: from.x,
    y: from.y,
    buttons: 0,
    modifiers,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: from.x,
    y: from.y,
    ...common,
  });
  // 先挪 2 px 把 React Flow 的 nodeDragThreshold 吃掉。不这么做的话第一步的位移
  // 会被整段吞掉 —— 位移越大丢得越多，落点就永远差那么一截。
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: from.x + 2,
    y: from.y,
    ...common,
  });
  // 拖动节奏：第一段位移之后留一拍，之后每步间隔 12 ms，模拟真实手速（指针移动按帧处理）
  await sleep(20);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(from.x + (to.x - from.x) * t),
      y: Math.round(from.y + (to.y - from.y) * t),
      ...common,
    });
    await sleep(12);
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: to.x,
    y: to.y,
    ...common,
  });
  // 松手之后给连线、吸附、插入这类异步收尾一拍；measure-build 的计时按这 120 ms 补算
  await sleep(120);
}

export async function dragSelection(cdp, from, to, { steps = 10, append = false } = {}) {
  const control = {
    key: 'Control',
    code: 'ControlLeft',
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17,
  };
  const shift = {
    key: 'Shift',
    code: 'ShiftLeft',
    windowsVirtualKeyCode: 16,
    nativeVirtualKeyCode: 16,
  };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...control, modifiers: 2 });
  try {
    if (append)
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...shift, modifiers: 10 });
    await dragMouse(cdp, from, to, { steps, modifiers: append ? 10 : 2 });
  } finally {
    if (append) await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...shift, modifiers: 2 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...control, modifiers: 0 });
  }
}

/** 把画布缩放压到 maxScale 以下。fitView 会随节点数把缩放放大到 2 倍以上，
 *  那时两个节点并排就塞不进画布，拖拽类断言的落点会跑到右侧面板上去。 */
export async function normalizeZoom(cdp, maxScale = 0.8) {
  for (let i = 0; i < 10; i += 1) {
    const scale = await cdp.eval(`
      const vp = document.querySelector('.react-flow__viewport');
      return new DOMMatrixReadOnly(getComputedStyle(vp).transform).a;
    `);
    if (scale <= maxScale) break;
    await cdp.eval(`
      const btn = document.querySelector('.react-flow__controls-zoomout');
      if (btn) btn.click();
      return true;
    `);
    await settle(
      cdp,
      `new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.react-flow__viewport')).transform).a < ${scale}`,
      '缩放按钮生效',
    );
  }
  // 缩放按钮带过渡动画：等缩放值连续三次读数不变
  let steady = 0;
  let last = null;
  for (let i = 0; i < 40 && steady < 3; i += 1) {
    const now = await viewportScale(cdp);
    steady = now === last ? steady + 1 : 0;
    last = now;
    await nextFrames(cdp, 1);
  }
}

/** 把画布视口定死在 v（x / y 是屏幕像素的平移，zoom 是缩放）。normalizeZoom 只会往小里压：上一组留下 0.2 的缩放时
 *  它不管，下一组拿真鼠标点的、靠平移把节点拉进视口的就对不上（scripts/e2e/README.md 记过的那处顺序依赖）。 */
export async function setViewport(cdp, v) {
  await cdp.eval(`window.__lyflow.setViewport(${lit(v)}); return true;`);
  await settle(
    cdp,
    `(() => { const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.react-flow__viewport')).transform);
      return Math.abs(m.e - ${Number(v.x)}) < 1 && Math.abs(m.f - ${Number(v.y)}) < 1 && Math.abs(m.a - ${Number(v.zoom)}) < 0.001; })()`,
    '画布视口到位',
  );
}

/** 画布本身的位置与大小。摆位前先问一句，免得把节点放到右侧面板底下。 */
export async function canvasBox(cdp) {
  return cdp.eval(`
    const r = document.querySelector('.lyflow-canvas').getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top),
             w: Math.round(r.width), h: Math.round(r.height) };
  `);
}

/** 页面侧表达式：主题 token 在编辑器根下解析出的计算颜色，prop 是拿它当哪种颜色（color / backgroundColor）。
 *  颜色断言对它比，换主题不用改用例。 */
export const tokenColor = (token, prop = 'color') => `(() => {
  const probe = document.createElement('span');
  probe.style.${prop} = 'var(${token})';
  (document.querySelector('.lyflow') ?? document.body).appendChild(probe);
  const color = getComputedStyle(probe).${prop};
  probe.remove();
  return color;
})()`;

/** 最大化之后右栏是否占满工作区：工作区里除左侧导航栏外没有别的栏占着宽度，右栏的右缘贴着工作区内边距。
 *  导航栏在最大化时照常显示（点它就退出最大化），所以不拿右栏去比整个窗口的宽。 */
export async function rightPaneFill(cdp) {
  return cdp.eval(`
    const body = document.querySelector('.lyflow__body');
    const pane = document.querySelector('[data-testid="right-pane"]');
    const b = body.getBoundingClientRect();
    const r = pane.getBoundingClientRect();
    const others = [...body.children]
      .filter((c) => c !== pane && c.dataset.testid !== 'navigation-rail' && c.getBoundingClientRect().width > 1)
      .map((c) => c.dataset.testid ?? c.className);
    return { others, rightGap: Math.round(b.right - parseFloat(getComputedStyle(body).paddingRight) - r.right), w: Math.round(r.width) };
  `);
}

/** 按**屏幕**坐标摆节点。画布的缩放平移会累积，直接用画布坐标摆位很容易把节点
 *  推到状态栏底下 —— 拖拽类断言必须先把几何定死。 */
export async function placeAtScreen(cdp, placement) {
  await cdp.eval(`
    // viewport 的 transform 是相对**画布容器**的，不是相对窗口的 ——
    // 再加一次 canvas.left 会把节点整体推出画布，而 DOM 查询照样找得到它。
    const vp = document.querySelector('.react-flow__viewport');
    const m = new DOMMatrixReadOnly(getComputedStyle(vp).transform);
    const moves = Object.entries(${lit(placement)}).map(([id, p]) => ({
      id,
      position: { x: (p.x - m.e) / m.a, y: (p.y - m.f) / m.d },
    }));
    window.__lyflow.stores.graph.getState().applyLayout(moves);
    return true;
  `);
  await settle(
    cdp,
    `(() => {
      const c = document.querySelector('.react-flow').getBoundingClientRect();
      return Object.entries(${lit(placement)}).every(([id, p]) => {
        const r = document.querySelector('[data-testid="node-' + id + '"]')?.getBoundingClientRect();
        return !!r && Math.abs(r.left - c.left - p.x) < 4 && Math.abs(r.top - c.top - p.y) < 4;
      });
    })()`,
    '节点摆到指定的屏幕位置',
  );
  await nextFrames(cdp);
}

/** 当前画布缩放。连线吸附的容差是**画布坐标**，屏幕上的像素数要按它换算。 */
export async function viewportScale(cdp) {
  return cdp.eval(`
    const vp = document.querySelector('.react-flow__viewport');
    return new DOMMatrixReadOnly(getComputedStyle(vp).transform).a;
  `);
}

/** 元素中心的屏幕坐标。拿不到元素返回 null。 */
export async function centerOf(cdp, selector) {
  return cdp.eval(`
    const el = document.querySelector(${lit(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  `);
}

/** 触发一次运行并等它结束。先记下当前 runId，否则会读到上一次的快照（见 ./README.md）。 */
export async function runAndWait(cdp, fire, timeoutMs = 120_000) {
  const before = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);
  await cdp.eval(`window.__lyflow.clearTransitions(); return true;`);
  await fire();
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId !== ${lit(before)} && s.runStatus !== 'idle' && s.runStatus !== 'running'; })()`,
    { timeoutMs, what: '新一次运行结束' },
  );
  return cdp.eval(`return window.__lyflow.snapshot().run;`);
}

export async function select(cdp, nodeId) {
  await cdp.eval(`
    window.__lyflow.stores.ui.getState().setSelection([${lit(nodeId)}], []);
    return true;
  `);
}

/** 立刻重编一次计划并等结果落进 store。不等 debounce，验收脚本不想为 150ms 睡一觉。 */
export async function replan(cdp) {
  await cdp.eval(`await window.__lyflow.plan(); return true;`);
  return cdp.eval(`return window.__lyflow.snapshot().cache;`);
}

/** 把 Inspector 里收起的高级组全部展开（高级组默认收起，与参数面板同一规则）。 */
export async function openInspectorAdvanced(cdp) {
  await cdp.eval(`
    for (const b of document.querySelectorAll('.lyflow-insp__group--advanced[data-open="0"] > .lyflow-insp__group-toggle')) b.click();
    return true;
  `);
  await cdp.waitFor(`!document.querySelector('.lyflow-insp__group--advanced[data-open="0"]')`, {
    timeoutMs: 3000,
    what: 'Inspector 的高级组展开',
  });
}

/** 选中一个节点，等 3D 视图真的切过去，返回它显示的点数与状态（见 ./README.md）。 */
export async function selectAndReadViewer(cdp, nodeId, timeoutMs = 30_000) {
  await select(cdp, nodeId);
  const deadline = Date.now() + timeoutMs;
  let info = null;
  while (Date.now() < deadline) {
    info = await cdp.eval(`
      const v = document.querySelector('.lyflow-viewer');
      if (!v || v.getAttribute('data-node') !== ${lit(nodeId)}) return null;
      if (v.getAttribute('data-view') === 'loading') return null;
      // 重跑中屏幕上还是上一片云（data-busy）：等新的画出来再读
      if (v.getAttribute('data-busy') === '1') return null;
      const count = v.querySelector('.lyflow-viewer__count');
      const status = v.querySelector('[data-testid="viewer3d-status"]');
      const base = v.querySelector('[data-testid="viewer-base"]');
      return {
        view: v.getAttribute('data-view'),
        text: count ? count.textContent : null,
        status: status ? status.textContent : null,
        base: v.getAttribute('data-base'),
        baseText: base ? base.textContent : null,
        hasCanvas: !!v.querySelector('.lyflow-viewer__canvas canvas'),
      };
    `);
    if (info) break;
    await sleep(120);
  }
  if (!info) return { count: 0, total: 0, hasCanvas: false, status: '等视图切换超时' };
  const nth = (i) =>
    info.text ? Number(info.text.replace(/\s/g, '').split('/')[i].replace(/[^\d]/g, '')) : 0;
  return {
    count: nth(0),
    total: info.text && info.text.includes('/') ? nth(1) : nth(0),
    hasCanvas: info.hasCanvas,
    status: info.status,
    view: info.view,
    base: info.base,
    baseText: info.baseText,
  };
}

/** 视图上两个只读的包围盒：底图云的与叠画几何的。各是六个数 [minXYZ, maxXYZ]，读不到是 null。 */
export async function viewerBounds(cdp) {
  const read = await cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    if (!v) return null;
    return { cloud: v.getAttribute('data-cloud-bounds'),
             overlay: v.getAttribute('data-overlay-bounds') };
  `);
  const parse = (s) => (s ? s.split(',').map(Number) : null);
  return { cloud: parse(read?.cloud), overlay: parse(read?.overlay) };
}

/** 真鼠标单击（按下、原地松开）。 */
export async function clickAt(cdp, p, { button = 'left', modifiers = 0 } = {}) {
  const common = { x: p.x, y: p.y, button, clickCount: 1, modifiers };
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: p.x,
    y: p.y,
    buttons: 0,
    modifiers,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    buttons: BUTTON_MASK[button] ?? 1,
    ...common,
  });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...common });
  // 点击的结果各不相同，没有统一的完成信号；要等具体结果的调用点自己再等条件
  await sleep(150);
}

/** 预览里测量选点：从 around 开始按螺旋试着单击，直到 done() 成立（点到了一个显示的点）。
 *  脚本不知道哪个像素底下有点，就一圈圈往外试；返回真点中的那个屏幕位置，没点中返回 null。 */
export async function clickUntilPicked(cdp, around, done, { step = 6, tries = 40 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const r = step * Math.sqrt(i);
    const a = i * 2.4;
    const p = {
      x: Math.round(around.x + r * Math.cos(a)),
      y: Math.round(around.y + r * Math.sin(a)),
    };
    await clickAt(cdp, p);
    if (await done()) return p;
  }
  return null;
}

/** 当前图文档（graph store 的 doc）。 */
export const docOf = (cdp) => cdp.eval(`return window.__lyflow.stores.graph.getState().doc;`);

/** 窗口桥的 snapshot()：运行、缓存、配方等界面状态的只读快照。 */
export const snap = (cdp) => cdp.eval(`return window.__lyflow.snapshot();`);
