// 失焦或回车才提交的输入框草稿：打字时框里是自己的字，外面的值变了（撤销、换了节点）且没在编辑时才同步，
// 否则会在打字中途把框里的字抢走。Esc 撤回：setText 赶不上 —— blur 在同一个事件里同步触发，onBlur 拿到的还是
// 打进去的那个字，所以先记一笔，接着的那次 blur 恢复外面的值、不提交。

import { useEffect, useRef, useState } from 'react';

export interface DraftText {
  text: string;
  setText: (text: string) => void;
  /** 聚焦、打字、方向键改了框里的字时为 true；拖动接管显示时置回 false。 */
  setEditing: (editing: boolean) => void;
  /** onChange：标成在编辑，框里换成打进去的字。 */
  edit: (text: string) => void;
  /** Esc：记下撤回，再让框失焦。 */
  cancel: (el: HTMLElement) => void;
  /** onBlur 开头调：编辑结束。Esc 撤回的那一次恢复外面的值并返回 false（不提交），否则返回 true。 */
  finish: () => boolean;
}

export function useDraftText(external: string): DraftText {
  const [text, setText] = useState(external);
  const editing = useRef(false);
  const cancelled = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(external);
  }, [external]);

  return {
    text,
    setText,
    setEditing: (on) => {
      editing.current = on;
    },
    edit: (next) => {
      editing.current = true;
      setText(next);
    },
    cancel: (el) => {
      cancelled.current = true;
      el.blur();
    },
    finish: () => {
      editing.current = false;
      if (!cancelled.current) return true;
      cancelled.current = false;
      setText(external);
      return false;
    },
  };
}
