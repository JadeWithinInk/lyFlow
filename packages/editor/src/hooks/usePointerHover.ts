// 列表行跟着鼠标高亮，但只认鼠标真的移动过：列表重排、滚到键盘选中的那一行时，静止的鼠标底下换了一行，
// 浏览器同样会补发 mouseenter / mousemove，用它们改高亮会把键盘选中的那一行抢走（回车选到别的）。
// 比较的是屏幕坐标：弹层每次打开先只记下位置，之后坐标变了才算移动。

import { useEffect, useRef, type MouseEvent } from 'react';

export function usePointerHover(
  open: unknown,
  onHover: (index: number) => void,
): (index: number) => (e: MouseEvent) => void {
  const last = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    last.current = null;
  }, [open]);
  return (index) => (e) => {
    const prev = last.current;
    last.current = { x: e.screenX, y: e.screenY };
    if (prev && (prev.x !== e.screenX || prev.y !== e.screenY)) onHover(index);
  };
}
