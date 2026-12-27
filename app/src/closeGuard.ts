// 关窗口前问一句。编辑器里的未保存提示只管打开、新建：点了 × 改动直接就没了，
// 没存过盘的图连 `<file>~` 备份都没有。
// 关窗口是壳的事，和窗口标题一样装在这里。
//
// 装上之后关窗口由这里收尾：JS 里有 close-requested 的监听，tauri 就不自己关了，没被拦下时
// onCloseRequested 替我们 destroy —— 所以 capabilities 里要有 core:window:allow-destroy，
// 少了它点 × 就再也关不掉（交互验收会检查壳有这个权限）。
//
// 问的是编辑器画的「保存 / 不保存 / 取消」（@lyflow/editor 的 resolveUnsaved）：以前是原生的「关闭 / 取消」，
// 想保住改动只能先取消、存盘、再点一次 ×。

import {
  commitActiveField,
  modalHostReady,
  flowsDirty,
  resolveAllUnsaved,
  clearWorkspaceBackup,
} from '@lyflow/editor';

/** 装上了没有（验收脚本经 devbridge 读）。 */
export const closeGuard = { installed: false };

/** 要不要关：没有没存的改动（图或配方）直接关；有就问，存成了或选了不保存才关。
 *  Alt+F4、任务栏的关闭不经过页面里的点击，正在打字的框不会先失焦：先让它提交，再看有没有改动。
 *  decide 单独拿出来，验收脚本经 devbridge 知道问没问。 */
export async function shouldClose(decide: () => Promise<boolean> = askUnsaved): Promise<boolean> {
  commitActiveField();
  if (!flowsDirty()) return true;
  return decide();
}

/** 平时问编辑器画的那一问。编辑器整个没了（渲染出错卸掉了根）时它弹不出来、永远等不到答案，
 *  窗口就再也关不掉 —— 那时退回原生的「关闭 / 取消」。 */
async function askUnsaved(): Promise<boolean> {
  // 那一问画在页面里：窗口最小化着（从任务栏关）或压在后面时先拿出来，不然像是点了 × 没反应
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const w = getCurrentWindow();
  await Promise.allSettled([w.unminimize(), w.show(), w.setFocus()]);
  if (modalHostReady()) return resolveAllUnsaved('关闭窗口');
  const { ask } = await import('@tauri-apps/plugin-dialog');
  return ask('当前图有未保存的改动，关闭窗口会丢掉它们。确定关闭吗？', {
    title: 'LyFlow',
    kind: 'warning',
    okLabel: '关闭',
    cancelLabel: '取消',
  });
}

export async function installCloseGuard(): Promise<void> {
  if (!('__TAURI_INTERNALS__' in window)) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  let asking = false;
  await getCurrentWindow().onCloseRequested(async (event) => {
    // 对话框还开着又点了一次 ×：不叠第二个框
    if (asking) {
      event.preventDefault();
      return;
    }
    asking = true;
    try {
      if (!(await shouldClose())) event.preventDefault();
      else await clearWorkspaceBackup();
    } finally {
      asking = false;
    }
  });
  closeGuard.installed = true;
}
