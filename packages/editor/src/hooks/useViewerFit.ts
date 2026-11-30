import { useEffect, useRef, useState } from 'react';

import {
  fitToBounds,
  overlayBoundsOf,
  unionBounds,
  type Scene,
  type SplitMode,
} from '../lib/cloudScene';
import { gridSpec, sameFrame } from '../lib/viewFit';
import type { CloudPayload, OutputStat } from '../types/execution';

// 对比时按 A ∪ B 取景（§1.3）：同一台相机，两栏里的东西都要装得下
function sceneBounds(scene: Scene, cloud: CloudPayload | null, cloudB: CloudPayload | null) {
  return unionBounds([cloud, cloudB], scene.overlays[0], scene.overlays[1], scene.backdrop);
}

/** 换了云或换了几何时看一眼要不要取景：还在同一个坐标系里（sameFrame）就不动相机 —— 调参数重跑、在链上逐个点节点时，
 *  视角连同双击设好的转心都留着。以前每片新云都取景一次，方向写死成斜 45°，正交相机的缩放也回到 1。
 *  第一片云、开关对比、换分栏方向时照旧取景。要在叠画几何与底图的 effect 之后调用：取景要量的是它们刚建好的那一组线。 */
export function useViewerFit(
  sceneRef: { current: Scene | null },
  {
    cloud,
    cloudB,
    overlayShapes,
    overlayShapesB,
    backdropBounds,
    compareOn,
    split,
  }: {
    cloud: CloudPayload | null;
    cloudB: CloudPayload | null;
    overlayShapes: readonly OutputStat[];
    overlayShapesB: readonly OutputStat[];
    backdropBounds: Float32Array | null;
    compareOn: boolean;
    split: SplitMode;
  },
) {
  // 只读地暴露给验收脚本：底图云与叠画几何各自的包围盒，用来断言两者在同一个平面上。
  const [overlayBounds, setOverlayBounds] = useState<Float32Array | null>(null);
  const fitted = useRef<{ bounds: Float32Array; compare: boolean; split: SplitMode } | null>(null);
  const [gridText, setGridText] = useState<string | null>(null);
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    setOverlayBounds(overlayBoundsOf(scene.overlay));
    const bounds = sceneBounds(scene, cloud, cloudB);
    if (!bounds) {
      setGridText(null);
      return;
    }
    const last = fitted.current;
    // 两栏换排法（最大化 / 还原时上下 ↔ 左右）不算：每栏的宽高比跟着 resize 变了，视角与转心留着
    if (last && last.compare === compareOn && sameFrame(last.bounds, bounds)) {
      // 不重新取景：网格跟到这片云下面，格子能不换档就不换
      scene.setGrid(gridSpec(bounds, scene.grid?.cell ?? null));
    } else {
      fitToBounds(scene, bounds);
      fitted.current = { bounds, compare: compareOn, split };
    }
    setGridText(scene.grid?.text ?? null);
  }, [cloud, cloudB, overlayShapes, overlayShapesB, backdropBounds, compareOn, split, sceneRef]);

  const fitAll = () => {
    const scene = sceneRef.current;
    const bounds = scene ? sceneBounds(scene, cloud, cloudB) : null;
    if (scene && bounds) {
      fitToBounds(scene, bounds);
      fitted.current = { bounds, compare: compareOn, split };
      setGridText(scene.grid?.text ?? null);
    }
  };

  return { overlayBounds, gridText, fitAll };
}
