// 动效的分组（docs/motion-plan.md）：开着动效时编辑会播进场与生长，关动效后全不出现。
//
// 动效是「时间上的」行为，断言靠页面里的 MutationObserver 记下标记属性
// （data-entering / data-growing）出现过几次。

import { lit, newDoc, nextFrames } from './page.mjs';

// ------------------------------------------------------------ 页面侧的小工具

/** 装一次就够：记录器挂在 window.__lyMotion 上。 */
const INSTALL = `
  if (window.__lyMotion) return true;
  const keyOf = (el) => el.getAttribute('data-testid')
    ?? el.closest('.react-flow__edge')?.getAttribute('data-id') ?? el.className?.baseVal ?? '?';
  window.__lyMotion = {
    /** 记下 attr 每一次出现（属性被设上、或带着它的元素被挂上来）。 */
    record(attr) {
      const hits = [];
      const note = (el) => {
        const v = el.getAttribute(attr);
        if (v !== null) hits.push({ key: keyOf(el), value: v, at: performance.now() });
      };
      const obs = new MutationObserver((list) => {
        for (const m of list) {
          if (m.type === 'attributes') note(m.target);
          else for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            note(n);
            n.querySelectorAll('[' + attr + ']').forEach(note);
          }
        }
      });
      obs.observe(document.querySelector('.react-flow'), {
        subtree: true, childList: true, attributes: true, attributeFilter: [attr],
      });
      return { hits, stop: () => obs.disconnect() };
    },
    frames: (n = 2) => new Promise((r) => {
      const step = (i) => (i <= 0 ? r() : requestAnimationFrame(() => step(i - 1)));
      step(n);
    }),
  };
  return true;
`;

const install = (cdp) => cdp.eval(INSTALL);

/** 开一个记录器，名字随便起，之后用 stopRecord 取结果。 */
const startRecord = (cdp, name, attr) =>
  cdp.eval(`
    window.__lyMotion.rec ??= {};
    window.__lyMotion.rec[${lit(name)}]?.stop();
    window.__lyMotion.rec[${lit(name)}] = window.__lyMotion.record(${lit(attr)});
    return true;
  `);
const stopRecord = (cdp, name) =>
  cdp.eval(`
    const r = window.__lyMotion.rec[${lit(name)}];
    r.stop();
    return r.hits.map((h) => ({ key: h.key, value: h.value }));
  `);

/** 真鼠标挪到某处（不按键）。 */
const moveMouse = (cdp, p) =>
  cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 });

/** 画布上没有节点、残影，也没有进场 / 生长 / 闪光标记。 */
const CANVAS_EMPTY = `!document.querySelector('.react-flow__node, .lyflow-canvas__ghost, [data-entering], [data-growing], [data-flash]')`;

/** 画布上的一次性动效都播完了：进场 / 生长 / 闪光标记与残影撤了、布局过渡停了、有限的动画（含 CSS 过渡）播完了。
 *  running 的呼吸光、连线流动、进度环是无限循环，不等。先过两帧，让刚提交的状态变化把动效挂上。 */
async function settleMotion(cdp, what = '画布上的动效播完') {
  await nextFrames(cdp);
  await cdp.waitFor(
    `(() => {
      if (document.querySelector('[data-entering], [data-growing], [data-flash], .lyflow-canvas__ghost, .lyflow-canvas[data-layout-moving]')) return false;
      const root = document.querySelector('.react-flow');
      return !!root && !root.getAnimations({ subtree: true })
        .some((a) => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity);
    })()`,
    { timeoutMs: 5000, what },
  );
  await nextFrames(cdp);
}

const clearDoc = async (cdp) => {
  await newDoc(cdp);
  await cdp.eval(`window.__lyflow.stores.peek?.getState().closeAll?.(); return true;`);
  // 上一组的标记不漏到这一组：newDoc 已作废进场集合，等画布上的节点、残影与标记都撤干净
  await cdp.waitFor(CANVAS_EMPTY, { timeoutMs: 5000, what: '画布清空、上一组的动效标记撤掉' });
};

/** 编辑出一对节点、连上、再删掉下游：进场、生长、删除残影各走一遍。 */
const editPair = (cdp) =>
  cdp.eval(`
    const g = () => window.__lyflow.stores.graph.getState();
    const a = g().addNode('gen.synthetic', { x: 60, y: 60 });
    const b = g().addNode('filter.voxel_grid', { x: 360, y: 60 });
    await window.__lyMotion.frames(2);
    const opacity = Number(getComputedStyle(document.querySelector('[data-testid="node-' + a + '"]')).opacity);
    g().connect({ node: a, port: 'cloud' }, { node: b, port: 'cloud' });
    await window.__lyMotion.frames(2);
    g().deleteNodes([b]);
    await window.__lyMotion.frames(1);
    const ghosts = document.querySelectorAll('.lyflow-canvas__ghost').length;
    await new Promise((r) => setTimeout(r, 300));
    return { a, opacity, ghosts };
  `);

async function recordEdit(cdp) {
  await startRecord(cdp, 'enter', 'data-entering');
  await startRecord(cdp, 'grow', 'data-growing');
  const edit = await editPair(cdp);
  const enter = await stopRecord(cdp, 'enter');
  const grow = await stopRecord(cdp, 'grow');
  return { ...edit, enter, grow };
}

async function suiteReducedMotion(cdp, report) {
  report.section('动效：开着时编辑会播进场与生长；prefers-reduced-motion: reduce 下全不出现');
  await install(cdp);
  await clearDoc(cdp);

  const on = await recordEdit(cdp);
  report.ok(
    '动效开着：新加的节点播了进场、新连的线播了生长',
    on.enter.some((h) => h.key === `node-${on.a}`) && on.grow.length > 0,
    JSON.stringify(on),
  );
  await settleMotion(cdp, '进场、生长与残影播完');
  await clearDoc(cdp);

  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  try {
    await cdp
      .waitFor(`document.querySelector('.lyflow')?.getAttribute('data-motion') === 'off'`, {
        timeoutMs: 5000,
        what: '编辑器认出关动效',
      })
      .catch(() => {});
    const root = await cdp.eval(
      `const a = document.querySelector('.lyflow'); return { motion: a.getAttribute('data-motion'), off: a.classList.contains('lyflow-motion-off') };`,
    );
    const off = await recordEdit(cdp);
    report.ok(
      '关动效（data-motion=off、根上 lyflow-motion-off）：addNode 两帧后 opacity 已是 1，没有进场、生长标记，删除不出残影',
      root.motion === 'off' &&
        root.off &&
        off.opacity === 1 &&
        off.enter.length === 0 &&
        off.grow.length === 0 &&
        off.ghosts === 0,
      JSON.stringify({ root, off }),
    );
  } finally {
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });
    await cdp
      .waitFor(`document.querySelector('.lyflow')?.getAttribute('data-motion') === 'on'`, {
        timeoutMs: 5000,
        what: '撤掉模拟后动效恢复',
      })
      .catch(() => {});
  }
  const back = await cdp.eval(
    `return document.querySelector('.lyflow').getAttribute('data-motion');`,
  );
  report.eq('撤掉模拟之后动效恢复', back, 'on');
}

/** 真鼠标与等动效播完，单节点运行的分组也要。 */
export { moveMouse, settleMotion };

export const motionSuites = [suiteReducedMotion];
