import { useEffect, useState, type RefObject } from 'react';

import { createScene, round3, type Scene, type SplitMode } from '../lib/cloudScene';

/** 对比时双栏的最小宽度：比它窄就改成上下叠（compare-plan §1.2）。 */
const COMPARE_MIN_LR_WIDTH = 480;

export function useViewerScene(
  hostRef: RefObject<HTMLDivElement | null>,
  sceneRef: { current: Scene | null },
  compareOn: boolean,
): { sceneHost: Scene | null; sceneError: string | null; split: SplitMode } {
  const [sceneHost, setSceneHost] = useState<Scene | null>(null);
  const [sceneError, setSceneError] = useState<string | null>(null);

  // -- three.js 场景：只建一次 ---------------------------------------------
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const created = createScene(host);
    if ('error' in created) {
      setSceneError(created.error);
      return;
    }
    const { scene } = created;
    setSceneError(null);
    sceneRef.current = scene;
    setSceneHost(scene);

    return () => {
      scene.dispose();
      sceneRef.current = null;
      setSceneHost(null);
    };
  }, [hostRef, sceneRef]);

  // -- 对比的两栏：同一个场景切成两个视口，窄了就上下叠 ----------------------
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const host = hostRef.current;
    if (!compareOn || !host) return;
    const measure = () => setNarrow(host.clientWidth < COMPARE_MIN_LR_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [compareOn, hostRef]);
  const split: SplitMode = narrow ? 'tb' : 'lr';
  useEffect(() => {
    sceneRef.current?.setViews(compareOn ? 2 : 1, split);
  }, [compareOn, split, sceneRef]);
  // 验收脚本读相机：对比时两栏共用一台，拖动任一栏两边一起变（§6 第 3 条）；单栏时看重跑、换节点之后视角动没动
  useEffect(() => {
    const scene = sceneRef.current;
    const host = hostRef.current;
    if (!scene || !host) return;
    const write = () => {
      const c = scene.active().position;
      const text = [c.x, c.y, c.z].map(round3).join(',');
      if (host.dataset.cameraPos !== text) host.dataset.cameraPos = text;
    };
    scene.frameListeners.add(write);
    return () => {
      scene.frameListeners.delete(write);
      delete host.dataset.cameraPos;
    };
  }, [compareOn, sceneRef, hostRef]);

  return { sceneHost, sceneError, split };
}
