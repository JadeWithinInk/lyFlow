// 多模板框的分组：多模板的框分开处理。一张三模板的图，2D 视图切到
// 每个槽时恰好画出那个槽的 4 个框；拖槽 2 的框只改槽 2 的参数；「复制到其它槽」。
// 数据是合成的，写在临时工作区里。

import fs from 'node:fs';
import path from 'node:path';

import { ROOT } from './harness.mjs';
import {
  profile,
  roiGeometry,
  SCAN_DECL,
  screenOf,
  setCamera,
  waitValidated,
  writePcd,
} from './measure-build.mjs';
import {
  buildGraph,
  clickAt,
  dragMouse,
  lit,
  mustOk,
  newDoc,
  nextFrames,
  select,
} from './page.mjs';

/** 三个槽的模板文件（槽 1 用默认文件名，槽 2 / 3 也是各自槽的默认值）与各自在 x 上的错位（毫米）。
 *  错开是为了让三片底图的包围盒不同 —— 切槽之后能断言底图真的换了。 */
const SLOTS = [
  { k: 1, left: 'left_template.pcd', right: 'right_template.pcd', shift: 0 },
  { k: 2, left: 'f2_left.pcd', right: 'f2_right.pcd', shift: 2 },
  { k: 3, left: 'f3_left.pcd', right: 'f3_right.pcd', shift: -2 },
];
const ROLES = ['Datum', 'Target', 'SeamLeft', 'SeamRight'];

/** 每个槽的四框（毫米）：与夹具同形，跟着模板一起错位。 */
function slotBoxes(shift) {
  const at = ([x0, y0, x1, y1]) => [x0 + shift, y0, x1 + shift, y1];
  return {
    Datum: at([-15, 163, -5, 167]),
    Target: at([5, 162, 15, 166]),
    SeamLeft: at([-4.5, 164, -1.5, 167]),
    SeamRight: at([1.5, 163, 4.5, 166]),
  };
}

function makeScene(ws) {
  const root = path.join(ws.dir, '三模板');
  const point = path.join(root, 'point');
  const templates = path.join(root, 'StandardGap');
  fs.mkdirSync(point, { recursive: true });
  fs.mkdirSync(templates, { recursive: true });
  const master = profile(0);
  const sensor = (pts) => pts.map(([x, y]) => [x / 1000, 0, y / 1000]);
  writePcd(path.join(point, 'LaserProfile_L0_Master_x.pcd'), sensor(master));
  writePcd(path.join(point, 'LaserProfile_R1_Slave_x.pcd'), sensor(profile(0.025)));
  for (const s of SLOTS) {
    const side = (left) =>
      master.filter(([x]) => x < 0 === left).map(([x, y]) => [(x + s.shift) / 1000, y / 1000, 0]);
    writePcd(path.join(templates, s.left), side(true));
    writePcd(path.join(templates, s.right), side(false));
  }
  return { root, point, templates };
}

const paramsOf = (cdp, nodeId) =>
  cdp.eval(`
  return window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(nodeId)}).params;
`);

/** 页面里取一个框参数的 JSON 串，给条件等待用。 */
const roiOf = (nodeId, name) =>
  `JSON.stringify(window.__lyflow.stores.graph.getState().doc.nodes.find((n) => n.id === ${lit(nodeId)}).params[${lit(name)}])`;

/** 切换条的状态：每个标签页的名字、key、是否选中；当前画了几个框、叫什么、底图包围盒。 */
function frameState(cdp) {
  return cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    const tabs = [...document.querySelectorAll('[data-testid="roi-frame-tab"]')].map((t) => ({
      label: t.textContent.trim(), key: t.getAttribute('data-frame'), active: t.getAttribute('data-active') === '1',
    }));
    const layer = document.querySelector('[data-testid="roi-layer"]');
    const boxes = layer ? [...layer.querySelectorAll('.lyflow-roi-box')].map((b) => ({
      param: b.getAttribute('data-testid').replace('roi-box-', ''),
      value: b.getAttribute('data-roi').split(',').map(Number),
    })) : [];
    const groups = [...document.querySelectorAll('.lyflow-insp__group--frame')].map((g) => ({
      name: g.getAttribute('data-testid').replace('inspector-frame-', ''), open: g.getAttribute('data-open') === '1',
    }));
    return {
      tabs, boxes, groups,
      frame: v?.getAttribute('data-roi-frame') ?? null,
      edit: Number(v?.getAttribute('data-roi-edit') ?? 0),
      layerCount: Number(layer?.getAttribute('data-count') ?? 0),
      backdrop: Number(v?.getAttribute('data-backdrop') ?? 0),
      backdropBounds: v?.getAttribute('data-backdrop-bounds') ?? null,
      mapped: !!layer?.getAttribute('data-map'),
    };
  `);
}

/** 真实鼠标点一下切换条上的第 i 个标签页，等视图换到那一组、底图也读完。 */
async function clickTab(cdp, index) {
  const pt = await cdp.waitFor(
    `(() => {
    const t = document.querySelectorAll('[data-testid="roi-frame-tab"]')[${index}];
    if (!t) return null;
    const r = t.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    return t.contains(document.elementFromPoint(x, y)) && { x, y, key: t.getAttribute('data-frame') };
  })()`,
    { timeoutMs: 5000, what: `槽 ${index + 1} 的切换按钮可点击` },
  );
  const prev = await cdp.eval(`
    const v = document.querySelector('.lyflow-viewer');
    return { frame: v?.getAttribute('data-roi-frame') ?? null, bounds: v?.getAttribute('data-backdrop-bounds') ?? null };
  `);
  await clickAt(cdp, pt);
  await cdp.waitFor(
    `(() => { const v = document.querySelector('.lyflow-viewer');
              return v?.getAttribute('data-roi-frame') === ${lit(pt.key)} && Number(v.getAttribute('data-backdrop')) > 0
                && document.querySelector('[data-testid="roi-layer"]')?.getAttribute('data-map'); })()`,
    { timeoutMs: 15_000, what: `切到第 ${index + 1} 个槽` },
  );
  // 换槽之后底图是异步读的，读完之前 data-backdrop 还是上一槽的：等包围盒换掉
  if (prev.frame !== pt.key) {
    await cdp
      .waitFor(
        `document.querySelector('.lyflow-viewer')?.getAttribute('data-backdrop-bounds') !== ${lit(prev.bounds)}`,
        { timeoutMs: 15_000, what: `槽 ${index + 1} 的底图读完` },
      )
      .catch(() => {});
  }
  // 框的位置由每帧的布局摆上去
  await nextFrames(cdp, 3);
  return pt.key;
}

const expectedParams = (k) => ROLES.map((r) => `template${k}${r}Roi`).sort();

async function openTemplateScene(cdp, ws) {
  const hasTemplate = await cdp.eval(
    `return window.__lyflow.stores.manifest.getState().operatorsById.has('gap.locate_template');`,
  );
  mustOk(hasTemplate, '多模板分组需要 solution-gap 包和 gap-template 模块');
  const scene = makeScene(ws);
  await newDoc(cdp);
  await cdp.eval(
    `window.__lyflow.stores.peek.getState().closeAll(); window.__lyflow.stores.ui.getState().setPinnedNode(null); return true;`,
  );
  const locateParams = {
    templateDir: scene.templates,
    template2Enabled: true,
    template3Enabled: true,
  };
  for (const s of SLOTS) {
    for (const [role, box] of Object.entries(slotBoxes(s.shift)))
      locateParams[`template${s.k}${role}Roi`] = box;
  }
  const ids = await buildGraph(
    cdp,
    [
      { key: 'read', op: 'gap.read_scan', params: { dir: scene.point, ...SCAN_DECL } },
      { key: 'locate', op: 'gap.locate_template', params: locateParams },
    ],
    [{ from: ['read', 'scan'], to: ['locate', 'scan'] }],
  );
  const locate = ids.locate;
  await select(cdp, locate);
  await setCamera(cdp, '2d');
  await cdp.waitFor(
    `(() => { const v = document.querySelector('.lyflow-viewer');
              return v && Number(v.getAttribute('data-backdrop')) > 0 && Number(v.getAttribute('data-roi-edit')) > 0
                && document.querySelector('[data-testid="roi-layer"]')?.getAttribute('data-map'); })()`,
    { timeoutMs: 20_000, what: '模板底图与可拖框' },
  );
  const clean = await waitValidated(cdp, locate, false);
  mustOk(clean?.invalid === '0', '三个模板槽的初始配置有效', clean);
  return locate;
}

/** 切槽恰好 4 个框、拖槽 2 只改槽 2、复制到其它槽。 */
async function suiteSlotSwitch(cdp, report, ws) {
  report.section('三模板的图 —— 切槽各 4 个框、拖槽 2 只改槽 2、复制到其它槽');
  const locate = await openTemplateScene(cdp, ws);

  // 每个槽：恰好 4 个框（DOM / 拖框层 / 视图三处计数）、是它自己的四个参数和值、标签页高亮、
  // Inspector 只展开它那一节；三个槽的底图各不相同。并成一条，detail 写明哪个槽哪一部分不对
  const bounds = new Set();
  const wrong = [];
  let st = null;
  for (let i = 0; i < SLOTS.length; i += 1) {
    const s = SLOTS[i];
    await clickTab(cdp, i);
    st = await frameState(cdp);
    const want = slotBoxes(s.shift);
    const params = st.boxes.map((b) => b.param).sort();
    if (!(st.boxes.length === 4 && st.layerCount === 4 && st.edit === 4)) {
      wrong.push(
        `模板 ${s.k} 框数 boxes=${st.boxes.length} layer=${st.layerCount} edit=${st.edit}`,
      );
    }
    if (JSON.stringify(params) !== JSON.stringify(expectedParams(s.k)))
      wrong.push(`模板 ${s.k} 参数 ${JSON.stringify(params)}`);
    if (
      !st.boxes.every(
        (b) =>
          JSON.stringify(b.value) ===
          JSON.stringify(want[ROLES.find((r) => b.param === `template${s.k}${r}Roi`)]),
      )
    ) {
      wrong.push(`模板 ${s.k} 值 ${JSON.stringify(st.boxes.map((b) => [b.param, b.value]))}`);
    }
    if (!(st.tabs[i]?.active === true && st.tabs.filter((t) => t.active).length === 1))
      wrong.push(`模板 ${s.k} 标签页 ${JSON.stringify(st.tabs)}`);
    const open = st.groups
      .filter((g) => g.open)
      .map((g) => g.name)
      .join();
    if (open !== `模板槽 ${s.k}`) wrong.push(`模板 ${s.k} 展开的节 ${open}`);
    bounds.add(st.backdropBounds);

    if (s.k === 2) {
      const shotPath = process.env.LYFLOW_E2E_MULTI_TEMPLATE_SHOT;
      if (shotPath) {
        const clip = await cdp.eval(`
          const r = document.querySelector('.lyflow-viewer').getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height, scale: 1 };
        `);
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
        const target = path.isAbsolute(shotPath) ? shotPath : path.join(ROOT, shotPath);
        fs.writeFileSync(target, Buffer.from(shot.data, 'base64'));
        console.log(`  （槽 2 的 2D 视图截图写到了 ${target}）`);
      }
    }
  }
  if (bounds.size !== 3) wrong.push(`底图包围盒只有 ${bounds.size} 种`);
  report.ok(
    '点三个槽的标签页：各画出自己的 4 个框、高亮与 Inspector 跟着换，底图换成各自的模板云',
    wrong.length === 0,
    wrong.join('; '),
  );

  // 拖槽 2 的 datum：只改槽 2 的参数
  await clickTab(cdp, 1);
  const before = await paramsOf(cdp, locate);
  const g = await roiGeometry(cdp);
  const d2 = g.boxes.template2DatumRoi;
  const cx = (d2.value[0] + d2.value[2]) / 2;
  const cy = (d2.value[1] + d2.value[3]) / 2;
  await dragMouse(cdp, d2.center, screenOf(g.map, cx + 1.5, cy - 0.5), { steps: 10 });
  await cdp
    .waitFor(
      `${roiOf(locate, 'template2DatumRoi')} !== ${lit(JSON.stringify(before.template2DatumRoi))}`,
      { timeoutMs: 5000, what: '拖完槽 2 的 datum 写回参数' },
    )
    .catch(() => {});
  const after = await paramsOf(cdp, locate);
  const changed = Object.keys({ ...before, ...after }).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  );
  const moved = after.template2DatumRoi.map((v, i) => v - before.template2DatumRoi[i]);
  report.ok(
    '真鼠标拖槽 2 的 datum：只有 template2DatumRoi 变了，拖动量对得上（x +1.5、y −0.5 mm，误差 < 0.35）',
    JSON.stringify(changed) === JSON.stringify(['template2DatumRoi']) &&
      Math.abs(moved[0] - 1.5) < 0.35 &&
      Math.abs(moved[2] - 1.5) < 0.35 &&
      Math.abs(moved[1] + 0.5) < 0.35,
    JSON.stringify({ changed, moved }),
  );

  // 复制到其它槽：其余启用槽的四框与当前槽（槽 2）相同，切到槽 3 画的就是复制过来的框
  const src = Object.fromEntries(ROLES.map((r) => [r, after[`template2${r}Roi`]]));
  const copyAt = await cdp.eval(`
    const b = document.querySelector('[data-testid="roi-copy-frame"]');
    if (!b || b.disabled) return null;
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  `);
  mustOk(copyAt !== null, '切换条上有「复制到其它槽」且可点');
  await clickAt(cdp, copyAt);
  await cdp
    .waitFor(
      `${roiOf(locate, 'template1DatumRoi')} !== ${lit(JSON.stringify(after.template1DatumRoi))}`,
      { timeoutMs: 5000, what: '复制到其它槽写回参数' },
    )
    .catch(() => {});
  const copied = await paramsOf(cdp, locate);
  await clickTab(cdp, 2);
  st = await frameState(cdp);
  report.ok(
    '点「复制到其它槽」：三个槽的四框都与模板 2 相同，切到模板 3 画的就是复制过来的框',
    [1, 2, 3].every((k) =>
      ROLES.every((r) => JSON.stringify(copied[`template${k}${r}Roi`]) === JSON.stringify(src[r])),
    ) &&
      st.boxes.length === 4 &&
      st.boxes.every(
        (b) =>
          JSON.stringify(b.value) ===
          JSON.stringify(src[ROLES.find((r) => b.param === `template3${r}Roi`)]),
      ),
    JSON.stringify({
      copied: [1, 3].map((k) => ROLES.map((r) => copied[`template${k}${r}Roi`])),
      boxes: st.boxes,
    }),
  );
  await setCamera(cdp, '3d');
}

export const multiTemplateSuites = [suiteSlotSwitch];
