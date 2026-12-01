// 惰性分支（plan_extended / not_demanded 半透明）与图级命名输出的分组。
// 与其余分组共用一个 app 实例。

import {
  buildGraph,
  lit,
  newDoc,
  nextFrames,
  pressCtrl,
  pressF5,
  pressKey,
  runAndWait,
  select,
} from './page.mjs';

/** 主路径成功的 fallback 图：a 来自 gen.synthetic，b 那一路整条都是 deferred。 */
const OK_NODES = [
  { key: 'a', op: 'gen.synthetic', params: { pointCount: 4096, seed: 3 } },
  { key: 'b', op: 'gen.synthetic', params: { pointCount: 777, seed: 4 } },
  { key: 'bTail', op: 'filter.passthrough', params: { min: -100, max: 100 } },
  { key: 'fb', op: 'flow.fallback' },
];
const OK_EDGES = [
  { from: ['b', 'cloud'], to: ['bTail', 'cloud'] },
  { from: ['a', 'cloud'], to: ['fb', 'a'] },
  { from: ['bTail', 'cloud'], to: ['fb', 'b'] },
];

const opacityOf = (cdp, nodeId) =>
  cdp.eval(`
    const el = document.querySelector('[data-testid=${lit(`node-${nodeId}`)}]');
    if (!el) return null;
    // 透明度会动：刚加的节点还在播进场，类名一变还有一段过渡，
    // 刚跑完就读会读到半路上的值。等有限的动画都播完、再过两帧（进场播完才擦 inline 值），
    // 直到节点上不再有动画。running 的呼吸光是无限循环，不等它。
    const finite = () => el.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
    for (let i = 0; i < 10 && (i === 0 || finite().length > 0); i += 1) {
      await Promise.all(finite().map((a) => a.finished.catch(() => {})));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    return {
      notDemanded: el.getAttribute('data-not-demanded'),
      opacity: getComputedStyle(el).opacity,
      state: el.getAttribute('data-node-state'),
    };
  `);

async function suiteLazyBranch(cdp, report) {
  report.section('惰性分支：not_demanded 半透明（ADR-0016）');

  await newDoc(cdp);
  const ids = await buildGraph(cdp, OK_NODES, OK_EDGES);

  const run = await runAndWait(cdp, () => pressF5(cdp));
  const painted = await opacityOf(cdp, ids.b);
  const active = await opacityOf(cdp, ids.a);
  report.ok(
    '主路径成功：整轮 ok，备用源 skipped 并画成半透明，主路径节点不透明',
    run.status === 'ok' &&
      run.nodes[ids.b]?.state === 'skipped' &&
      painted?.notDemanded === '1' &&
      Number(painted.opacity) < 0.6 &&
      Number(active?.opacity) > 0.95,
    JSON.stringify({ status: run.status, b: run.nodes[ids.b], painted, active }),
  );
}

async function suitePlanExtended(cdp, report) {
  report.section('惰性分支：主路径失败时经 plan_extended 追加（ADR-0016）');

  await newDoc(cdp);
  // 主路径读一个不存在的文件：路径非空所以过得了校验，在执行期报 io。
  // 必须写**绝对**路径 —— 没保存过的图带相对路径参数时 App 会拦下运行。
  // fallback 的 a 端口声明了 acceptsError，所以整轮不该被它拖成 error。
  const ids = await buildGraph(
    cdp,
    [
      { key: 'bad', op: 'io.load_pcd', params: { path: 'Z:/lyflow-没有这个文件.pcd' } },
      { key: 'b', op: 'gen.synthetic', params: { pointCount: 999, seed: 2 } },
      { key: 'fb', op: 'flow.fallback' },
    ],
    [
      { from: ['bad', 'cloud'], to: ['fb', 'a'] },
      { from: ['b', 'cloud'], to: ['fb', 'b'] },
    ],
  );

  const run = await runAndWait(cdp, () => pressF5(cdp));
  const painted = await opacityOf(cdp, ids.b);
  report.ok(
    '主路径失败：备用路径被 demand 后跑完、不再半透明，整轮仍是 ok',
    run.nodes[ids.bad]?.state === 'error' &&
      run.nodes[ids.b]?.state === 'done' &&
      run.nodes[ids.fb]?.state === 'done' &&
      run.status === 'ok' &&
      painted?.notDemanded === '0',
    JSON.stringify({ status: run.status, nodes: run.nodes, painted }),
  );
}

async function suiteGraphOutputs(cdp, report) {
  report.section('图级命名输出（ADR-0017）');

  await newDoc(cdp);
  const ids = await buildGraph(
    cdp,
    [
      { key: 'gen', op: 'gen.synthetic', params: { pointCount: 2048, seed: 11 } },
      { key: 'pipe', op: 'util.reroute' },
    ],
    [{ from: ['gen', 'cloud'], to: ['pipe', 'in'] }],
  );

  const marked = await cdp.eval(`
    const el = document.querySelector('[data-testid="node-${ids.pipe}"]');
    if (!el) return 'no-node';
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
    await new Promise((r2) => setTimeout(r2, 120));
    const btn = document.querySelector('[data-testid="ctx-mark-output-out"]');
    if (!btn) return 'no-item';
    btn.click();
    await new Promise((r2) => setTimeout(r2, 120));
    const row = document.querySelector('[data-testid="graph-output-out"]');
    return row ? { node: row.getAttribute('data-node'), port: row.getAttribute('data-port') } : 'no-row';
  `);
  report.ok(
    '右键「标为输出」：Inspector 列出这个图级输出，写明来自哪个端口',
    marked?.node === ids.pipe && marked?.port === 'out',
    JSON.stringify(marked),
  );

  // 名字统一叫 cloud
  await cdp.eval(`
    const g = window.__lyflow.stores.graph.getState();
    g.removeGraphOutput('out');
    window.__lyflow.stores.graph.getState()
      .markGraphOutput({ node: ${lit(ids.pipe)}, port: 'out' }, 'cloud');
    return true;
  `);

  const run = await runAndWait(cdp, () => pressF5(cdp));
  const outputs = await cdp.eval(`
    return await window.__lyflow.runOutputs(${lit(run.runId)});
  `);
  const listedType = await cdp.eval(
    `return document.querySelector('[data-testid="graph-output-cloud"]')?.getAttribute('data-type') ?? null;`,
  );
  const removed = await cdp.eval(`
    document.querySelector('[data-testid="remove-output-cloud"]')?.click();
    await new Promise((r) => setTimeout(r, 120));
    return {
      outputs: Object.keys(window.__lyflow.stores.graph.getState().doc.outputs ?? {}),
      section: !!document.querySelector('[data-testid="graph-outputs"]'),
    };
  `);
  report.ok(
    '跑完：run_started 带回 outputs 声明，lyflow_run_outputs 按名字给出点云，列表补上类型；点取消后列表收起',
    Array.isArray(run.outputs) &&
      run.outputs.some((o) => o.name === 'cloud') &&
      outputs?.cloud?.type === 'PointCloud' &&
      listedType === 'PointCloud' &&
      removed.outputs.length === 0 &&
      removed.section === false,
    JSON.stringify({ declared: run.outputs, outputs, listedType, removed }),
  );

  // 删掉标着图级输出的节点：输出一并取消；Ctrl+Z 一起回来
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().markGraphOutput({ node: ${lit(ids.pipe)}, port: 'out' }, 'cloud'); return true;`,
  );
  const pipeIn = `window.__lyflow.stores.graph.getState().doc.nodes.some((n) => n.id === ${lit(ids.pipe)})`;
  await select(cdp, ids.pipe);
  await nextFrames(cdp);
  await pressKey(cdp, 'Delete', 46);
  await cdp.waitFor(`!${pipeIn}`, { timeoutMs: 5000, what: 'Delete 删掉了 pipe' }).catch(() => {});
  const afterDel = await cdp.eval(
    `return Object.keys(window.__lyflow.stores.graph.getState().doc.outputs ?? {});`,
  );
  await pressCtrl(cdp, 'z');
  await cdp.waitFor(pipeIn, { timeoutMs: 5000, what: 'Ctrl+Z 撤回删除' }).catch(() => {});
  const backOut = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().doc.outputs ?? {};`,
  );
  report.ok(
    'Delete 删掉标着图级输出的节点：输出一并取消；Ctrl+Z 一起回来',
    afterDel.length === 0 &&
      JSON.stringify(backOut) === JSON.stringify({ cloud: { node: ids.pipe, port: 'out' } }),
    JSON.stringify({ afterDel, backOut }),
  );

  // Ctrl+G 把它收进子图：输出改指到子图里面（路径 id），照样跑得通
  await select(cdp, ids.pipe);
  await nextFrames(cdp);
  await pressCtrl(cdp, 'g');
  await cdp
    .waitFor(`!${pipeIn}`, { timeoutMs: 5000, what: 'Ctrl+G 把 pipe 收进子图' })
    .catch(() => {});
  const nestedOut = await cdp.eval(
    `return window.__lyflow.stores.graph.getState().doc.outputs?.cloud ?? null;`,
  );
  const ranNested = await runAndWait(cdp, () => pressF5(cdp));
  report.ok(
    'Ctrl+G 收进子图：输出改指到子图里面（路径 id），F5 跑得通、run_started 带着它',
    typeof nestedOut?.node === 'string' &&
      nestedOut.node.endsWith(`/${ids.pipe}`) &&
      nestedOut.port === 'out' &&
      ranNested.status === 'ok' &&
      Array.isArray(ranNested.outputs) &&
      ranNested.outputs.some((o) => o.name === 'cloud'),
    JSON.stringify({ nestedOut, status: ranNested.status, outputs: ranNested.outputs }),
  );
}

export const lazyOutputsSuites = [suiteLazyBranch, suitePlanExtended, suiteGraphOutputs];
