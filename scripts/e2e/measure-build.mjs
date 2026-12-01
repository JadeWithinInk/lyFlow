// 空白画布拼测点的分组：从空白画布只靠拖入节点（自动连线）、插入片段、
// 2D 视图拖框、改参数建出一个模板路径测点并跑通；Edge Peek 看 ScanPair 的 merged；
// 编辑时把 datum 框拖到错误一侧立即标红；图像主预览与大图预览画出来。数据是合成的一对剖面，写在临时工作区里。

import fs from 'node:fs';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import { ROOT } from './harness.mjs';
import {
  buildGraph,
  docOf,
  dragMouse,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  pressCtrl,
  pressF5,
  pressKey,
  runAndWait,
  select,
} from './page.mjs';

// ------------------------------------------------------------ 合成剖面（毫米）
// 左板顶面 y=165，右板 y=164（高 1 mm），
// 缝两侧各一段 R1 的圆角。x 步长 0.05 mm。

export function profile(shiftMm) {
  const pts = [];
  for (let x = -20 + shiftMm; x < -3; x += 0.05) pts.push([x, 165]);
  for (let k = 0; k <= 30; k += 1) {
    const t = (Math.PI / 2) * (k / 30) + shiftMm * 0.3;
    if (t > Math.PI / 2) break;
    pts.push([-3 + Math.sin(t), 166 - Math.cos(t)]);
  }
  for (let k = 30; k >= 0; k -= 1) {
    const t = (Math.PI / 2) * (k / 30) + shiftMm * 0.3;
    if (t > Math.PI / 2) continue;
    pts.push([3 - Math.sin(t), 165 - Math.cos(t)]);
  }
  for (let x = 3 + 0.05 - shiftMm; x < 20; x += 0.05) pts.push([x, 164]);
  return pts;
}

export function writePcd(file, rows) {
  const head =
    '# .PCD v0.7\nVERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\n' +
    `WIDTH ${rows.length}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS ${rows.length}\nDATA ascii\n`;
  const body = rows
    .map((r) => r.map((v) => (Number.isNaN(v) ? 'nan' : v.toFixed(7))).join(' '))
    .join('\n');
  fs.writeFileSync(file, `${head}${body}\n`);
}

/** 一个测点目录（传感器帧：x=u, y=0, z=h，米）+ 模板目录（测量帧：x, y, 0）。 */
function makeScene(ws) {
  const root = path.join(ws.dir, '测点');
  const point = path.join(root, 'point');
  const templates = path.join(root, 'StandardGap');
  fs.mkdirSync(point, { recursive: true });
  fs.mkdirSync(templates, { recursive: true });
  const master = profile(0);
  const slave = profile(0.025);
  const sensor = (pts, nanEvery) => {
    const rows = [];
    pts.forEach(([x, y], i) => {
      if (nanEvery > 0 && i % nanEvery === 0) rows.push([NaN, 0, NaN]);
      rows.push([x / 1000, 0, y / 1000]);
    });
    return rows;
  };
  writePcd(path.join(point, 'LaserProfile_L0_Master_x.pcd'), sensor(master, 97));
  writePcd(path.join(point, 'LaserProfile_R1_Slave_x.pcd'), sensor(slave, 0));
  const side = (left) =>
    master.filter(([x]) => x < 0 === left).map(([x, y]) => [x / 1000, y / 1000, 0]);
  // 文件名就是 locate_template 槽 1 的默认值：人只填模板目录
  writePcd(path.join(templates, 'left_template.pcd'), side(true));
  writePcd(path.join(templates, 'right_template.pcd'), side(false));
  return { root, point, templates };
}

/** 测点目录里那对 PCD 的声明（read_scan 要求显式给出）：传感器布局 XZ、米制、右手；
 *  量测帧必须与传感器帧不同。 */
export const SCAN_DECL = {
  layout: 'sensor',
  unit: 'm',
  fileFrame: 'gap.sensor-files',
  sensorFrame: 'gap.sensor',
  measurementFrame: 'gap.measurement',
  handedness: 'right',
};

/** 模板坐标系里的四个角色框（毫米），与夹具的 StandardGap 配置一致；槽 1 的那四个参数（每个槽各有
 *  自己的四框）。按这个顺序拖：先把两个小的缝框挪到中间，大框落位时就不会盖住还没拖的占位框。 */
const ROLE_BOXES = {
  template1SeamLeftRoi: [-4.5, 164, -1.5, 167],
  template1SeamRightRoi: [1.5, 163, 4.5, 166],
  template1TargetRoi: [5, 162, 15, 166],
  template1DatumRoi: [-15, 163, -5, 167],
};

// ------------------------------------------------------------------ 页面动作

/** 从面板把一行（算子或片段）拖到画布上的一个屏幕点。HTML5 拖放走 DragEvent + 一个真的
 *  DataTransfer：面板行自己的 dragstart 把 MIME 写进去，画布自己的 dragover / drop 读出来 ——
 *  CDP 的鼠标事件不会触发 HTML5 拖放（见 README「踩过的坑」）。 */
async function dropFromPalette(cdp, rowSelector, at) {
  return cdp.eval(`
    const row = document.querySelector(${lit(rowSelector)});
    if (!row) return 'no-row';
    row.scrollIntoView({ block: 'center' });
    const dt = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const target = document.elementFromPoint(${at.x}, ${at.y});
    if (!target || !target.closest('.lyflow-canvas')) return 'not-canvas:' + (target ? target.className : 'null');
    const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: ${at.x}, clientY: ${at.y} };
    target.dispatchEvent(new DragEvent('dragenter', opts));
    const over = new DragEvent('dragover', opts);
    target.dispatchEvent(over);
    target.dispatchEvent(new DragEvent('drop', opts));
    row.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return over.defaultPrevented ? 'ok' : 'rejected';
  `);
}

async function canvasRect(cdp) {
  return cdp.eval(`
    const r = document.querySelector('.lyflow-canvas').getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  `);
}

const nodeByOp = (doc, op) => doc.nodes.filter((n) => n.op === op);

/** 数一下这一组里有没有人手动连过线：connect / reconnectEdge / insertOnEdge 三条路都记。 */
function countManualEdges(cdp) {
  return cdp.eval(`
    const s = window.__lyflow.stores.graph;
    window.__measureBuildManual = [];
    window.__measureBuildOrig ??= {
      connect: s.getState().connect,
      reconnectEdge: s.getState().reconnectEdge,
      insertOnEdge: s.getState().insertOnEdge,
    };
    const o = window.__measureBuildOrig;
    s.setState({
      connect: (a, b) => { window.__measureBuildManual.push('connect'); return o.connect(a, b); },
      reconnectEdge: (e, t) => { window.__measureBuildManual.push('reconnect'); return o.reconnectEdge(e, t); },
      insertOnEdge: (...a) => { window.__measureBuildManual.push('insertOnEdge'); return o.insertOnEdge(...a); },
    });
    return true;
  `);
}

function restoreManualEdges(cdp) {
  return cdp.eval(`
    const o = window.__measureBuildOrig;
    if (o) window.__lyflow.stores.graph.setState(o);
    return window.__measureBuildManual ?? [];
  `);
}

export async function setCamera(cdp, mode) {
  await cdp.eval(`
    const sel = document.querySelector('[data-testid="viewer-camera"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, ${lit(mode)});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `);
  await cdp.waitFor(
    `document.querySelector('.lyflow-viewer')?.getAttribute('data-camera') === ${lit(mode)}`,
    {
      timeoutMs: 5000,
      what: `相机切到 ${mode}`,
    },
  );
}

/** 拖框层当前的「米 → 屏幕像素」映射，与每个框、每个把手的屏幕位置。 */
export async function roiGeometry(cdp) {
  return cdp.eval(`
    const layer = document.querySelector('[data-testid="roi-layer"]');
    if (!layer || !layer.getAttribute('data-map')) return null;
    const lr = layer.getBoundingClientRect();
    const [sx, ox, sy, oy] = layer.getAttribute('data-map').split(',').map(Number);
    const center = (el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    };
    // 框挨着框时，中心可能被邻居盖住：在框里找一个真能点中它自己的点（人也是这么点的）
    const grab = (el) => {
      const r = el.getBoundingClientRect();
      for (const fy of [0.5, 0.3, 0.7, 0.15, 0.85]) {
        for (const fx of [0.5, 0.3, 0.7, 0.15, 0.85]) {
          const x = Math.round(r.left + r.width * fx);
          const y = Math.round(r.top + r.height * fy);
          const hit = document.elementFromPoint(x, y);
          if (hit === el) return { x, y };
        }
      }
      return center(el);
    };
    const boxes = {};
    for (const el of layer.querySelectorAll('.lyflow-roi-box')) {
      const name = el.getAttribute('data-testid').replace('roi-box-', '');
      const handles = {};
      for (const h of el.querySelectorAll('.lyflow-roi-box__handle')) {
        const c = center(h);
        handles[h.getAttribute('data-testid').split('-').pop()] =
          { ...c, hittable: document.elementFromPoint(c.x, c.y) === h };
      }
      boxes[name] = {
        center: grab(el),
        handles,
        value: el.getAttribute('data-roi').split(',').map(Number),
        unset: el.getAttribute('data-unset') === '1',
        label: el.querySelector('.lyflow-roi-box__label')?.textContent ?? '',
        color: getComputedStyle(el).borderTopColor,
      };
    }
    return { map: { sx, ox: lr.left + ox, sy, oy: lr.top + oy }, boxes };
  `);
}

/** 模板坐标（毫米）→ 屏幕像素。 */
export const screenOf = (map, xMm, yMm) => ({
  x: Math.round(map.ox + map.sx * (xMm / 1000)),
  y: Math.round(map.oy + map.sy * (yMm / 1000)),
});

/** 用真实鼠标把一个框拖成目标值：先拖框身把中心挪过去，再拖右下、左上两个角。 */
async function dragBoxTo(cdp, name, target) {
  let g = await roiGeometry(cdp);
  const [x0, y0, x1, y1] = target;
  await dragMouse(cdp, g.boxes[name].center, screenOf(g.map, (x0 + x1) / 2, (y0 + y1) / 2), {
    steps: 10,
  });
  await nextFrames(cdp);
  g = await roiGeometry(cdp);
  // 屏幕 y 向下：右下角是 (xMax, yMin)，左上角是 (xMin, yMax)
  await dragMouse(cdp, g.boxes[name].handles.se, screenOf(g.map, x1, y0), { steps: 8 });
  await nextFrames(cdp);
  g = await roiGeometry(cdp);
  await dragMouse(cdp, g.boxes[name].handles.nw, screenOf(g.map, x0, y1), { steps: 8 });
  await nextFrames(cdp);
  g = await roiGeometry(cdp);
  return g.boxes[name].value;
}

export async function waitValidated(cdp, nodeId, wantInvalid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.eval(`
      const el = document.querySelector('[data-testid="node-${nodeId}"]');
      const d = window.__lyflow.stores.validation.getState().byNode.get(${lit(nodeId)}) ?? [];
      return {
        invalid: el ? el.getAttribute('data-invalid') : null,
        text: el?.querySelector('.lyflow-node__invalid-text')?.textContent ?? null,
        params: el?.querySelector('.lyflow-node__invalid')?.getAttribute('data-params') ?? null,
        diags: d.filter((x) => x.severity === 'error').map((x) => ({ code: x.code, paramPath: x.paramPath, message: x.message })),
      };
    `);
    if (last && (last.invalid === '1') === wantInvalid) return last;
    await sleep(100);
  }
  return last;
}

async function fitCanvas(cdp) {
  await cdp.eval(`document.querySelector('.react-flow__controls-fitview')?.click(); return true;`);
  // 适配视图的视口过渡（d3 过渡）播完，画面上没有可等的标记
  await sleep(500);
}

// ------------------------------------------------------------------ 分组

let built = null;

/** 从空白画布建出模板路径测点并跑通，拼图时不手连一条边。 */
async function suiteBuildFromBlank(cdp, report, ws) {
  const ops = await cdp.eval(`
    const m = window.__lyflow.stores.manifest.getState();
    return {
      read: m.operatorsById.has('gap.read_scan'),
      skeleton: (m.bundle?.snippets ?? []).some((s) => s.id === 'gap.measure_skeleton'),
    };
  `);
  if (!ops.read || !ops.skeleton) {
    report.section('空白画布拼测点（本次构建没有 gap 包，未验）');
    return;
  }
  report.section('空白画布 → 拖入节点 + 测点骨架 + 2D 拖框 + 改参数 → 运行');

  // 合成 DragEvent 绕过了系统那一层，验不出窗口的拖放目标被 Tauri 占着（bridge/README「踩过的坑」）
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge', 'tauri.conf.json'), 'utf8'));
  report.eq(
    'tauri.conf.json 的窗口 dragDropEnabled = false',
    conf.app?.windows?.[0]?.dragDropEnabled,
    false,
  );

  const scene = makeScene(ws);
  await newDoc(cdp);
  await cdp.eval(
    `window.__lyflow.stores.peek.getState().closeAll(); window.__lyflow.stores.ui.getState().setPinnedNode(null); return true;`,
  );
  await countManualEdges(cdp);
  const canvas = await canvasRect(cdp);

  // 1. 拖入读剖面：图里什么都没有，没有可连的
  const droppedRead = await dropFromPalette(cdp, '.lyflow-palette [data-op-id="gap.read_scan"]', {
    x: canvas.x + 60,
    y: canvas.y + 80,
  });
  mustOk(droppedRead === 'ok', '拖入 gap.read_scan', droppedRead);
  // 2. 拖入模板定位：scan 唯一候选，自动连上
  const droppedLocate = await dropFromPalette(
    cdp,
    '.lyflow-palette [data-op-id="gap.locate_template"]',
    {
      x: canvas.x + 290,
      y: canvas.y + 80,
    },
  );
  mustOk(droppedLocate === 'ok', '拖入 gap.locate_template', droppedLocate);
  let doc = await docOf(cdp);
  const read = nodeByOp(doc, 'gap.read_scan')[0]?.id;
  const locate = nodeByOp(doc, 'gap.locate_template')[0]?.id;
  mustOk(Boolean(read && locate), '两个节点都落下了', JSON.stringify(doc.nodes.map((n) => n.op)));
  report.ok(
    'locate_template.scan 自动接到 read_scan.scan',
    doc.edges.length === 1 &&
      doc.edges[0].from.node === read &&
      doc.edges[0].to.node === locate &&
      doc.edges[0].to.port === 'scan',
    JSON.stringify(doc.edges),
  );

  // 3. 插入「测点骨架」片段：10 个节点，对外的 8 个输入全都接到 locate_template 那唯一的一对输出上
  const droppedSkeleton = await dropFromPalette(
    cdp,
    '[data-testid="snippet-gap.measure_skeleton"]',
    { x: canvas.x + 520, y: canvas.y + 40 },
  );
  mustOk(droppedSkeleton === 'ok', '插入「测点骨架」', droppedSkeleton);
  doc = await docOf(cdp);
  const intoSkeleton = doc.edges.filter((e) => e.from.node === locate);
  const hint = await cdp.eval(`return window.__lyflow.snapshot().autoHint;`);
  const manual = await restoreManualEdges(cdp);
  report.ok(
    '插入骨架：8 个对外输入同名接到 locate_template 上，没有歧义、没有手连一条边',
    intoSkeleton.length === 8 &&
      intoSkeleton.every((e) => e.from.port === e.to.port) &&
      !doc.edges.some((e) => e.from.node === read && e.to.node !== locate) &&
      hint === null &&
      manual.length === 0,
    JSON.stringify({
      into: intoSkeleton.map((e) => `${e.from.port}→${e.to.port}`),
      hint,
      manual,
    }),
  );

  // 4. 改基础组参数：测点目录与文件声明、模板目录、两个判定的名义值
  await cdp.eval(`
    const g = window.__lyflow.stores.graph;
    for (const [k, v] of Object.entries({ dir: ${lit(scene.point)}, ...${lit(SCAN_DECL)} })) {
      g.getState().setParam(${lit(read)}, k, v);
    }
    g.getState().setParam(${lit(locate)}, 'templateDir', ${lit(scene.templates)});
    return true;
  `);
  const judges = nodeByOp(doc, 'metrology.compare_tolerance');
  for (const j of judges) {
    const nominal = j.ui?.title === '比较段差' ? 1 : 4;
    await cdp.eval(
      `window.__lyflow.stores.graph.getState().setParam(${lit(j.id)}, 'nominal', ${nominal}); return true;`,
    );
  }

  // 5. 2D 视图拖四个框
  await select(cdp, locate);
  await setCamera(cdp, '2d');
  const ready = await cdp
    .waitFor(
      `(() => { const v = document.querySelector('.lyflow-viewer');
              return v && Number(v.getAttribute('data-backdrop')) > 0 && Number(v.getAttribute('data-roi-edit')) === 4
                && document.querySelector('[data-testid="roi-layer"]')?.getAttribute('data-map'); })()`,
      { timeoutMs: 20_000, what: '模板底图与四个可拖框' },
    )
    .catch((e) => String(e));
  report.ok(
    '2D 视图画出了槽 1 的模板云和四个框',
    Boolean(ready) && !String(ready).startsWith('Error'),
    String(ready),
  );

  const errs = {};
  for (const [name, target] of Object.entries(ROLE_BOXES)) {
    const got = await dragBoxTo(cdp, name, target);
    errs[name] = Math.max(...got.map((v, i) => Math.abs(v - target[i])));
  }
  const params = await cdp.eval(`
    const n = window.__lyflow.stores.graph.getState().doc.nodes.find((x) => x.id === ${lit(locate)});
    return n.params;
  `);
  const after = await waitValidated(cdp, locate, false);
  report.ok(
    '真鼠标拖好四个框（误差 < 0.35 mm）：写回参数、校验干净',
    Object.values(errs).every((e) => e < 0.35) &&
      Object.keys(ROLE_BOXES).every((k) => Array.isArray(params[k]) && params[k].length === 4) &&
      after?.invalid === '0',
    JSON.stringify({ errs, params, invalid: after?.invalid }),
  );

  const roiValue = (name) =>
    cdp.eval(`
    return document.querySelector('[data-testid="roi-box-' + ${lit(name)} + '"]')?.getAttribute('data-roi').split(',').map(Number) ?? null;
  `);
  const pastNow = () => cdp.eval(`return window.__lyflow.stores.graph.getState().past.length;`);
  // 方向键微调：一下 0.1 mm（Shift ×10），每下一条撤销；Ctrl+Z 回去
  const v0 = await roiValue('template1DatumRoi');
  const pastNudge = await pastNow();
  await pressKey(cdp, 'ArrowRight', 39);
  await pressKey(cdp, 'ArrowUp', 38, ['shift']);
  await nextFrames(cdp);
  const nudged = {
    value: await roiValue('template1DatumRoi'),
    steps: (await pastNow()) - pastNudge,
  };
  await pressCtrl(cdp, 'z');
  await pressCtrl(cdp, 'z');
  await nextFrames(cdp);
  report.ok(
    '焦点在框上按 → 挪 0.1 mm、Shift+↑ 挪 1 mm，各一条撤销；Ctrl+Z 两下回去',
    JSON.stringify(nudged) ===
      JSON.stringify({
        value: v0.map((x, i) => Number((x + (i % 2 === 0 ? 0.1 : 1)).toFixed(6))),
        steps: 2,
      }) && JSON.stringify(await roiValue('template1DatumRoi')) === JSON.stringify(v0),
    JSON.stringify({ v0, nudged }),
  );

  // 6. 跑
  const run = await runAndWait(cdp, () => pressF5(cdp), 180_000);
  const failed = Object.entries(run.nodes)
    .filter(([, n]) => n.state === 'error')
    .map(([id, n]) => `${id}:${n.errors?.[0]?.code}:${n.errors?.[0]?.message}`);
  report.ok('整张图跑通', run.status === 'ok', failed.join(' | ') || run.status);

  // 跑过之后再拖框：松手补一次正式运行（开着自动运行；拼图时框没画齐、节点没跑过的那几次不跑）
  const before = await cdp.eval(`return window.__lyflow.stores.execution.getState().runId;`);
  // 跑完之后底图换成输入端口上的那一片、相机可能跟着重新取景：等框在屏幕上停稳了再按（不然按下去的地方已经不是框）
  let g1 = await roiGeometry(cdp);
  for (let i = 0; i < 20; i += 1) {
    await sleep(150);
    const g = await roiGeometry(cdp);
    const steady =
      JSON.stringify(g?.boxes?.template1DatumRoi?.center) ===
      JSON.stringify(g1?.boxes?.template1DatumRoi?.center);
    g1 = g;
    if (steady && g?.boxes?.template1DatumRoi) break;
  }
  const box = g1?.boxes?.template1DatumRoi;
  mustOk(Boolean(box), '跑过之后 2D 框还在', JSON.stringify(g1));
  await dragMouse(cdp, box.center, { x: box.center.x + 6, y: box.center.y }, { steps: 6 });
  // 再撞上时看得出是哪一步没走到：框没跟着动（没按中）、自动运行关着、节点不是跑过的状态
  const afterDrag = await cdp.eval(`
    const s = window.__lyflow.stores.execution.getState();
    return { autoRun: window.__lyflow.stores.ui.getState().autoRun, runStatus: s.runStatus, preview: s.preview,
             state: s.nodes.get(${lit(locate)})?.state ?? null };
  `);
  afterDrag.moved =
    JSON.stringify(await roiValue('template1DatumRoi')) !== JSON.stringify(box.value);
  const reran = await cdp
    .waitFor(
      `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId !== ${lit(before)} && !s.preview && s.runStatus !== 'running' && s.runStatus !== 'idle'
                ? { targets: s.targets, status: s.runStatus } : null; })()`,
      { timeoutMs: 60_000, what: '拖完框松手补的运行' },
    )
    .catch(async (e) => ({
      error: String(e),
      final: await cdp.eval(`
    const s = window.__lyflow.stores.execution.getState();
    return { runId: s.runId, runStatus: s.runStatus, preview: s.preview, error: s.error ?? null,
             selected: [...window.__lyflow.stores.ui.getState().selectedNodes] };
  `),
    }));
  report.ok(
    '跑过之后拖框松手：补一次正式运行、算的是 locate_template',
    Array.isArray(reran?.targets) && reran.targets.includes(locate),
    JSON.stringify({ reran, afterDrag }),
  );
  await pressCtrl(cdp, 'z');
  await nextFrames(cdp);

  // 最终画布：样本云与变换后的框（只读）也叠上了
  await cdp
    .waitFor(
      `(() => { const v = document.querySelector('.lyflow-viewer');
              return window.__lyflow.stores.execution.getState().runStatus !== 'running'
                && Number(v?.getAttribute('data-overlay')) >= 4 && v?.getAttribute('data-view') === 'cloud'; })()`,
      { timeoutMs: 5000, what: '样本云上叠着变换后的框' },
    )
    .catch(() => {});
  const view = await cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    return { overlay: Number(v.getAttribute('data-overlay')), view: v.getAttribute('data-view'),
             node: v.getAttribute('data-node') };
  `);
  report.ok(
    '跑完之后样本云上叠着变换后的四个框（只读）',
    view.overlay >= 4 && view.view === 'cloud',
    JSON.stringify(view),
  );
  // 截图前整理一下布局，再适配视图
  await cdp.eval(`
    [...document.querySelectorAll('.lyflow-toolbar button')].find((b) => b.textContent.trim() === '整理')?.click();
    return true;
  `);
  await cdp.waitFor(`!document.querySelector('.lyflow-canvas[data-layout-moving]')`, {
    timeoutMs: 5000,
    what: '整理布局的过渡结束',
  });
  await fitCanvas(cdp);
  const shotPath = process.env.LYFLOW_E2E_SCREENSHOT;
  if (shotPath) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const target = path.isAbsolute(shotPath) ? shotPath : path.join(ROOT, shotPath);
    fs.writeFileSync(target, Buffer.from(shot.data, 'base64'));
    console.log(`  （最终画布截图写到了 ${target}）`);
  }
  built = { read, locate };
}

/** Edge Peek 打开 ScanPair 边，点进 merged 用 3D 视图画出点云。 */
async function suiteBundlePeek(cdp, report) {
  if (!built) return;
  report.section('Edge Peek 看 ScanPair 边 —— 开窗列出字段，点进 merged 画出点云');

  await select(cdp, built.read);
  await setCamera(cdp, '3d');
  const edge = await cdp.eval(`
    const doc = window.__lyflow.stores.graph.getState().doc;
    return doc.edges.find((e) => e.from.node === ${lit(built.read)} && e.to.node === ${lit(built.locate)})?.id ?? null;
  `);
  mustOk(
    typeof edge === 'string',
    '找得到 read_scan → locate_template 那条 ScanPair 边',
    String(edge),
  );
  // 走边的右键菜单「查看内容」（与双击同一个 openPeek），免得双击落点被节点挡住
  const opened = await cdp.eval(`
    const group = document.querySelector('.react-flow__edge[data-id="${edge}"]');
    const p = group?.querySelector('.react-flow__edge-interaction') ?? group?.querySelector('path');
    if (!p) return 'no-edge';
    const len = p.getTotalLength();
    const pt = p.getPointAtLength(len / 2);
    const s = new DOMPoint(pt.x, pt.y).matrixTransform(p.getScreenCTM());
    group.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: s.x, clientY: s.y }));
    await new Promise((r) => setTimeout(r, 150));
    const item = document.querySelector('[data-testid="edge-ctx-peek"]');
    if (!item) return 'no-menu';
    item.click();
    await new Promise((r) => setTimeout(r, 250));
    return 'ok';
  `);
  mustOk(opened === 'ok', '边的右键菜单打开了查看器', opened);
  const win = await cdp
    .waitFor(
      `(() => { const w = window.__lyflow.snapshot().peek.find((x) => x.edgeId === ${lit(edge)}); return w ?? null; })()`,
      { timeoutMs: 5000, what: 'Peek 窗' },
    )
    .catch(() => null);
  mustOk(win !== null, '开出了一个 Peek 窗');
  await cdp.waitFor(
    `!!document.querySelector('[data-peek-id="${win.id}"] [data-testid="peek-field-merged"]')`,
    { timeoutMs: 5000, what: '字段表里的 merged' },
  );
  await cdp.eval(
    `document.querySelector('[data-peek-id="${win.id}"] [data-testid="peek-field-merged"]').click(); return true;`,
  );
  const cloud = await cdp
    .waitFor(
      `(() => { const el = document.querySelector('[data-peek-id="${win.id}"]');
              const count = el?.querySelector('.lyflow-peek-cloud__count')?.textContent;
              return el && el.querySelector('[data-testid="peek-cloud-canvas"] canvas') && count
                ? { view: el.getAttribute('data-view'), field: el.getAttribute('data-field'), count } : null; })()`,
      { timeoutMs: 15_000, what: 'merged 的点云' },
    )
    .catch(() => null);
  report.ok(
    '点进 merged 用 3D 视图画出了点云',
    cloud?.view === 'cloud3d' && cloud?.field === 'merged',
    JSON.stringify(cloud),
  );
  await cdp.eval(`window.__lyflow.stores.peek.getState().closeAll(); return true;`);
}

/** 编辑时把 datum 框拖到错误一侧，节点立即标红并显示诊断；撤销一次回到干净。 */
async function suiteDragWrongSide(cdp, report) {
  if (!built) return;
  report.section('2D 视图里把 datum 框拖到缝的另一侧 → 立即标红 + 诊断');

  await select(cdp, built.locate);
  await setCamera(cdp, '2d');
  await cdp.waitFor(
    `document.querySelector('[data-testid="roi-layer"]')?.getAttribute('data-map')`,
    {
      timeoutMs: 10_000,
      what: '拖框层',
    },
  );
  const g = await roiGeometry(cdp);
  await dragMouse(cdp, g.boxes.template1DatumRoi.center, screenOf(g.map, 12, 160.5), { steps: 10 });
  const bad = await waitValidated(cdp, built.locate, true, 3000);
  // 措辞归 core，这里只验它被原样贴到了节点上和控件下面
  const diag = (bad?.diags ?? []).find(
    (d) => d.paramPath === 'template1DatumRoi' && d.code === 'bad_param',
  );
  const inspector = await cdp.eval(`
    const row = document.querySelector('[data-testid="param-template1DatumRoi"]');
    return { error: row?.getAttribute('data-param-error') ?? null,
             message: row?.querySelector('.lyflow-insp-param__error')?.textContent ?? null };
  `);
  // 一整段拖动是一条撤销
  await cdp.eval(`window.__lyflow.stores.graph.getState().undo(); return true;`);
  const fixed = await waitValidated(cdp, built.locate, false, 3000);
  report.ok(
    '松手后 locate_template 标红，同一条诊断贴在节点上和 Inspector 控件下；撤销一次回到干净',
    bad?.invalid === '1' &&
      !!diag?.message &&
      bad.text === diag.message &&
      inspector.error === '1' &&
      inspector.message === diag.message &&
      fixed?.invalid === '0',
    JSON.stringify({ bad, inspector, fixed: fixed?.invalid }),
  );
  await setCamera(cdp, '3d');
}

/** 主预览的图像模式：图像节点画自己的输出；image.crop 画输入那张图、像素框可拖、一次拖动一条撤销。 */
async function suiteImageMainView(cdp, report) {
  report.section('主预览的图像模式：画哪张图、像素框拖动写回参数（可撤销）');
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'img', op: 'test.make_image', params: { width: 640, height: 400, channels: 3 } },
      { key: 'crop', op: 'image.crop', params: { roi: [100, 50, 300, 250] } },
    ],
    [{ from: ['img', 'image'], to: ['crop', 'image'] }],
  );
  const run = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(run.status === 'ok', '图像链路跑通', JSON.stringify(run.nodes));

  const pane = async (nodeId) => {
    await select(cdp, nodeId);
    for (let i = 0; i < 80; i += 1) {
      const got = await cdp.eval(`
        const v = document.querySelector('.lyflow-viewer');
        const p = v && v.getAttribute('data-node') === ${lit(nodeId)}
          ? v.querySelector('[data-testid="viewer-image-pane"]') : null;
        const img = p ? p.querySelector('[data-testid="viewer-image"]') : null;
        if (!p || !img || Number(img.getAttribute('data-w')) === 0) return null;
        const box = p.querySelector('.lyflow-roi-box');
        const r = box ? box.getBoundingClientRect() : null;
        return {
          view: v.getAttribute('data-view'),
          source: p.getAttribute('data-source'),
          sourceNode: p.getAttribute('data-source-node'),
          rois: Number(p.getAttribute('data-rois')),
          box: r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null,
          roi: box ? box.getAttribute('data-roi') : null,
        };
      `);
      if (got) return got;
      await sleep(120);
    }
    return null;
  };

  const img = await pane(ids.img);
  const crop = await pane(ids.crop);
  report.ok(
    '图像节点画自己的输出；image.crop 画输入那张图（上游 img）、一个像素框、框的值就是参数',
    img?.view === 'image' &&
      img.source === 'output' &&
      img.rois === 0 &&
      crop?.source === 'input' &&
      crop.sourceNode === ids.img &&
      crop.rois === 1 &&
      crop.roi === '100,50,300,250',
    JSON.stringify({ img, crop }),
  );
  mustOk(Boolean(crop?.box), '框在画面上', JSON.stringify(crop));
  const scale = crop.box.w / 200; // 屏幕像素 / 原图像素
  const from = {
    x: Math.round(crop.box.x + crop.box.w / 2),
    y: Math.round(crop.box.y + crop.box.h / 2),
  };
  await dragMouse(cdp, from, { x: from.x + 60, y: from.y + 30 }, { steps: 10 });
  const roiOf = () =>
    cdp.eval(`
    return window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(ids.crop)}).params.roi;
  `);
  const moved = await roiOf();
  await cdp.eval(`window.__lyflow.stores.graph.getState().undo(); return true;`);
  const undone = await roiOf();
  // 平移 60 / 30 个屏幕像素 = 60/scale、30/scale 个原图像素；宽高不变（取整到像素，±1）
  const dx = 60 / scale;
  const dy = 30 / scale;
  report.ok(
    '真鼠标拖框身：参数整体平移了屏幕位移 ÷ 缩放、宽高不变；撤销一次回到拖之前',
    Array.isArray(moved) &&
      Math.abs(moved[0] - (100 + dx)) <= 1.5 &&
      Math.abs(moved[1] - (50 + dy)) <= 1.5 &&
      moved[2] - moved[0] === 200 &&
      moved[3] - moved[1] === 200 &&
      JSON.stringify(undone) === JSON.stringify([100, 50, 300, 250]),
    JSON.stringify({ moved, undone, dx, dy, scale }),
  );
}

// 大图预览（docs/large-image-plan.md，ADR-0028）：拖参数时的预览运行在源头把大图缩小，主预览角上写明是预览
async function suiteImagePreviewScale(cdp, report) {
  report.section('大图预览（ADR-0028）：预览运行把 8.4 MP 的图缩到 1/2，主预览角标「预览 1/2」');
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'img', op: 'test.make_image', params: { width: 4100, height: 2050, channels: 1 } },
      { key: 'crop', op: 'image.crop', params: { roi: [1000, 500, 3000, 1500] } },
    ],
    [{ from: ['img', 'image'], to: ['crop', 'image'] }],
  );
  const full = await runAndWait(cdp, () => pressF5(cdp));
  mustOk(full.status === 'ok', '大图链路跑通', JSON.stringify(full.nodes));
  await select(cdp, ids.crop);

  /** 等主预览画的是 pixelScale = want 的那张图，读出角标与原图宽度。 */
  const look = async (want) => {
    for (let i = 0; i < 100; i += 1) {
      const got = await cdp.eval(`
        const p = document.querySelector('[data-testid="viewer-image-pane"]');
        const img = p ? p.querySelector('[data-testid="viewer-image"]') : null;
        if (!img || img.getAttribute('data-pixel-scale') !== ${lit(String(want))} || Number(img.getAttribute('data-w')) === 0) return null;
        if (img.getAttribute('data-stale') === '1') return null;
        return {
          badge: p.querySelector('[data-testid="viewer-image-preview-scale"]')?.textContent ?? null,
          fullW: Number(img.getAttribute('data-full-w')),
        };
      `);
      if (got) return got;
      await sleep(120);
    }
    return null;
  };

  const fitted = await look(1);
  mustOk(
    fitted !== null && fitted.badge === null,
    '正式结果：没有预览角标',
    JSON.stringify(fitted),
  );
  // 与拖参数时同一条路（lib/preview.ts）：mode = preview、只跑到 crop
  const pv = await runAndWait(cdp, () =>
    cdp.eval(
      `void window.__lyflow.run({ targets: [${lit(ids.crop)}], preview: true }); return true;`,
    ),
  );
  const during = await look(2);
  const back = await runAndWait(cdp, () => pressF5(cdp));
  const after = await look(1);
  report.ok(
    '预览运行画缩小 1/2 的图（2050 宽）并标「预览 1/2」；再正式运行回到原图、角标消失',
    pv.status === 'ok' &&
      during?.fullW === 2050 &&
      during.badge === '预览 1/2' &&
      back.status === 'ok' &&
      after?.badge === null,
    JSON.stringify({ during, after }),
  );
}

export const measureBuildSuites = [
  suiteBuildFromBlank,
  suiteBundlePeek,
  suiteDragWrongSide,
  suiteImageMainView,
  suiteImagePreviewScale,
];
