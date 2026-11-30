import { useEffect, type RefObject } from 'react';

export function useRootFocus(root: RefObject<HTMLDivElement | null>): void {
  // 键盘事件挂在根元素上，所以根元素必须拿得到焦点（A2-3）
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const refocus = () => {
      setTimeout(() => {
        const active = el.ownerDocument.activeElement;
        if (!active || active === el.ownerDocument.body) el.focus({ preventScroll: true });
      }, 0);
    };
    // relatedTarget 为空 = 焦点掉回 body，没被别人接走，可以收回来
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget === null) refocus();
    };
    el.addEventListener('pointerdown', refocus);
    el.addEventListener('focusout', onFocusOut);
    return () => {
      el.removeEventListener('pointerdown', refocus);
      el.removeEventListener('focusout', onFocusOut);
    };
  }, [root]);
}
