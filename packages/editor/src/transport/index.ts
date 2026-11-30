// 当前生效的传输。`<LyFlowEditor transport>` 在渲染前装上它；stores 与 lib 里的
// 调用点仍然写 `transport.xxx()`，由下面这个转发代理落到宿主给的那一个实现上。
// 宿主可以在运行中换一个传输（重渲染时给 `transport` prop 一个新对象）：事件订阅经 `followTransport`
// 跟过去，异步结果经 `holdTransport` 认出「回来时已经换了传输」并丢掉。

import { StaticTransport } from './static';
import type { Transport, Unlisten } from './types';

export * from './types';
export { TauriTransport } from './tauri';
export { StaticTransport } from './static';
export { HttpTransport } from './http';
export type { HttpTransportOptions } from './http';

let current: Transport | null = null;
const changeListeners = new Set<(next: Transport) => void>();

/** 宿主没给传输时的兜底：只读静态快照，比抛异常更容易看出配置漏了什么。 */
function fallback(): Transport {
  current ??= new StaticTransport();
  return current;
}

export function setTransport(next: Transport): void {
  if (next === current) return;
  current = next;
  for (const listener of changeListeners) listener(next);
}

function activeTransport(): Transport {
  return current ?? fallback();
}

export interface HeldTransport {
  host: Transport;
  /** 宿主之后换了传输就是 false：这个传输上发出的请求，结果不该再落地。 */
  current(): boolean;
}

export function holdTransport(): HeldTransport {
  const host = activeTransport();
  return { host, current: () => activeTransport() === host };
}

/** 事件订阅返回的是 Promise：退订早于它 resolve 时，拿到的退订函数立刻调掉，不留监听。 */
function releaseOnResolve(subscription: Promise<Unlisten>): Unlisten {
  let released = false;
  let stop: Unlisten | null = null;
  void subscription.then((fn) => {
    if (released) fn();
    else stop = fn;
  });
  return () => {
    released = true;
    stop?.();
    stop = null;
  };
}

/** 在当前传输上订阅；宿主换了传输就退订旧的、在新的上重订。返回的函数退订并停止跟随。 */
export function followTransport(subscribe: (host: Transport) => Promise<Unlisten>): Unlisten {
  let release = releaseOnResolve(subscribe(activeTransport()));
  const onChange = (next: Transport) => {
    release();
    release = releaseOnResolve(subscribe(next));
  };
  changeListeners.add(onChange);
  return () => {
    changeListeners.delete(onChange);
    release();
  };
}

export const transport: Transport = new Proxy({} as Transport, {
  get(_target, prop) {
    const active = activeTransport() as unknown as Record<string | symbol, unknown>;
    const value = active[prop];
    return typeof value === 'function' ? (value.bind(active) as unknown) : value;
  },
  has(_target, prop) {
    return prop in (activeTransport() as unknown as object);
  },
});
