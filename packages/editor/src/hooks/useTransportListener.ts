import { useEffect } from 'react';

import { followTransport, type Transport, type Unlisten } from '../transport';

/** 挂载期间订阅传输层事件：订阅晚于卸载才就绪也会退订，宿主换了传输就跟到新的上。
 *  `subscribe` 只在挂载时取一次，回调里读 store 用 `getState()`。 */
export function useTransportListener(subscribe: (host: Transport) => Promise<Unlisten>): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => followTransport(subscribe), []);
}
