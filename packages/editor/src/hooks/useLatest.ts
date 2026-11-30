// 给事件回调、订阅、effect 读「最近一次提交的值」用的 ref。在 insertion effect 里更新：它先于所有 layout effect
// 与 passive effect 执行，子组件的 layout effect 里调到的回调也读到这一次的值；不在渲染期间写 ref。

import { useInsertionEffect, useRef } from 'react';

export function useLatest<T>(value: T): { readonly current: T } {
  const ref = useRef(value);
  useInsertionEffect(() => {
    ref.current = value;
  });
  return ref;
}
