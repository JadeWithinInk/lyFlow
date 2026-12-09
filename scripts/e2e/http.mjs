// HttpTransport 的验收：Node 桩服务器 + 系统 Chrome/Edge（CDP）驱动
// examples/host-react。跑法与前置条件见 ./README.md 的「e2e:http」。

import { spawn } from 'node:child_process';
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

/** 宿主与包共用同一个 React：宿主组件里调包内 store 的 hook 不炸，编辑器经 HTTP 读到算子表。 */
async function suiteHost(cdp, report) {
  report.section('宿主集成：@lyflow/editor + HttpTransport');

  const probe = await cdp.eval(`
    const el = document.querySelector('[data-testid="host-probe"]');
    const snap = window.__lyflow.snapshot();
    return {
      host: window.__lyflowHost ?? null,
      hookOk: el ? el.getAttribute('data-hook-ok') : null,
      editors: document.querySelectorAll('.lyflow').length,
      transport: snap.transport,
      operatorCount: snap.operatorCount,
    };
  `);
  report.ok(
    '宿主里只有一个编辑器、包内 hook 没炸（同一个 React 实例），算子表经 HTTP 读到',
    probe.host?.hookOk === true &&
      probe.hookOk === '1' &&
      probe.editors === 1 &&
      probe.transport === 'http' &&
      probe.operatorCount >= 16,
    JSON.stringify(probe),
  );

  // 样式隔离：宿主元素用编辑器旧的通用类名（app、toolbar、tag…）也不吃编辑器的规则，宿主的同名类规则进不了编辑器；
  // qing-steel 由宿主引入一次，编辑器不再加载第二份，宿主紧跟其后改的 token 在编辑器里生效
  const editorSource = installedHost
    ? path.join(installedHost, 'node_modules/@lyflow/editor/src')
    : path.join(ROOT, 'packages/editor/src');
  const editorStyles = fs
    .globSync('**/*.css', { cwd: editorSource })
    .map((file) => fs.readFileSync(path.join(editorSource, file), 'utf8'));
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
    let flowLayerRules = 0;
    const tokenSheets = [];
    const strip = (s) => s.replace(/::?(before|after|placeholder|selection|backdrop|marker|-webkit-[\\w-]+)/g, '')
      .replace(/:(hover|active|focus-visible|focus-within|focus)/g, '');
    const walk = (sheet, rules, editor, flowLayer = false) => {
      for (const r of rules) {
        if (r instanceof CSSImportRule) walk(sheet, r.styleSheet?.cssRules ?? [], editor, flowLayer);
        else if (r instanceof CSSMediaRule) { if (matchMedia(r.media.mediaText).matches) walk(sheet, r.cssRules, editor, flowLayer); }
        else if (r instanceof CSSLayerBlockRule) walk(sheet, r.cssRules, editor, flowLayer || r.name === 'xyflow');
        else if (r instanceof CSSStyleRule) {
          if (flowLayer && !editor) flowLayerRules += 1;
          if (!editor && r.style.getPropertyValue('--font-sans')) tokenSheets.push(sheet.ownerNode);
          if (!editor) continue;
          checked += 1;
          let hits = [];
          try { hits = [...document.querySelectorAll(strip(r.selectorText))]; } catch { continue; }
          if (hits.some((el) => !el.closest('.lyflow'))) leaks.push(r.selectorText);
        }
      }
    };
    for (const s of document.styleSheets) walk(s, s.cssRules, false);
    for (const css of ${JSON.stringify(editorStyles)}) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      walk(sheet, sheet.cssRules, true);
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
    const host = document.querySelector('.host');
    const originalTheme = host.getAttribute('data-theme');
    host.setAttribute('data-theme', 'light');
    const flow = document.querySelector('.lyflow .react-flow');
    const pane = flow?.querySelector('.react-flow__pane');
    const controls = flow?.querySelector('.react-flow__controls');
    const canvas = {
      flowLayerRules,
      colorScheme: flow ? getComputedStyle(flow).colorScheme : null,
      paneCursor: pane ? getComputedStyle(pane, '::before').cursor : null,
      controlsDirection: controls ? getComputedStyle(controls).flexDirection : null,
    };
    if (originalTheme === null) host.removeAttribute('data-theme');
    else host.setAttribute('data-theme', originalTheme);
    return { named, plain, leaks, checked, hostIntoEditor, hostOwn, tokenCopies: tokenSheets.length, token, canvas };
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
  report.ok(
    'React Flow 的分层样式生效，浅色宿主中的编辑器保持暗色、抓手和横排控件',
    iso.canvas.flowLayerRules > 0 &&
      iso.canvas.colorScheme === 'dark' &&
      iso.canvas.paneCursor === 'grab' &&
      iso.canvas.controlsDirection === 'row',
    JSON.stringify(iso.canvas),
  );
}

/** 经 HTTP 打开图 → 运行 → 取图级输出 → 看 3D。 */
async function suiteEditAndRun(cdp, report, ws) {
  report.section('HttpTransport：打开图、运行、图级输出、3D');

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
    return b.stores.graph.getState().doc.nodes.length;
  `);
  mustOk(opened === 2, '经 HTTP 打开图', opened);

  const run = await runAndWait(cdp, () => cdp.eval(`await window.__lyflow.run(); return true;`));
  const outputs = await cdp.eval(`
    const runId = window.__lyflow.stores.execution.getState().runId;
    return await window.__lyflow.runOutputs(runId);
  `);
  report.ok(
    '运行 ok、gen 与 voxel 都 done，图级输出 thinned 按名字取到 voxel.cloud 的点云',
    run.status === 'ok' &&
      run.nodes.gen?.state === 'done' &&
      run.nodes.voxel?.state === 'done' &&
      outputs?.thinned?.node === 'voxel' &&
      outputs.thinned.port === 'cloud' &&
      outputs.thinned.type === 'PointCloud' &&
      outputs.thinned.elementCount === run.nodes.voxel.elementCount,
    JSON.stringify({ status: run.status, voxel: run.nodes.voxel, outputs }),
  );

  const view = await selectAndReadViewer(cdp, 'voxel');
  report.ok(
    '选中 voxel → 3D 视图画出了点',
    view.count > 0 && view.hasCanvas,
    `count=${view.count} canvas=${view.hasCanvas} status=${view.status}`,
  );
}

/** 从零搭一张图、走键盘 F5：编辑动作与快捷键在浏览器宿主里也能用。 */
async function suiteBuildAndShortcut(cdp, report) {
  report.section('HttpTransport：搭图 + 快捷键运行');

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
}

/** 单节点运行经 HTTP：上游跑过之后只运行 pass，计划外的下游 tail 仍挂在这次运行里。 */
async function suiteNodeRunOverHttp(cdp, report) {
  report.section('HttpTransport：只运行此节点');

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

  const full = await runAndWait(cdp, () => cdp.eval(`await window.__lyflow.run(); return true;`));
  mustOk(full.status === 'ok', '全图运行 ok', full.status);
  const only = await runAndWait(cdp, () =>
    cdp.eval(`await window.__lyflow.run({ isolate: [${lit(ids.pass)}] }); return true;`),
  );
  const tail = await cdp.eval(`
    const { runId } = window.__lyflow.stores.execution.getState();
    return (await window.__lyflow.transport.getOutputInfo(runId, ${lit(ids.tail)})).map((o) => o.port);
  `);
  report.ok(
    '单节点运行 ok、pass 重新 done，下游 tail 仍是 done 且按新 runId 取得到输出信息',
    only.status === 'ok' &&
      only.nodes[ids.pass]?.state === 'done' &&
      only.nodes[ids.tail]?.state === 'done' &&
      tail.includes('out'),
    JSON.stringify({
      status: only.status,
      pass: only.nodes[ids.pass],
      tail: only.nodes[ids.tail],
      outputs: tail,
    }),
  );
}

/** 图像端点（docs/http-transport.md「图像」）：桩用 `lyflow dump … .lyim` 取整张图再按行切。
 *  图像来自 core 的测试算子 test.make_image（桩服务器带 LYFLOW_TEST_OPS=1 起，CLI 继承）。 */
async function suiteImageOverHttp(cdp, report) {
  report.section('HttpTransport：图像按行切片取回');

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
    return { magic: u(0), w: u(1), h: u(2), row: u(8), rows: u(9) };
  `);
  report.eq('帧头：整图尺寸与所取的行段', got, {
    magic: 0x4d49594c,
    w: 40,
    h: 30,
    row: 5,
    rows: 3,
  });
}

/** 界面上的 Ctrl+S：配方经 HTTP 写进工作区，重开图时经 HTTP 读回。 */
async function suiteRecipesOverHttp(cdp, report, ws) {
  report.section('HttpTransport：配方 Ctrl+S 经 HTTP 落盘、重开读回');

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
      await suiteNodeRunOverHttp(cdp, report);
      await suiteImageOverHttp(cdp, report);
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
