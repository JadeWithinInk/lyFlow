import { useEffect, useRef } from 'react';

import {
  buildPoints,
  paintPoints,
  setPoints,
  setPointSize,
  type Scene,
  type ShadingMode,
} from '../lib/cloudScene';
import type { RampName } from '../lib/ramps';
import type { CloudPayload } from '../types/execution';

export function useScenePoints(
  sceneRef: { current: Scene | null },
  {
    cloud,
    cloudB,
    pointSize,
    effectiveShading,
    ramp,
    lo,
    hi,
    preview,
  }: {
    cloud: CloudPayload | null;
    cloudB: CloudPayload | null;
    pointSize: number;
    effectiveShading: ShadingMode;
    ramp: RampName;
    lo: number;
    hi: number;
    preview: object | null;
  },
): { readonly current: number } {
  const pointSizeRef = useRef(pointSize);

  // -- 几何体：只随点云重建，着色参数一律不进这个 effect ---------------------
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    // 点大小从 ref 读初值：pointSize **不能**进这个 effect 的依赖，见下面那条注释
    setPoints(scene, 0, buildPoints(cloud, pointSizeRef.current));
  }, [cloud, sceneRef]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    setPoints(scene, 1, buildPoints(cloudB, pointSizeRef.current));
  }, [cloudB, sceneRef]);

  // 换着色模式/色带/范围只重写 color 属性，positions 和 boundingSphere 原样留着。
  useEffect(() => {
    const points = sceneRef.current?.points[0];
    if (!points || !cloud || cloud.pointCount === 0) return;
    paintPoints(points, cloud, {
      shading: preview ? 'rgb' : effectiveShading,
      ramp,
      lo,
      hi,
    });
  }, [cloud, effectiveShading, ramp, lo, hi, preview, sceneRef]);
  useEffect(() => {
    const points = sceneRef.current?.points[1];
    if (!points || !cloudB || cloudB.pointCount === 0) return;
    paintPoints(points, cloudB, { shading: effectiveShading, ramp, lo, hi });
  }, [cloudB, effectiveShading, ramp, lo, hi, sceneRef]);

  // 点大小只改材质，不重建几何体 —— 它曾经也在上面那个 effect 的依赖里，
  // 拖一下滑块就要重分配 24MB 颜色数组、重扫两百万点（见 README「踩过的坑」）。
  useEffect(() => {
    pointSizeRef.current = pointSize;
    for (const p of sceneRef.current?.points ?? []) {
      if (p) setPointSize(p, pointSize);
    }
  }, [pointSize, sceneRef]);

  return pointSizeRef;
}
