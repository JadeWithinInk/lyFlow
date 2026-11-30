import { useEffect, useMemo, useState } from 'react';

import { poseCloudFrame, poseRecords } from '../lib/resultShapes';
import type { CloudPayload, OutputStat } from '../types/execution';

export function useViewerPoses(
  activeOutputs: readonly OutputStat[] | undefined,
  overlayShapes: readonly OutputStat[],
  cloud: CloudPayload | null,
  activeKey: string | null,
  runId: string | null,
) {
  const [posePick, setPosePick] = useState('');
  const [poseAxes, setPoseAxes] = useState(true);
  const [poseSolid, setPoseSolid] = useState(false);
  const [poseLabels, setPoseLabels] = useState(true);
  const [confirmedFrame, setConfirmedFrame] = useState('');
  const poses = useMemo(() => poseRecords(activeOutputs), [activeOutputs]);
  const poseOptions = useMemo(
    () => ({
      selectedId: posePick || null,
      showAxes: poseAxes,
      solid: poseSolid,
      showLabels: poseLabels,
      ...(confirmedFrame ? { confirmedFrame } : {}),
    }),
    [posePick, poseAxes, poseSolid, poseLabels, confirmedFrame],
  );
  useEffect(() => {
    setPosePick('');
    setConfirmedFrame('');
  }, [activeKey, runId]);

  const overlayCount = useMemo(() => {
    let n = 0;
    for (const o of overlayShapes) {
      const k = o.value?.kind;
      if (k === 'Box2D' || k === 'Line2D' || k === 'Circle2D' || k === 'Point2D') n += 1;
    }
    const frame = cloud
      ? (poseCloudFrame(overlayShapes, cloud) ?? confirmedFrame)
      : confirmedFrame || poses[0]?.poses.frame;
    return (
      n +
      poses
        .filter(({ poses: result }) => result.unit === 'm' && result.frame === frame)
        .reduce(
          (count, { poses: result }) =>
            count + result.items.filter((item) => !posePick || item.id === posePick).length,
          0,
        )
    );
  }, [overlayShapes, cloud, confirmedFrame, poses, posePick]);

  return {
    poses,
    poseOptions,
    overlayCount,
    posePick,
    setPosePick,
    poseAxes,
    setPoseAxes,
    poseSolid,
    setPoseSolid,
    poseLabels,
    setPoseLabels,
    confirmedFrame,
    setConfirmedFrame,
  };
}

export type ViewerPoses = ReturnType<typeof useViewerPoses>;
