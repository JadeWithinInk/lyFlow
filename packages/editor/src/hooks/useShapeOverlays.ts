import { useEffect } from 'react';
import * as THREE from 'three';
import type { ResultOptions } from '@lyflow/visualization';

import type { Scene } from '../lib/cloudScene';
import { poseLines } from '../lib/resultShapes';
import { disposeOverlay, extentOf, shapesOf } from '../lib/shapes2d';
import { useManifestStore } from '../store/manifest';
import type { CloudPayload, OutputStat } from '../types/execution';

/** 2D 几何叠画（G7）：整组重建，线与端口同色。对比时 A、B 各一组。 */
function drawShapes(
  group: THREE.Group,
  shapes: readonly OutputStat[],
  cloud: CloudPayload | null,
  typesByName: ReadonlyMap<string, { color?: string }>,
  options: ResultOptions & { solid?: boolean; confirmedFrame?: string } = {},
): void {
  disposeOverlay(group);
  if (shapes.length === 0) return;
  // 线的长度/十字的大小要有个尺度参照：优先用点云的跨度，没有云就用几何自己的。
  const span = cloud
    ? Math.max(cloud.bounds[3]! - cloud.bounds[0]!, cloud.bounds[4]! - cloud.bounds[1]!, 1e-3)
    : Math.max(...shapes.map(extentOf), 1e-3);
  for (const out of shapes) {
    const hex = typesByName.get(out.type)?.color ?? '#6b7280';
    const color = new THREE.Color(hex).getHex();
    for (const line of shapesOf(out, color, span)) group.add(line);
  }
  for (const object of poseLines(shapes, cloud, options)) group.add(object);
}

export function useShapeOverlays(
  sceneRef: { current: Scene | null },
  overlayShapes: readonly OutputStat[],
  cloud: CloudPayload | null,
  poseOptions: ResultOptions & { solid?: boolean; confirmedFrame?: string },
  overlayShapesB: readonly OutputStat[],
  cloudB: CloudPayload | null,
): void {
  const typesByName = useManifestStore((s) => s.typesByName);
  useEffect(() => {
    const scene = sceneRef.current;
    if (scene) drawShapes(scene.overlays[0], overlayShapes, cloud, typesByName, poseOptions);
  }, [overlayShapes, cloud, typesByName, poseOptions, sceneRef]);
  useEffect(() => {
    const scene = sceneRef.current;
    if (scene) drawShapes(scene.overlays[1], overlayShapesB, cloudB, typesByName);
  }, [overlayShapesB, cloudB, typesByName, sceneRef]);
}
