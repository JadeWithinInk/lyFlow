import { useEffect, useRef } from 'react';

import { subscribeDocChanges } from '../lib/flowSession';
import type { GraphDoc } from '../types/graph';

export function useHostGraph(
  graphPath: string | undefined,
  openPath: (path: string) => Promise<void>,
  onDocChange: ((doc: GraphDoc, dirty: boolean) => void) | undefined,
): void {
  // 宿主给了初始图就打开它
  const openedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!graphPath || openedRef.current === graphPath) return;
    openedRef.current = graphPath;
    void openPath(graphPath);
  }, [graphPath, openPath]);

  // doc 变化推给宿主。dirty 是图与配方合并的（K6 ③）：只改了配方也算有没存的改动
  useEffect(() => {
    if (!onDocChange) return;
    return subscribeDocChanges(onDocChange);
  }, [onDocChange]);
}
