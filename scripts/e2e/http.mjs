// HttpTransport 的验收：Node 桩服务器 + 系统 Chrome/Edge（CDP）驱动
// examples/host-react。跑法与前置条件见 ./README.md 的「e2e:http」。

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Cdp, sleep, waitForTarget } from './cdp.mjs';
import { assertPortsFree, findBrowser, killTree, ROOT, Report } from './harness.mjs';
import {
  buildGraph,
  lit,
  mustOk,
  newDoc,
  pressCtrl,
  runAndWait,
  selectAndReadViewer,
} from './page.mjs';
import { resultViewerSuites } from './result-viewer.mjs';

const API_PORT = Number(process.env.LYFLOW_HTTP_PORT ?? 8788);
const HOST_PORT = Number(process.env.LYFLOW_HOST_PORT ?? 5174);
const CDP_PORT = Number(process.env.LYFLOW_HTTP_CDP_PORT ?? 9333);
const TOKEN = process.env.LYFLOW_HTTP_TOKEN ?? crypto.randomBytes(12).toString('hex');

const CLI = process.env.LYFLOW_CLI ?? path.join(ROOT, 'target', 'debug', 'lyflow.exe');
const installedHost = process.env.LYFLOW_PACKAGED_HOST;

function waitForHttp(url, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    let last = '还没开始';
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
        if (res.ok) return true;
        last = `HTTP ${res.status}`;
      } catch (e) {
        last = e.message;
      }
      await sleep(250);
    }
    throw new Error(`等不到 ${what}（${url}）：${last}`);
  })();
}

function tail(child, keep = 40) {
  const lines = [];
  const push = (c) => {
    lines.push(c.toString());
    if (lines.length > keep) lines.shift();
  };
  child.stdout?.on('data', push);
  child.stderr?.on('data', push);
  return lines;
}

// ---------------------------------------------------------------- 各分组

/** 宿主与包共用同一个 React：宿主组件里调包内 store 的 hook 不炸。 */
const SEED_SNIPPET = 'http_user_snippet';
const SEED_CLOUD = '模板/左模板.pcd';

/** 宿主集成那一组要的工作区文件：一个用户片段、一片点云文件（宿主集成的 HTTP 那一半）。
 *  编辑器启动时就去扫片段，所以要在起桩服务器之前放好。 */
function seedWorkspaceFiles(ws) {
  fs.mkdirSync(path.join(ws, 'snippets'));
  fs.writeFileSync(
    path.join(ws, 'snippets', `${SEED_SNIPPET}.lyflow-snippet.json`),
    JSON.stringify({
      schemaVersion: 1,
      id: SEED_SNIPPET,
      label: 'HTTP 用户片段',
      nodes: [{ id: 'g', op: 'gen.synthetic' }],
      edges: [],
    }),
    'utf8',
  );
  const graph = path.join(ws, 'seed-cloud.lyflow.json');
  fs.writeFileSync(
    graph,
    JSON.stringify({
      schemaVersion: 1,
      id: 'seed-cloud',
      nodes: [{ id: 'gen', op: 'gen.synthetic', params: { pointCount: 800, seed: 3 } }],
      edges: [],
    }),
    'utf8',
  );
  fs.mkdirSync(path.join(ws, path.dirname(SEED_CLOUD)), { recursive: true });
  const r = spawnSync(CLI, ['dump', graph, 'gen:cloud', path.join(ws, SEED_CLOUD)], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`造底图点云失败：${r.stderr}`);
  fs.rmSync(graph);
}

async function suiteHost(cdp, report) {
  report.section('宿主集成：@lyflow/editor + HttpTransport');

  const probe = await cdp.eval(`
    const el = document.querySelector('[data-testid="host-probe"]');
    return {
      host: window.__lyflowHost ?? null,
      hookOk: el ? el.getAttribute('data-hook-ok') : null,
      react: el ? el.getAttribute('data-react') : null,
      editors: document.querySelectorAll('.lyflow').length,
    };
  `);
  report.ok(
    '宿主组件里调包内 store 的 hook 没炸（同一个 React 实例）',
    probe.host?.hookOk === true && probe.hookOk === '1',
    JSON.stringify(probe),
  );
  report.eq('页面上只有一个编辑器根元素', probe.editors, 1);

  // 样式隔离：宿主元素用编辑器旧的通用类名（app、toolbar、tag…）也不吃编辑器的规则，宿主的同名类规则进不了编辑器；
  // qing-steel 由宿主引入一次，编辑器不再加载第二份，宿主紧跟其后改的 token 在编辑器里生效
  const iso = await cdp.eval(`
    const style = document.createElement('style');
    style.textContent = '.app, .app__body, .toolbar, .tag, .node, .palette { outline: 3px solid rgb(4, 5, 6) }';
    const box = document.createElement('div');
    box.innerHTML = '<div class="app app__body toolbar tag node palette" data-p="named">x</div><div data-p="plain">x</div>';
    document.querySelector('.host__bar').append(box);
    const keys = ['display', 'padding', 'borderTopWidth', 'backgroundColor', 'color', 'fontFamily', 'fontSize', 'borderRadius', 'boxShadow'];
    const pick = (sel) => { const cs = getComputedStyle(box.querySelector(sel)); return keys.map((k) => cs[k]).join(' / '); };
    const named = pick('[data-p="named"]');
    const plain = pick('[data-p="plain"]');
    const leaks = [];
    let checked = 0;
    const tokenSheets = [];
    const strip = (s) => s.replace(/::?(before|after|placeholder|selection|backdrop|marker|-webkit-[\\w-]+)/g, '')
      .replace(/:(hover|active|focus-visible|focus-within|focus)/g, '');
    const walk = (sheet, rules, editor) => {
      for (const r of rules) {
        if (r instanceof CSSImportRule) walk(sheet, r.styleSheet?.cssRules ?? [], editor);
        else if (r instanceof CSSMediaRule) { if (matchMedia(r.media.mediaText).matches) walk(sheet, r.cssRules, editor); }
        else if (r instanceof CSSStyleRule) {
          if (r.style.getPropertyValue('--font-sans')) tokenSheets.push(sheet.ownerNode);
          if (!editor) continue;
          checked += 1;
          let hits = [];
          try { hits = [...document.querySelectorAll(strip(r.selectorText))]; } catch { continue; }
          if (hits.some((el) => !el.closest('.lyflow'))) leaks.push(r.selectorText);
        }
      }
    };
    for (const s of document.styleSheets) {
      walk(s, s.cssRules, (s.ownerNode?.getAttribute('data-vite-dev-id') ?? '').replace(/\\\\/g, '/').includes('/packages/editor/src/'));
    }
    document.head.append(style);
    const hostIntoEditor = [...document.querySelectorAll('.lyflow, .lyflow *')]
      .filter((el) => getComputedStyle(el).outlineColor === 'rgb(4, 5, 6)').length;
    const hostOwn = getComputedStyle(box.querySelector('[data-p="named"]')).outlineColor;
    style.remove();
    box.remove();
    const theme = document.createElement('style');
    theme.textContent = ':root { --r-md: 3px }';
    tokenSheets[0]?.after(theme);
    const root = getComputedStyle(document.querySelector('.lyflow'));
    const token = { rmd: root.getPropertyValue('--r-md').trim(), radius: root.getPropertyValue('--lyflow-radius').trim() };
    theme.remove();
    return { named, plain, leaks, checked, hostIntoEditor, hostOwn, tokenCopies: tokenSheets.length, token };
  `);
  report.eq('宿主元素带编辑器旧的通用类名，计算样式与不带类名的一致', iso.named, iso.plain);
  report.ok(
    '编辑器的样式规则不匹配编辑器根以外的元素',
    iso.checked > 0 && iso.leaks.length === 0,
    JSON.stringify({ checked: iso.checked, leaks: iso.leaks }),
  );
  report.ok(
    '宿主的同名类规则只作用于宿主自己的元素，进不了编辑器',
    iso.hostOwn === 'rgb(4, 5, 6)' && iso.hostIntoEditor === 0,
    JSON.stringify({ hostOwn: iso.hostOwn, hostIntoEditor: iso.hostIntoEditor }),
  );
  report.ok(
    'qing-steel 的 token 只加载一份，宿主紧跟其后改的 token 在编辑器里生效',
    iso.tokenCopies === 1 && iso.token.rmd === '3px' && iso.token.radius === '3px',
    JSON.stringify({ copies: iso.tokenCopies, token: iso.token }),
  );

  const snap = await cdp.eval(`return window.__lyflow.snapshot();`);
  report.eq('传输层是 http', snap.transport, 'http');
  report.ok('算子表读到了（≥16）', snap.operatorCount >= 16, String(snap.operatorCount));

  // 用户片段经 GET /lyflow/snippets 进节点面板，标着「用户」
  await cdp
    .waitFor(`!!document.querySelector('[data-testid="snippet-${SEED_SNIPPET}"]')`, {
      timeoutMs: 10_000,
      what: '节点面板里出现工作区的用户片段',
    })
    .catch(() => {});
  const snippetRow = await cdp.eval(`
    const row = document.querySelector('[data-testid="snippet-${SEED_SNIPPET}"]');
    return row ? row.textContent : null;
  `);
  report.ok(
    '工作区 snippets/ 里的片段经 HTTP 出现在节点面板（标着「用户」）',
    typeof snippetRow === 'string' &&
      snippetRow.includes('HTTP 用户片段') &&
      snippetRow.includes('用户'),
    String(snippetRow),
  );

  // 2D 拖框的模板底图走 GET /lyflow/files/cloud：相对路径按图所在目录解析，载荷与 clouds 端点同一布局
  const cloud = await cdp.eval(`
    const buf = await window.__lyflow.transport.loadCloudFile(${lit(SEED_CLOUD)}, "demo.lyflow.json", 100);
    const v = new DataView(buf);
    return { magic: v.getUint32(0, true) === 0x4350594c, shown: v.getUint32(4, true), total: v.getUint32(8, true) };
  `);
  report.eq('经 HTTP 读磁盘上的点云文件（抽稀到 maxPoints）', cloud, {
    magic: true,
    shown: 100,
    total: 800,
  });
}

/** 打开图 → 改参数 → 运行 → 看 3D → 取图级输出。 */
async function suiteEditAndRun(cdp, report, ws) {
  report.section('HttpTransport：打开图、改参数、运行、3D、图级输出');

  const rel = 'demo.lyflow.json';
  const doc = {
    schemaVersion: 1,
    id: 'http-demo',
    name: 'http 演示',
    nodes: [
      {
        id: 'gen',
        op: 'gen.synthetic',
        params: { pointCount: 20000, seed: 5 },
        ui: { position: { x: 40, y: 80 } },
      },
      {
        id: 'voxel',
        op: 'filter.voxel_grid',
        params: { leafSize: [0.02, 0.02, 0.02] },
        ui: { position: { x: 300, y: 80 } },
      },
    ],
    edges: [
      { id: 'e1', from: { node: 'gen', port: 'cloud' }, to: { node: 'voxel', port: 'cloud' } },
    ],
    outputs: { thinned: { node: 'voxel', port: 'cloud' } },
  };
  fs.writeFileSync(path.join(ws, rel), JSON.stringify(doc, null, 2), 'utf8');

  const opened = await cdp.eval(`
    const b = window.__lyflow;
    const loaded = await b.transport.loadGraph(${lit(rel)});
    b.stores.graph.getState().loadDoc(loaded.doc, ${lit(rel)});
    b.stores.ui.getState().clearSelection();
    const g = b.stores.graph.getState();
    return { nodes: g.doc.nodes.length, edges: g.doc.edges.length, outputs: Object.keys(g.doc.outputs ?? {}) };
  `);
  report.eq('经 HTTP 打开的图：两个节点、一条边、图级输出声明都回来了', opened, {
    nodes: 2,
    edges: 1,
    outputs: ['thinned'],
  });

  // 存盘也走 HTTP：改一次参数再写回工作区
  await cdp.eval(`
    const b = window.__lyflow;
    b.stores.graph.getState().setParam('gen', 'pointCount', 24000);
    const g = b.stores.graph.getState();
    await b.transport.saveGraph(${lit(rel)}, g.doc);
    b.stores.graph.getState().markSaved(${lit(rel)});
    return b.stores.graph.getState().doc.nodes.find((n) => n.id === 'gen').params.pointCount;
  `);
  const onDisk = JSON.parse(fs.readFileSync(path.join(ws, rel), 'utf8'));
  report.eq(
    '改参数后经 HTTP 存盘：磁盘上的图确实变了',
    onDisk.nodes.find((n) => n.id === 'gen').params.pointCount,
    24000,
  );

  const run = await runAndWait(cdp, () => cdp.eval(`await window.__lyflow.run(); return true;`));
  report.ok(
    '运行 ok：gen、voxel 都 done，gen 报出 24000 点，voxel 确实降了采样',
    run.status === 'ok' &&
      run.nodes.gen?.state === 'done' &&
      run.nodes.voxel?.state === 'done' &&
      run.nodes.gen?.elementCount === 24000 &&
      run.nodes.voxel?.elementCount > 0 &&
      run.nodes.voxel.elementCount < 24000,
    JSON.stringify({ status: run.status, gen: run.nodes.gen, voxel: run.nodes.voxel }),
  );
  report.eq(
    'run_started 带回图级输出声明',
    (run.outputs ?? []).map((o) => o.name),
    ['thinned'],
  );

  const view = await selectAndReadViewer(cdp, 'voxel');
  report.ok(
    '选中 voxel → 3D 视图画出了点',
    view.count > 0 && view.hasCanvas,
    `count=${view.count} canvas=${view.hasCanvas} status=${view.status}`,
  );

  const exportDir = path.join(ROOT, 'build', 'shared-export-http');
  fs.mkdirSync(exportDir, { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: exportDir });
  await cdp.eval(`
    const select=document.querySelector('[data-testid="viewer-camera"]');
    select.value='2d';select.dispatchEvent(new Event('change',{bubbles:true}));
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    window.__sharedExportSvg=null;
    const original=URL.createObjectURL;
    URL.createObjectURL=function(blob){if(blob.type.startsWith('image/svg+xml')) blob.text().then(text=>window.__sharedExportSvg=text);return original.call(URL,blob);};
    return true;
  `);
  await cdp.waitFor(`document.querySelector('.lyflow-viewer')?.dataset.camera === '2d'`, {
    what: '2D profile camera',
  });
  const prior = new Set(fs.readdirSync(exportDir));
  await cdp.eval(`document.querySelector('[data-testid="viewer-export"]').click();return true;`);
  await cdp.waitFor(`typeof window.__sharedExportSvg === 'string'`, {
    what: 'shared SceneSpec SVG export',
  });
  const exportedSvg = await cdp.eval(`return window.__sharedExportSvg;`);
  report.ok(
    '2D PNG export uses shared scene renderer with explicit XY/m axes',
    exportedSvg.includes('X (m)') &&
      exportedSvg.includes('Y (m)') &&
      exportedSvg.includes('<circle'),
  );
  const deadline = Date.now() + 15000;
  let png;
  while (Date.now() < deadline) {
    png = fs.readdirSync(exportDir).find((n) => !prior.has(n) && n.endsWith('.png'));
    if (png) break;
    await sleep(100);
  }
  const exported = png ? fs.readFileSync(path.join(exportDir, png)) : null;
  report.ok(
    '2D shared PNG downloaded with native renderer dimensions',
    exported && exported.readUInt32BE(16) === 1100 && exported.readUInt32BE(20) === 700,
    png ?? 'no PNG download',
  );
  if (exported) fs.writeFileSync(path.join(exportDir, 'latest.png'), exported);
  fs.writeFileSync(path.join(exportDir, 'latest.svg'), exportedSvg);

  const outputs = await cdp.eval(`
    const runId = window.__lyflow.stores.execution.getState().runId;
    return await window.__lyflow.runOutputs(runId);
  `);
  report.eq(
    '图级输出按名字取到了：指向 voxel.cloud、类型是点云、元素数与节点报的一致',
    outputs?.thinned
      ? {
          node: outputs.thinned.node,
          port: outputs.thinned.port,
          type: outputs.thinned.type,
          elementCount: outputs.thinned.elementCount,
        }
      : (outputs ?? null),
    {
      node: 'voxel',
      port: 'cloud',
      type: 'PointCloud',
      elementCount: run.nodes.voxel?.elementCount,
    },
  );

  // 浏览器宿主没有文件对话框（pickPath 不给）：路径参数的框照样在，旁边不摆「浏览…」（桌面壳给的是原生的，见 subgraph 的 suiteNormalsAndPngExport）
  const noDialog = await cdp.eval(`
    const b = window.__lyflow;
    const op = [...b.stores.manifest.getState().operatorsById.values()].find((o) => o.params.some((p) => p.type === 'path'));
    if (!op) return { op: null };
    const param = op.params.find((p) => p.type === 'path').name;
    const id = b.stores.graph.getState().addNode(op.id, { x: 40, y: 320 });
    b.stores.ui.getState().setSelection([id], []);
    for (let i = 0; i < 75 && !document.querySelector('[data-testid="param-' + param + '"]'); i += 1) await new Promise((r) => setTimeout(r, 40));
    const row = document.querySelector('[data-testid="param-' + param + '"]');
    const out = { op: op.id, row: !!row, browse: !!row?.querySelector('.lyflow-ctl-btn') };
    b.stores.graph.getState().undo();
    return out;
  `);
  report.ok(
    '浏览器宿主没有文件对话框：路径参数的框照样在，旁边不摆「浏览…」',
    noDialog.op !== null && noDialog.row && !noDialog.browse,
    JSON.stringify(noDialog),
  );
}

/** 从零搭一张图、走键盘 F5：编辑动作与快捷键在浏览器宿主里也能用。 */
async function suiteBuildAndShortcut(cdp, report) {
  report.section('HttpTransport：搭图 + 快捷键运行 + 坏参数');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 12000, seed: 2 } },
      { key: 'pass', op: 'filter.passthrough' },
    ],
    [{ from: ['gen', 'cloud'], to: ['pass', 'cloud'] }],
  );

  // 焦点在编辑器根元素上，F5 才是编辑器的（A2-3）
  await cdp.eval(`document.querySelector('.lyflow').focus(); return true;`);
  const run = await runAndWait(cdp, async () => {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'F5',
      code: 'F5',
      windowsVirtualKeyCode: 116,
      nativeVirtualKeyCode: 116,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'F5',
      code: 'F5',
      windowsVirtualKeyCode: 116,
      nativeVirtualKeyCode: 116,
    });
  });
  report.eq(
    'F5 触发的运行 ok、pass 节点 done',
    [run.status, run.nodes[ids.pass]?.state],
    ['ok', 'done'],
  );

  const bad = await cdp.eval(`
    const b = window.__lyflow;
    const g = b.stores.graph.getState();
    return await b.transport.validateGraph(
      { ...g.doc, nodes: g.doc.nodes.map((n) =>
          n.id === ${lit(ids.gen)} ? { ...n, params: { ...n.params, pointCount: -1 } } : n) },
      g.filePath,
    );
  `);
  report.ok(
    '坏参数被 HTTP 校验逮到，诊断带 nodeId',
    bad.length > 0 && bad[0]?.nodeId === ids.gen,
    JSON.stringify(bad).slice(0, 200),
  );
}

/** 宿主关动效（animations={false}）：真鼠标点宿主栏上的
 *  「动效」开关，编辑器根上挂 lyflow-motion-off，新节点不播进场、新连线不长；再点回来恢复。 */
async function suiteAnimationsProp(cdp, report) {
  report.section('宿主 animations={false}：关掉之后进场与生长都不播，打开恢复');

  const toggle = async () => {
    const before = await cdp.eval(
      `return document.querySelector('.lyflow').getAttribute('data-motion');`,
    );
    const p = await cdp.eval(`
      const r = document.querySelector('[data-testid="host-animations"]').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    `);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: p.x,
      y: p.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: p.x,
      y: p.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await cdp.waitFor(
      `document.querySelector('.lyflow').getAttribute('data-motion') !== ${lit(before)}`,
      { what: '动效开关翻过来' },
    );
  };
  /** 加两个节点、连一条线，记下进场/生长标记出现过几次，以及新节点两帧后的透明度。 */
  const probe = () =>
    cdp.eval(`
    const hits = { entering: 0, growing: 0 };
    const obs = new MutationObserver((list) => {
      for (const m of list) {
        const els = m.type === 'attributes' ? [m.target]
          : [...m.addedNodes].filter((n) => n.nodeType === 1).flatMap((n) => [n, ...n.querySelectorAll('*')]);
        for (const el of els) {
          if (el.getAttribute('data-entering') !== null) hits.entering += 1;
          if (el.getAttribute('data-growing') !== null) hits.growing += 1;
        }
      }
    });
    obs.observe(document.querySelector('.react-flow'), { subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-entering', 'data-growing'] });
    const g = () => window.__lyflow.stores.graph.getState();
    const a = g().addNode('gen.synthetic', { x: 40, y: 40 });
    const b = g().addNode('filter.passthrough', { x: 320, y: 40 });
    // 用 setTimeout 不用 rAF：浏览器窗口被挡住时页面是 hidden，rAF 根本不来，会一直等下去
    await new Promise((r) => setTimeout(r, 40));
    const opacity = Number(getComputedStyle(document.querySelector('[data-testid="node-' + a + '"]')).opacity);
    g().connect({ node: a, port: 'cloud' }, { node: b, port: 'cloud' });
    await new Promise((r) => setTimeout(r, 500));
    obs.disconnect();
    const root = document.querySelector('.lyflow');
    return { ...hits, opacity, motion: root.getAttribute('data-motion'), off: root.classList.contains('lyflow-motion-off') };
  `);

  await newDoc(cdp);
  await cdp.waitFor(
    `!document.querySelector('[data-entering], [data-growing], .react-flow__node')`,
    { what: '上一轮的节点与动效标记清空' },
  );
  await toggle();
  const off = await probe();
  report.ok(
    '开关关掉：编辑器根上是 lyflow-motion-off',
    off.motion === 'off' && off.off,
    JSON.stringify(off),
  );
  report.eq(
    '关动效时新节点 40 ms 后就是不透明的，没有进场标记、新连线没有生长标记',
    { opacity: off.opacity, entering: off.entering, growing: off.growing },
    { opacity: 1, entering: 0, growing: 0 },
  );

  await newDoc(cdp);
  await cdp.waitFor(
    `!document.querySelector('[data-entering], [data-growing], .react-flow__node')`,
    { what: '上一轮的节点与动效标记清空' },
  );
  await toggle();
  const on = await probe();
  report.ok(
    '开关打开：动效恢复，新节点又播进场、新连线又会长',
    on.motion === 'on' && !on.off && on.entering > 0 && on.growing > 0,
    JSON.stringify(on),
  );
}

/** 单节点运行经 HTTP：桩服务器按 cacheKey 记账实现最小语义 ——
 *  上游没跑过回 upstream_not_ready，跑过就照常跑、run_started 带上 isolate。 */
async function suiteNodeRunOverHttp(cdp, report) {
  report.section('HttpTransport：只运行此节点 —— 上游没跑过回 upstream_not_ready，跑过之后照常跑');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      {
        key: 'gen',
        op: 'gen.synthetic',
        params: { pointCount: 6000, seed: (Date.now() % 9973) + 3 },
      },
      { key: 'pass', op: 'filter.passthrough' },
      { key: 'tail', op: 'util.reroute' },
    ],
    [
      { from: ['gen', 'cloud'], to: ['pass', 'cloud'] },
      { from: ['pass', 'cloud'], to: ['tail', 'in'] },
    ],
  );

  const early = await runAndWait(cdp, () =>
    cdp.eval(`await window.__lyflow.run({ isolate: [${lit(ids.pass)}] }); return true;`),
  );
  const toast = await cdp.eval(
    `return document.querySelector('[data-testid="toast"]')?.textContent ?? null;`,
  );
  report.ok(
    '上游没跑过：运行 error，toast 写明上游还没有可用结果',
    early.status === 'error' &&
      String(toast).includes('还没有可用结果') &&
      String(toast).includes(ids.gen),
    JSON.stringify({ status: early.status, toast }),
  );

  const full = await runAndWait(cdp, () => cdp.eval(`await window.__lyflow.run(); return true;`));
  mustOk(full.status === 'ok', '全图运行 ok', full.status);
  const only = await runAndWait(cdp, () =>
    cdp.eval(`await window.__lyflow.run({ isolate: [${lit(ids.pass)}] }); return true;`),
  );
  const isolate = await cdp.eval(`return window.__lyflow.stores.execution.getState().isolate;`);
  report.eq(
    '上游跑过之后：单节点运行 ok、执行 store 记下了 isolate、pass 重新 done',
    { status: only.status, isolate, pass: only.nodes[ids.pass]?.state },
    { status: 'ok', isolate: [ids.pass], pass: 'done' },
  );

  // R7：计划外的下游 tail 不执行，但挂进了这次运行 —— 按新 runId 取得到输出信息，编辑器里仍是 done
  const tail = await cdp.eval(`
    const { runId } = window.__lyflow.stores.execution.getState();
    return (await window.__lyflow.transport.getOutputInfo(runId, ${lit(ids.tail)})).map((o) => o.port);
  `);
  report.ok(
    '下游 tail 仍是 done、按新 runId 取得到 tail 的输出信息',
    only.nodes[ids.tail]?.state === 'done' && tail.includes('out'),
    JSON.stringify({ tail: only.nodes[ids.tail], outputs: tail }),
  );

  // 按钮单击 = 智能运行 targets=[id]，Shift = 再加 force。桩里也照样挂结果
  const smart = await runAndWait(cdp, () =>
    cdp.eval(
      `await window.__lyflow.run({ targets: [${lit(ids.pass)}], force: [${lit(ids.pass)}] }); return true;`,
    ),
  );
  const smartTail = await cdp.eval(`
    const { runId } = window.__lyflow.stores.execution.getState();
    return (await window.__lyflow.transport.getOutputInfo(runId, ${lit(ids.tail)})).map((o) => o.port);
  `);
  report.ok(
    '智能运行 + force：运行 ok，之后下游 tail 仍是 done、按新 runId 取得到',
    smart.status === 'ok' && smart.nodes[ids.tail]?.state === 'done' && smartTail.includes('out'),
    JSON.stringify({ status: smart.status, tail: smart.nodes[ids.tail], smartTail }),
  );
}

/** 图像端点（docs/http-transport.md「图像」）：桩用 `lyflow dump … .lyim` 取整张图再按行切，只给 level 0。
 *  图像来自 core 的测试算子 test.make_image（桩服务器带 LYFLOW_TEST_OPS=1 起，CLI 继承）。 */
async function suiteImageOverHttp(cdp, report) {
  report.section('HttpTransport：图像按行切片取回，要的级别桩照实回 0，像素与合成公式一致');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [{ key: 'img', op: 'test.make_image', params: { width: 40, height: 30, channels: 3 } }],
    [],
  );
  const run = await runAndWait(cdp, () => cdp.eval(`await window.__lyflow.run(); return true;`));
  mustOk(run.status === 'ok', '合成图像这张图跑通了', run.status);
  const got = await cdp.eval(`
    const { runId } = window.__lyflow.stores.execution.getState();
    const buf = await window.__lyflow.transport.getOutputImage(runId, ${lit(ids.img)}, 'image', 2, 5, 3);
    const h = new DataView(buf);
    const u = (i) => h.getUint32(i * 4, true);
    const px = new Uint8Array(buf, 48);
    return { magic: u(0), w: u(1), h: u(2), c: u(3), depth: u(4), level: u(5), row: u(8), rows: u(9),
             rowBytes: u(10), first: [px[0], px[1], px[2]], x2: px[2 * 3] };
  `);
  // 第 5 行第 0、2 个像素：(x·3 + y·5 + c·60) mod 256
  report.eq('帧头与像素', got, {
    magic: 0x4d49594c,
    w: 40,
    h: 30,
    c: 3,
    depth: 1,
    level: 0,
    row: 5,
    rows: 3,
    rowBytes: 120,
    first: [25, 85, 145],
    x2: 31,
  });
}

/** 图参数的取值经 HTTP 信封的 params 走到桩服务器、再变成 CLI 的 --param：
 *  运行、校验、取点云三处用的是同一组值。 */
async function suiteGraphParamsOverHttp(cdp, report) {
  report.section('HttpTransport：图参数取值经信封 params → CLI --param');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      {
        key: 'gen',
        op: 'gen.synthetic',
        params: { pointCount: 7000, seed: (Date.now() % 9973) + 11 },
      },
      { key: 'pass', op: 'filter.passthrough' },
    ],
    [{ from: ['gen', 'cloud'], to: ['pass', 'cloud'] }],
  );
  const name = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().promoteToGraphParam(${lit(ids.gen)}, 'pointCount');`,
  );
  mustOk(name === 'pointCount', '纳入配方：gen.pointCount 成为图参数', name);

  const base = await runAndWait(cdp, () => cdp.eval(`await window.__lyflow.run(); return true;`));
  report.eq('按 default 运行：gen 7000 点', base.nodes[ids.gen]?.elementCount, 7000);
  const given = await runAndWait(cdp, () =>
    cdp.eval(`await window.__lyflow.run({ params: { pointCount: 4321 } }); return true;`),
  );
  report.eq('run 带 params：桩转成 --param，gen 4321 点', given.nodes[ids.gen]?.elementCount, 4321);
  const cloud = await selectAndReadViewer(cdp, ids.gen);
  report.eq('取点云时重跑 CLI 也带着这组值', cloud.count, 4321);

  const diags = await cdp.eval(`
    const b = window.__lyflow;
    const g = b.stores.graph.getState();
    return await b.transport.validateGraph(g.doc, null, { pointCount: 0 });
  `);
  report.ok(
    'validate 带 params：越过图参数的硬限位报 bad_param（paramPath 是名字）',
    Array.isArray(diags) &&
      diags.some((d) => d.code === 'bad_param' && d.paramPath === 'pointCount'),
    JSON.stringify(diags),
  );
}

/** 配方文件的五个端点与路径约束，再走一遍界面上的 Ctrl+S：配方经 HTTP 写进工作区。 */
async function suiteRecipesOverHttp(cdp, report, ws) {
  report.section(
    'HttpTransport：配方文件 —— 列、写、读、改名、删只在工作区里；Ctrl+S 经 HTTP 落盘',
  );

  const api = await cdp.eval(`
    const t = window.__lyflow.transport;
    const d = 'rc/车门.recipes';
    const names = async () => (await t.listRecipeDir(d)).files.map((f) => f.name);
    const out = {};
    out.empty = await t.listRecipeDir(d);
    await t.writeRecipeFile(d + '/A.lyflow-recipe.json', '{"schemaVersion":1,"name":"A"}');
    out.written = await names();
    out.read = await t.readRecipeFile(d + '/A.lyflow-recipe.json');
    await t.renameRecipeFile(d + '/A.lyflow-recipe.json', d + '/B.lyflow-recipe.json');
    out.renamed = await names();
    await t.deleteRecipeFile(d + '/B.lyflow-recipe.json');
    out.deleted = await names();
    const refused = async (fn) => { try { await fn(); return 'no-error'; } catch (e) { return 'refused'; } };
    out.guards = {
      outside: await refused(() => t.readRecipeFile('../外面.lyflow-recipe.json')),
      absolute: await refused(() => t.writeRecipeFile('C:/Windows/Temp/x.lyflow-recipe.json', '{}')),
      notRecipe: await refused(() => t.writeRecipeFile(d + '/evil.json', '{}')),
      indexOutsideDir: await refused(() => t.writeRecipeFile('rc/index.json', '{}')),
      notJson: await refused(() => t.writeRecipeFile(d + '/x.lyflow-recipe.json', 'nope')),
      listNotRecipeDir: await refused(() => t.listRecipeDir('rc')),
      deleteOutsideDir: await refused(() => t.deleteRecipeFile('rc/x.lyflow-recipe.json')),
    };
    return out;
  `);
  report.eq('目录还不存在：exists=false、空列表', api.empty, { exists: false, files: [] });
  report.eq(
    '写、列、读、改名、删',
    [api.written, JSON.parse(api.read).name, api.renamed, api.deleted],
    [['A.lyflow-recipe.json'], 'A', ['B.lyflow-recipe.json'], []],
  );
  report.eq(
    '工作区外、不是配方文件、目录外的 index.json、坏 JSON、不是配方目录：一律拒绝',
    api.guards,
    {
      outside: 'refused',
      absolute: 'refused',
      notRecipe: 'refused',
      indexOutsideDir: 'refused',
      notJson: 'refused',
      listNotRecipeDir: 'refused',
      deleteOutsideDir: 'refused',
    },
  );
  report.ok(
    '被拒的路径没在工作区外留下文件',
    !fs.existsSync(path.join(ws, '..', '外面.lyflow-recipe.json')),
  );

  // 界面：有路径的图 → 新建配方、写值 → Ctrl+S → 工作区里出现配方文件与 index.json
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [{ key: 'gen', op: 'gen.synthetic', params: { pointCount: 5000 } }],
    [],
  );
  const rel = 'rc/车门.lyflow.json';
  await cdp.eval(`
    const b = window.__lyflow;
    const g = () => b.stores.graph.getState();
    g().promoteToGraphParam(${lit(ids.gen)}, 'pointCount');
    await b.transport.saveGraph(${lit(rel)}, g().doc);
    g().markSaved(${lit(rel)});
    if (!g().createRecipe('车型A·左前门')) throw new Error(g().lastRejection ?? '建配方失败');
    g().setRecipeValue('车型A·左前门', 'pointCount', 8000);
    return true;
  `);
  await cdp.eval(
    `if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true;`,
  );
  await pressCtrl(cdp, 'S');
  await cdp.waitFor(
    `window.__lyflow.stores.recipe.getState().set === window.__lyflow.stores.recipe.getState().saved`,
    {
      what: 'Ctrl+S 把配方存完',
      timeoutMs: 20_000,
    },
  );
  const dir = path.join(ws, 'rc', '车门.recipes');
  const file = path.join(dir, '车型A·左前门.lyflow-recipe.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  report.eq(
    'Ctrl+S：配方文件经 HTTP 写进工作区（只存与基础不同的值），index.json 也写了',
    { values: saved?.values ?? null, index: fs.existsSync(path.join(dir, 'index.json')) },
    { values: { pointCount: 8000 }, index: true },
  );
  // 重开：配方目录经 HTTP 读回
  await cdp.eval(`
    const b = window.__lyflow;
    b.stores.graph.getState().newDoc();
    const loaded = await b.transport.loadGraph(${lit(rel)});
    b.stores.graph.getState().loadDoc(loaded.doc, ${lit(rel)});
    return true;
  `);
  await cdp.waitFor(`window.__lyflow.stores.recipe.getState().status === 'ready'`, {
    what: '配方目录读完',
  });
  const back = await cdp.eval(
    `return window.__lyflow.stores.recipe.getState().set.recipes.map((r) => [r.name, r.values]);`,
  );
  report.eq('重开：配方经 HTTP 读回', back, [['车型A·左前门', { pointCount: 8000 }]]);
}

// ------------------------------------------------------------------- main

async function openInstalledExample(cdp, report, ws) {
  const file = 'p2-expression.lyflow.json';
  fs.copyFileSync(path.resolve(path.dirname(CLI), '../examples', file), path.join(ws, file));
  const name = await cdp.eval(`
    const { transport, stores } = window.__lyflow;
    const { doc } = await transport.loadGraph(${lit(file)});
    stores.graph.getState().loadDoc(doc, ${lit(file)});
    return doc.name;
  `);
  await cdp.waitFor(`document.querySelector('[data-testid="host-doc"]')?.textContent.includes(${lit(name)})
    && document.querySelector('.react-flow__node') !== null`);
  const run = await runAndWait(cdp, () => cdp.eval('await window.__lyflow.run(); return true;'));
  report.ok(
    '外部宿主打开随包图并运行',
    run.status === 'ok' && run.outputs?.some((o) => o.name === 'mean'),
    JSON.stringify(run),
  );
}

async function main() {
  const report = new Report();

  if (!fs.existsSync(CLI)) {
    console.error(
      `找不到 ${CLI}\n先跑：cargo build -p lyflow-app --bin lyflow --no-default-features`,
    );
    process.exit(1);
  }

  // 桩服务器、宿主 dev server 与浏览器的端口被占用时，在起任何进程之前报出来（浏览器会连到占着 CDP 端口的那一个实例）
  await assertPortsFree([
    { port: API_PORT, what: '桩服务器（LYFLOW_HTTP_PORT）' },
    { port: HOST_PORT, what: '宿主 dev server（LYFLOW_HOST_PORT）' },
    { port: CDP_PORT, what: '浏览器 CDP（LYFLOW_HTTP_CDP_PORT）' },
  ]);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-http-e2e-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-http-chrome-'));
  // 桩起的 CLI 读库目录、Python 设置都在 app data 里：每次运行用自己的临时目录，不读开发者自己的那份
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-http-appdata-'));
  console.log(`工作区 ${ws}`);
  seedWorkspaceFiles(ws);

  const server = spawn(
    process.execPath,
    [
      path.join(ROOT, 'packages', 'editor', 'test-server', 'server.mjs'),
      '--port',
      String(API_PORT),
      '--root',
      ws,
      '--cli',
      CLI,
      '--token',
      TOKEN,
    ],
    // LYFLOW_TEST_OPS：桩起的 CLI 继承它，test.make_image 才注册得上（suiteImageOverHttp）
    {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LYFLOW_TEST_OPS: '1', LYFLOW_APP_DATA_DIR: appData },
    },
  );
  const serverLog = tail(server);

  const viteArgs = ['--port', String(HOST_PORT), '--strictPort', '--host', '127.0.0.1'];
  const host = spawn(
    installedHost ? process.execPath : 'pnpm',
    installedHost
      ? [path.join(installedHost, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', ...viteArgs]
      : ['--filter', 'lyflow-host-react', 'dev', ...viteArgs],
    {
      cwd: installedHost ?? ROOT,
      shell: !installedHost,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        VITE_LYFLOW_API: 'http://127.0.0.1:' + API_PORT,
        VITE_LYFLOW_TOKEN: TOKEN,
      },
    },
  );
  const hostLog = tail(host);

  let browser = null;
  let cdp = null;
  const consoleErrors = [];

  try {
    await waitForHttp(`http://127.0.0.1:${API_PORT}/lyflow/core-info`, 60_000, '桩服务器');
    await waitForHttp(`http://127.0.0.1:${HOST_PORT}/`, 120_000, '宿主 dev server');

    const exe = findBrowser();
    console.log(`浏览器 ${exe}（CDP 端口 ${CDP_PORT}）`);
    browser = spawn(
      exe,
      [
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--window-size=1600,1100',
        '--no-default-browser-check',
        '--disable-extensions',
        '--remote-allow-origins=*',
        // 有头跑时窗口被挡住或没拿到前台，Chrome 会把页面当成 hidden：CDP 的键鼠事件送不进去、
        // rAF 也不来，F5 触发不了运行。这三项关掉后台降级
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        ...(process.env.LYFLOW_E2E_HEADLESS === '1' ? ['--headless=new'] : []),
        `http://127.0.0.1:${HOST_PORT}/`,
      ],
      { stdio: 'ignore' },
    );

    const target = await waitForTarget(CDP_PORT, {
      timeoutMs: 60_000,
      match: (t) => (t.url ?? '').includes(`127.0.0.1:${HOST_PORT}`),
    });
    cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    // 页面始终以为自己有焦点：键盘事件不依赖这个窗口此刻是不是前台
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await cdp.send('Console.enable').catch(() => {});
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      consoleErrors.push(
        p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? '',
      );
    });

    await cdp.waitFor('window.__lyflow !== undefined', {
      timeoutMs: 60_000,
      what: 'window.__lyflow（宿主桥没装上？）',
    });
    await cdp.waitFor("window.__lyflow.stores.manifest.getState().status === 'ready'", {
      timeoutMs: 60_000,
      what: 'manifest 加载完成',
    });

    await suiteHost(cdp, report);
    if (installedHost) {
      await openInstalledExample(cdp, report, ws);
    } else {
      await suiteEditAndRun(cdp, report, ws);
      await suiteBuildAndShortcut(cdp, report);
      await suiteAnimationsProp(cdp, report);
      await suiteNodeRunOverHttp(cdp, report);
      await suiteImageOverHttp(cdp, report);
      await suiteGraphParamsOverHttp(cdp, report);
      await suiteRecipesOverHttp(cdp, report, ws);
      // 合成夹具会替换页面上的传输方法，排在要用真实后端的分组之后
      for (const suite of resultViewerSuites) await suite(cdp, report, ws);
    }

    report.section('控制台');
    report.ok(
      '跑完全程没有控制台报错',
      consoleErrors.length === 0,
      consoleErrors.slice(0, 5).join('\n      '),
    );
  } catch (e) {
    report.section('脚本本身');
    report.fail('验收脚本中断', e.stack ?? String(e));
    if (serverLog.length) console.log(`\n桩服务器最后的输出：\n${serverLog.join('')}`);
    if (hostLog.length) console.log(`\n宿主 dev server 最后的输出：\n${hostLog.join('')}`);
  } finally {
    report.summary();
    cdp?.close();
    await Promise.all([browser, host, server].filter(Boolean).map(killTree));
    for (const dir of [ws, profile, appData]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        console.log(`（没能删掉 ${dir}，手动清理即可）`);
      }
    }
  }

  process.exit(report.failures.length === 0 ? 0 : 1);
}

await main();
