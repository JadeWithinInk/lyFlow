// 验收脚本 —— 用 CDP 驱动真实运行的 Tauri app。基础分组（中文路径、演示 pipeline、坏参数、取消、安装包）在本文件，
// 其余分组在同目录的各文件里，由下面的 SUITES 汇总。
// 跑法与「为什么是 CDP」见 ./README.md。

import fs from 'node:fs';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import { launchApp, makeChineseWorkspace, Report, stagePackagedApp } from './harness.mjs';
import {
  buildGraph,
  centerOf,
  clickAt,
  lit,
  newDoc,
  nextFrames,
  pressEscape,
  pressF5,
  pressKey,
  runAndWait,
  saveGraphTo,
  select,
  selectAndReadViewer,
} from './page.mjs';
import { compareSuites } from './compare.mjs';
import { editorCoreSuites } from './editor-core.mjs';
import { gapSuites } from './gap.mjs';
import { lazyOutputsSuites } from './lazy-outputs.mjs';
import { measureBuildSuites } from './measure-build.mjs';
import { motionSuites } from './motion.mjs';
import { multiTemplateSuites } from './multi-template.mjs';
import { nodeRunSuites } from './noderun.mjs';
import { paramsCliSuites } from './params-cli.mjs';
import { paramsGraphSuites } from './params-graph.mjs';
import { paramsPanelSuites } from './params-panel.mjs';
import { paramsRecipesSuites } from './params-recipes.mjs';
import { peekSuites } from './peek.mjs';
import { subgraphSuites } from './subgraph.mjs';

/** 各模块的分组，按跑的顺序。键是文件名，`--only` 按它点名。 */
const MODULES = {
  'editor-core': editorCoreSuites,
  subgraph: subgraphSuites,
  'lazy-outputs': lazyOutputsSuites,
  gap: gapSuites,
  peek: peekSuites,
  compare: compareSuites,
  'measure-build': measureBuildSuites,
  'multi-template': multiTemplateSuites,
  motion: motionSuites,
  noderun: nodeRunSuites,
  'params-graph': paramsGraphSuites,
  'params-panel': paramsPanelSuites,
  'params-recipes': paramsRecipesSuites,
  'params-cli': paramsCliSuites,
};

/** `--only a,b:c`：只跑点名的。一项可以是模块（`measure-build`）、分组函数名（`suiteImagePreviewScale`，
 *  在哪个模块都算）或「模块:分组」。`run` 是本文件开头那五组 —— 它们彼此依赖（validate 要用演示
 *  pipeline 的结果），只能整块点。没有 `--only` 时返回 null（全跑）；点了不存在的直接报错并列出可选的。 */
function parseOnly(argv) {
  const at = argv.findIndex((a) => a === '--only' || a.startsWith('--only='));
  if (at < 0) return null;
  const raw = argv[at].startsWith('--only=')
    ? argv[at].slice('--only='.length)
    : (argv[at + 1] ?? '');
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0)
    throw new Error(
      '--only 后面要跟要跑的模块或分组，例如 --only measure-build:suiteImagePreviewScale',
    );
  const known = Object.entries(MODULES).flatMap(([mod, suites]) =>
    suites.map((s) => `${mod}:${s.name}`),
  );
  const hit = (item, mod, name) => item === mod || item === name || item === `${mod}:${name}`;
  const unknown = items.filter(
    (item) => item !== 'run' && !known.some((k) => hit(item, ...k.split(':'))),
  );
  if (unknown.length > 0) {
    throw new Error(
      `--only 里有找不到的：${unknown.join(', ')}。可选：run（开头五组）、${Object.keys(MODULES).join('、')}，或\n  ${known.join('\n  ')}`,
    );
  }
  return {
    preamble: items.includes('run'),
    matches: (mod, name) => items.some((item) => hit(item, mod, name)),
  };
}

// ------------------------------------------------------------------- 各分组

/** 中文目录下保存图 + 存 PCD。顺带生成后面演示 pipeline 要读的那个文件。 */
async function suiteChinesePath(cdp, report, ws) {
  report.section('中文路径：保存图 + 写 PCD');

  const graphPath = path.join(ws.dir, '演示 流程.lyflow.json');
  const pcdName = '合成 点云.pcd';

  await newDoc(cdp);
  await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 60000, seed: 7 } },
      { key: 'save', op: 'io.save_pcd', params: { path: pcdName, format: 'binary' } },
    ],
    [{ from: ['gen', 'cloud'], to: ['save', 'cloud'] }],
  );

  const saved = await saveGraphTo(cdp, graphPath);
  report.ok('图存进中文目录', fs.existsSync(graphPath), `filePath=${saved}`);

  const run = await runAndWait(cdp, () => pressF5(cdp));

  // 运行状态与文件大小并进这一条：写出来且非空（> 1000 字节）才算数
  const pcdPath = path.join(ws.dir, pcdName);
  const size = fs.existsSync(pcdPath) ? fs.statSync(pcdPath).size : -1;
  report.ok(
    '中文文件名的 PCD 写出来了（非空）',
    size > 1000,
    `${pcdPath} size=${size} run.status=${run.status}`,
  );

  return { graphPath, pcdName };
}

/** 演示 pipeline → F5 → 依次变色 → ok → 每个节点 3D 点数 > 0。 */
async function suiteDemoPipeline(cdp, report, ws, pcdName) {
  report.section('演示 pipeline：读 PCD → 裁剪 → 降采样 → 去噪 → 平面 → 分离 → 存盘');

  const graphPath = path.join(ws.dir, '演示 完整流程.lyflow.json');
  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'load', op: 'io.load_pcd', params: { path: pcdName } },
      { key: 'crop', op: 'filter.crop_box' },
      { key: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.006, 0.006, 0.006] } },
      { key: 'sor', op: 'filter.statistical_outlier', params: { meanK: 20 } },
      { key: 'plane', op: 'fit.plane_3d', params: { distanceThreshold: 0.02 } },
      { key: 'split', op: 'segment.extract_indices' },
      { key: 'out', op: 'io.save_pcd', params: { path: '去平面 结果.pcd' } },
    ],
    [
      { from: ['load', 'cloud'], to: ['crop', 'cloud'] },
      { from: ['crop', 'cloud'], to: ['voxel', 'cloud'] },
      { from: ['voxel', 'cloud'], to: ['sor', 'cloud'] },
      { from: ['sor', 'cloud'], to: ['plane', 'cloud'] },
      { from: ['sor', 'cloud'], to: ['split', 'cloud'] },
      { from: ['plane', 'inliers'], to: ['split', 'indices'] },
      { from: ['split', 'rest'], to: ['out', 'cloud'] },
    ],
  );
  await saveGraphTo(cdp, graphPath);

  const run = await runAndWait(cdp, () => pressF5(cdp));
  const notDone = Object.keys(ids).filter((key) => run.nodes[ids[key]]?.state !== 'done');
  const outPcd = path.join(ws.dir, '去平面 结果.pcd');
  report.ok(
    `${Object.keys(ids).length} 个节点全部 done，下游 PCD 写到中文目录`,
    run.status === 'ok' && notDone.length === 0 && fs.existsSync(outPcd),
    `run.status=${run.status} 没 done 的：${notDone.map((k) => `${k}=${run.nodes[ids[k]]?.state}`).join(' ')} ${outPcd}`,
  );

  // 「节点依次变色」：上游的 done 一定排在下游的 running 之前。
  const transitions = await cdp.eval(`return window.__lyflow.transitions;`);
  const indexOf = (id, state) => transitions.findIndex((t) => t.nodeId === id && t.state === state);
  report.ok(
    '上游 done 早于下游 running',
    indexOf(ids.load, 'done') < indexOf(ids.crop, 'running') &&
      indexOf(ids.voxel, 'done') < indexOf(ids.sor, 'running'),
    JSON.stringify(transitions.map((t) => `${t.nodeId}:${t.state}`)),
  );

  // 每个有点云输出的节点，3D 视图都要画出点来
  const viewFails = [];
  for (const key of ['load', 'crop', 'voxel', 'sor', 'split']) {
    const view = await selectAndReadViewer(cdp, ids[key]);
    if (!(view.count > 0 && view.hasCanvas)) {
      viewFails.push(`${key}: count=${view.count} canvas=${view.hasCanvas} status=${view.status}`);
    }
  }
  report.ok(
    '选中 load/crop/voxel/sor/split → 3D 视图点数都 > 0',
    viewFails.length === 0,
    viewFails.join('; '),
  );

  return { ids, graphPath };
}

/** 坏参数 → 红框 + 下游 cancelled + 旁支照常执行。 */
async function suiteBadParam(cdp, report, ids) {
  report.section('坏参数：leafSize = 0');

  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.voxel)}, 'leafSize', [0, 0.01, 0.01]);
    return true;
  `);
  const run = await runAndWait(cdp, () => pressF5(cdp));

  // 上游缓存复用后是 skipped 而不是 done（ADR-0007）
  const upstreamOk = (id) => ['done', 'skipped'].includes(run.nodes[id]?.state);
  const downstream = ['sor', 'plane', 'split', 'out'];
  const notCancelled = downstream.filter((key) => run.nodes[ids[key]]?.state !== 'cancelled');
  report.ok(
    '运行 error：voxel 定位到 leafSize，上游 load / crop 照常，下游全标 cancelled',
    run.status === 'error' &&
      run.nodes[ids.voxel]?.state === 'error' &&
      run.nodes[ids.voxel]?.errors?.[0]?.paramPath === 'leafSize' &&
      upstreamOk(ids.load) &&
      upstreamOk(ids.crop) &&
      notCancelled.length === 0,
    `run.status=${run.status} ` +
      ['voxel', 'load', 'crop', ...downstream]
        .map((k) => `${k}=${run.nodes[ids[k]]?.state}`)
        .join(' '),
  );

  // 红框：选中出错的节点，leafSize 那一行必须带错误标记
  await select(cdp, ids.voxel);
  const box = await cdp.eval(`
    const row = document.querySelector('[data-testid="param-leafSize"]');
    const other = document.querySelector('[data-testid="param-minPointsPerVoxel"]');
    return {
      hasError: !!row && row.getAttribute('data-param-error') === '1',
      message: row ? (row.querySelector('.lyflow-insp-param__error')?.textContent ?? '') : '',
      otherClean: !other || other.getAttribute('data-param-error') !== '1',
    };
  `);
  report.ok(
    'leafSize 输入框标红、错误消息贴在控件下方，其它参数没有被连坐',
    box.hasError && box.message.length > 0 && box.otherClean,
    JSON.stringify(box),
  );

  const domStates = await cdp.eval(`
    const out = {};
    for (const el of document.querySelectorAll('[data-node-state]')) {
      out[el.getAttribute('data-testid').replace('node-', '')] = el.getAttribute('data-node-state');
    }
    return out;
  `);
  report.ok(
    '画布上 voxel 是 error、sor 是 cancelled',
    domStates[ids.voxel] === 'error' && domStates[ids.sor] === 'cancelled',
    JSON.stringify(domStates),
  );

  // 预览区：出错的画它的输入（crop 的云）并给「定位到参数」；被连带没执行的给「定位到出错的节点」
  const readEmpty = async (nodeId) => {
    await select(cdp, nodeId);
    for (let i = 0; i < 80; i += 1) {
      const r = await cdp.eval(`
        const v = document.querySelector('.lyflow-viewer');
        if (!v || v.getAttribute('data-node') !== ${lit(nodeId)} || v.getAttribute('data-view') === 'loading') return null;
        const q = (id) => v.querySelector('[data-testid="' + id + '"]');
        if (!q('viewer3d-status')) return null;
        return {
          revealError: q('viewer-reveal-error')?.textContent ?? null,
          revealUpstream: !!q('viewer-reveal-upstream'),
          view: v.getAttribute('data-view'),
          base: v.getAttribute('data-base'),
        };
      `);
      if (r) return r;
      await sleep(100);
    }
    return null;
  };
  const onVoxel = await readEmpty(ids.voxel);
  const onSor = await readEmpty(ids.sor);
  report.ok(
    '预览区：voxel 画出 crop 的云并给「定位到参数 leafSize」，sor 给「定位到出错的节点」',
    onVoxel?.view === 'cloud' &&
      onVoxel.base === ids.crop &&
      onVoxel.revealError === '定位到参数 leafSize' &&
      onSor?.revealUpstream === true &&
      onSor.view === 'empty',
    JSON.stringify({ onVoxel, onSor }),
  );
  // 真鼠标点「定位到出错的节点」：选中跳到 voxel，检查器标出 leafSize
  await clickAt(cdp, await centerOf(cdp, '.lyflow-viewer [data-testid="viewer-reveal-upstream"]'));
  const located = await cdp.eval(`
    const s = window.__lyflow.stores.ui.getState();
    return { sel: [...s.selectedNodes], param: s.focusedDiagnostic?.paramPath ?? null };
  `);
  report.ok(
    '点它：选中跳到 voxel、标出 leafSize',
    located.sel.length === 1 && located.sel[0] === ids.voxel && located.param === 'leafSize',
    JSON.stringify(located),
  );

  // 复原，后面的分组还要用这张图
  await cdp.eval(`
    window.__lyflow.stores.graph.getState().setParam(${lit(ids.voxel)}, 'leafSize', [0.006, 0.006, 0.006]);
    return true;
  `);
}

/** 只校验（不执行）与取输出信息两条 command。UI 目前没有调用点（`validate_graph`
 * 留给边编辑边标红，`get_output_info` 留给日志抽屉），最容易悄悄坏掉。 */
async function suiteValidateAndInfo(cdp, report, ids) {
  report.section('validate_graph / get_output_info');

  const clean = await cdp.eval(`
    const b = window.__lyflow;
    const g = b.stores.graph.getState();
    return await b.transport.validateGraph(g.doc, g.filePath);
  `);

  const dirty = await cdp.eval(`
    const b = window.__lyflow;
    const g = b.stores.graph.getState();
    g.setParam(${lit(ids.voxel)}, 'leafSize', [0, 0.01, 0.01]);
    const out = await b.transport.validateGraph(
      window.__lyflow.stores.graph.getState().doc, g.filePath);
    window.__lyflow.stores.graph.getState()
      .setParam(${lit(ids.voxel)}, 'leafSize', [0.006, 0.006, 0.006]);
    return out;
  `);
  const hit = dirty.find((d) => d.nodeId === ids.voxel && d.paramPath === 'leafSize');
  report.ok(
    '干净的图没有诊断，坏参数被 validate_graph 逮到',
    clean.length === 0 && Boolean(hit),
    `clean=${JSON.stringify(clean)} dirty=${JSON.stringify(dirty)}`,
  );

  // get_output_info 用的是上一次运行留下的结果
  const info = await cdp.eval(`
    const b = window.__lyflow;
    const runId = b.stores.execution.getState().runId;
    return await b.transport.getOutputInfo(runId, ${lit(ids.split)});
  `);
  const ports = (info ?? []).map((o) => o.port).sort();
  report.ok(
    'get_output_info 报出 extract_indices 的两个点云输出',
    JSON.stringify(ports) === JSON.stringify(['rest', 'selected']) &&
      info.every((o) => o.type === 'PointCloud'),
    JSON.stringify(info),
  );
}

/** 运行中 Esc → cancelled，UI 无残留 running。 */
async function suiteCancel(cdp, report) {
  report.section('运行中按 Esc 取消');

  await newDoc(cdp);
  // 三百万点 × 一串体素栅格：不取消要跑好几秒，取消才有意义
  const nodes = [{ key: 'gen', op: 'gen.synthetic', params: { pointCount: 3000000 } }];
  const edges = [];
  for (let i = 0; i < 12; i++) {
    nodes.push({
      key: `v${i}`,
      op: 'filter.voxel_grid',
      params: { leafSize: [0.0008, 0.0008, 0.0008] },
      row: 0,
    });
    edges.push({ from: [i === 0 ? 'gen' : `v${i - 1}`, 'cloud'], to: [`v${i}`, 'cloud'] });
  }
  const ids = await buildGraph(cdp, nodes, edges);

  await pressF5(cdp);
  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runId !== ${lit('__none__')} && s.runStatus === 'running'; })()`,
    { timeoutMs: 15_000, what: '运行开始' },
  );
  // 等它真的跑起来再取消，否则测的是「还没开始就取消」
  await cdp.waitFor(
    `[...window.__lyflow.stores.execution.getState().nodes.values()].some((n) => n.state === 'running')`,
    { timeoutMs: 15_000, what: '有节点在 running' },
  );
  // 输入框里的 Esc 归那个框：运行中在参数框里打了字、按 Esc 撤回，运行照跑。以前运行跟着被取消了 ——
  // 快捷键的监听挂在编辑器根元素上，比框自己的 onKeyDown 先到
  await cdp.eval(
    `window.__lyflow.stores.ui.getState().setSelection([${lit(ids.gen)}], []); return true;`,
  );
  await nextFrames(cdp);
  // 取消是异步的（core 收尾之后才变 cancelled），看状态分不出来：数一数发出去的取消请求
  await cdp.eval(`
    const t = window.__lyflow.transport;
    window.__lyCancelCalls = 0;
    t.__lyOrigCancel ??= t.cancelRun;
    t.cancelRun = function (...args) { window.__lyCancelCalls += 1; return t.__lyOrigCancel.apply(this, args); };
    return true;
  `);
  await cdp.eval(
    `document.querySelector('[data-testid="param-drag-pointCount"]').focus(); return true;`,
  );
  await pressKey(cdp, 'a', 65, ['ctrl']);
  await cdp.send('Input.insertText', { text: '1234' });
  await pressEscape(cdp);
  // 反向断言：确认这一下 Esc 没有发出取消，留一拍让它有机会（错误地）发出
  await sleep(300);
  report.eq(
    '运行中在参数框里按 Esc：撤回打的字，没有发取消',
    await cdp.eval(`
    return { cancels: window.__lyCancelCalls, box: document.querySelector('[data-testid="param-drag-pointCount"]').value };
  `),
    { cancels: 0, box: '3000000' },
  );
  // 框撤回之后失焦了：再按一次 Esc 才是取消运行
  await pressEscape(cdp);

  await cdp.waitFor(
    `(() => { const s = window.__lyflow.stores.execution.getState();
              return s.runStatus !== 'idle' && s.runStatus !== 'running'; })()`,
    { timeoutMs: 30_000, what: '取消后运行结束' },
  );
  const run = await cdp.eval(`return window.__lyflow.snapshot().run;`);
  await cdp.eval(
    `const t = window.__lyflow.transport; t.cancelRun = t.__lyOrigCancel; return true;`,
  );
  const running = Object.entries(run.nodes).filter(([, n]) => n.state === 'running');
  report.ok(
    '运行状态 cancelled，状态里没有残留的 running',
    run.status === 'cancelled' && running.length === 0,
    `run.status=${run.status} ${JSON.stringify(running)}`,
  );

  const domRunning = await cdp.eval(`
    return {
      running: document.querySelectorAll('.lyflow-node--running').length,
      cancelled: document.querySelectorAll('.lyflow-node--cancelled').length,
      cancelBtnDisabled: document.querySelector('[data-testid="cancel-button"]')?.disabled ?? null,
      summary: document.querySelector('[data-testid="run-summary"]')?.getAttribute('data-run-status'),
    };
  `);
  report.ok(
    '画布上没有 running、有 cancelled 的节点，取消按钮变灰，工具栏摘要显示 cancelled',
    domRunning.running === 0 &&
      domRunning.cancelled > 0 &&
      domRunning.cancelBtnDisabled === true &&
      domRunning.summary === 'cancelled',
    JSON.stringify(domRunning),
  );

  return ids;
}

async function suitePackagedCore(cdp, report, staged) {
  report.section('安装包（干净目录）');
  const { kind, info, packs } = await cdp.eval(`
    const transport = window.__lyflow.transport;
    const [info, manifest] = await Promise.all([transport.getCoreInfo(), transport.getManifest()]);
    return {
      kind: transport.kind,
      info,
      packs: [...new Set(manifest.operators.map((op) => op.pack?.split('@')[0]).filter(Boolean))].sort(),
    };
  `);
  const sdkRuntime = JSON.parse(
    fs.readFileSync(
      path.join(
        process.env.LYFLOW_NATIVE_SDK ??
          path.resolve(import.meta.dirname, '../../build/native-sdk'),
        'bin/lyflow-runtime.json',
      ),
      'utf8',
    ),
  );
  report.ok(
    '桌面壳经 Tauri 加载选定的引擎版本，不开热重载',
    kind === 'tauri' && info?.version === sdkRuntime.engineVersion && info?.hotReload === false,
    JSON.stringify({ kind, info, engineVersion: sdkRuntime.engineVersion }),
  );
  const ort = ['onnxruntime.dll', 'onnxruntime_providers_shared.dll'];
  const missing = ort.filter((n) => !fs.existsSync(path.join(staged.dir, n)));
  report.ok(
    'CLI 与 ONNX Runtime 随包',
    staged.cli != null && fs.existsSync(staged.cli) && missing.length === 0,
    `cli=${staged.cli} 缺：${missing.join(', ')}`,
  );
  const want = sdkRuntime.packs.map((pack) => pack.name);
  report.ok(
    `打包的 core 带着这次构建要的包（${want.join('、')}）`,
    want.every((p) => packs.includes(p)),
    `有：${JSON.stringify(packs)}；要：${JSON.stringify(want)}`,
  );
}

// ---------------------------------------------------------------------- main

async function main() {
  // --packaged：不起 tauri dev，而是把 `tauri build` 的产物拷进一个干净目录再启动。
  // 验的是「安装包在干净目录能启动并跑通演示 pipeline（DLL 随包）」。
  const packaged = process.argv.includes('--packaged');
  // 先解析：点错了名字不必等两分钟起 app 才知道
  const only = parseOnly(process.argv);

  const report = new Report();
  const ws = makeChineseWorkspace();
  console.log(`中文工作目录：${ws.dir}`);

  let staged = null;
  if (packaged) {
    // 各分组据此区分开发构建与安装包（例如热重载只在前者有）
    process.env.LYFLOW_E2E_PACKAGED = '1';
    staged = stagePackagedApp();
    process.env.LYFLOW_CLI = staged.cli;
    console.log(`干净安装目录：${staged.dir}（${staged.dlls} 个 DLL 随包）`);
  }

  const app = await launchApp({
    verbose: process.env.LYFLOW_E2E_VERBOSE === '1',
    packagedExe: staged?.exe ?? null,
  });
  const { cdp, consoleErrors } = app;
  // LYFLOW_E2E_ATTACH 连的是开发中的 app，与它共用一份 WebView2 存储：你在 app 里存下的界面偏好（预览的着色 / 显示点数、检查器端口小节的
  // 开合）先挪开、各组从默认开始，跑完放回去。显示点数被记成 100K 时，各组比的点数全对不上
  // 文件对话框（参数的「浏览…」、导出 PNG、库目录）是原生的，弹出来就挡住脚本：起 app 就换成桩 —— 记下每次要的是什么，
  // 答 window.__lyPickAnswer（用过一次就清掉；没放就是 null = 取消）。要路径的组先放答案，见 page.mjs 的 answerPickPath
  await cdp
    .eval(
      `
    window.__lyPicks = [];
    window.__lyPickAnswer = null;
    window.__lyflow.shell.stubPickPath(async (request) => {
      window.__lyPicks.push(request);
      const answer = window.__lyPickAnswer;
      window.__lyPickAnswer = null;
      return answer;
    });
    return true;
  `,
    )
    .catch(() => null);
  const PREF_KEYS = [
    'lyflow.viewer.display',
    'lyflow.inspector.portsOpen',
    'lyflow.inspector.paramDocs',
    'lyflow.peek.layouts',
  ];
  const parkedPrefs = await cdp
    .eval(
      `
    const keys = ${lit(PREF_KEYS)};
    const saved = Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)]));
    keys.forEach((k) => localStorage.removeItem(k));
    window.__lyflow.stores.ui.setState({ viewerPrefs: { shading: 'intensity', ramp: 'viridis', pointSize: 1.6, maxPoints: 2000000 } });
    return saved;
  `,
    )
    .catch(() => null);

  try {
    if (packaged) await suitePackagedCore(cdp, report, staged);
    if (only === null || only.preamble) {
      const { pcdName } = await suiteChinesePath(cdp, report, ws);
      const { ids } = await suiteDemoPipeline(cdp, report, ws, pcdName);
      // 顺序有意义：validate/info 要用演示 pipeline 那次成功运行留下的结果，
      // 所以必须排在把 leafSize 改坏的那一组之前。
      await suiteValidateAndInfo(cdp, report, ids);
      await suiteBadParam(cdp, report, ids);
      await suiteCancel(cdp, report);
    }

    const grouped = Object.entries(MODULES)
      .flatMap(([mod, suites]) => suites.map((suite) => ({ mod, suite })))
      .filter(({ mod, suite }) => only === null || only.matches(mod, suite.name))
      .map(({ suite }) => suite);
    for (const suite of grouped) {
      try {
        await suite(cdp, report, ws);
      } catch (e) {
        report.fail(`分组 ${suite.name || '匿名'} 中断`, e.stack ?? String(e));
      }
    }

    report.section('控制台');
    // React 的 StrictMode 在 dev 下会重复挂载并打一些 warning，
    // 只拦真正的 error —— 但一条都不许有。
    report.ok(
      '跑完全程没有控制台报错',
      consoleErrors.length === 0,
      consoleErrors.slice(0, 5).join('\n      '),
    );
  } catch (e) {
    report.section('脚本本身');
    report.fail('验收脚本中断', e.stack ?? String(e));
  } finally {
    report.summary();
    // 摘掉文件对话框的桩：LYFLOW_E2E_ATTACH 连的是开发者自己开着的 app，留着它的话「浏览…」「PNG」都悄悄成了取消
    await cdp
      .eval(
        `
      window.__lyflow?.shell?.stubPickPath(null);
      delete window.__lyPicks;
      delete window.__lyPickAnswer;
      return true;
    `,
      )
      .catch(() => {});
    if (parkedPrefs) {
      await cdp
        .eval(
          `
        for (const [k, v] of Object.entries(${lit(parkedPrefs)})) {
          if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
        }
        return true;
      `,
        )
        .catch(() => {});
    }
    await app.close();
    ws.cleanup();
    if (staged) {
      // exe 刚被杀掉，文件句柄可能还没释放，删不掉就留着 —— 临时目录里的
      // 一份拷贝不值得为它加重试循环。
      try {
        fs.rmSync(staged.dir, { recursive: true, force: true });
      } catch {
        console.log(`（没能删掉 ${staged.dir}，手动清理即可）`);
      }
    }
  }

  process.exit(report.failures.length === 0 ? 0 : 1);
}

await main();
