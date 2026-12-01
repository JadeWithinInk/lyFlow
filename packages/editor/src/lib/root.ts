// 编辑器实例的根元素（LyFlowEditor 最外层的 div）。编辑器自己的类名都带 lyflow 前缀；拖动分栏、
// 拖动参数这类「整个编辑器都要换光标 / 禁指针」的状态类挂在根上而不是 body，同一页面的宿主内容不受影响
// （docs/multi-instance-research.md）。

export const ROOT_CLASS = 'lyflow';

export function rootOf(el: Element | null | undefined): HTMLElement | null {
  return el?.closest<HTMLElement>(`.${ROOT_CLASS}`) ?? null;
}
