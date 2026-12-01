import type { ViewerPoses } from '../hooks/useViewerPoses';
import { poseCloudFrame } from '../lib/resultShapes';
import type { CloudPayload, OutputStat } from '../types/execution';

export function ViewerPoseBar({
  pose,
  cloud,
  overlayShapes,
}: {
  pose: ViewerPoses;
  cloud: CloudPayload | null;
  overlayShapes: readonly OutputStat[];
}) {
  const {
    poses,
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
  } = pose;
  return (
    <div className="lyflow-viewer__bar" data-testid="viewer-pose-controls">
      <span>
        {poses.map(({ poses: result }) => `${result.frame} · ${result.unit}`).join(' / ')}
      </span>
      {!cloud && new Set(poses.map(({ poses: result }) => result.frame)).size > 1 && (
        <select
          aria-label="工件场景坐标系"
          value={confirmedFrame || poses[0]!.poses.frame}
          onChange={(event) => setConfirmedFrame(event.target.value)}
        >
          {[...new Set(poses.map(({ poses: result }) => result.frame))].map((frame) => (
            <option key={frame} value={frame}>
              {frame}
            </option>
          ))}
        </select>
      )}
      <select
        aria-label="工件身份"
        value={posePick}
        onChange={(event) => setPosePick(event.target.value)}
      >
        <option value="">全部工件</option>
        {poses.flatMap(({ output, poses: result }) =>
          result.items.map((item) => (
            <option key={`${output.port}:${item.id}`} value={item.id}>
              {item.name || item.id} · {item.id}
            </option>
          )),
        )}
      </select>
      <label>
        <input
          type="checkbox"
          checked={poseAxes}
          onChange={(event) => setPoseAxes(event.target.checked)}
        />
        位姿轴
      </label>
      <label>
        <input
          type="checkbox"
          checked={poseSolid}
          onChange={(event) => setPoseSolid(event.target.checked)}
        />
        尺寸实体
      </label>
      <label>
        <input
          type="checkbox"
          checked={poseLabels}
          onChange={(event) => setPoseLabels(event.target.checked)}
        />
        标签（最多 256）
      </label>
      {cloud && !poseCloudFrame(overlayShapes, cloud) && (
        <label title="点云不自带坐标系；仅在确认坐标已对齐时选择">
          点云坐标系
          <select
            aria-label="确认点云坐标系"
            value={confirmedFrame}
            onChange={(event) => setConfirmedFrame(event.target.value)}
          >
            <option value="">未确认，不叠加工件</option>
            {[...new Set(poses.map(({ poses: result }) => result.frame))].map((frame) => (
              <option key={frame} value={frame}>
                {frame}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
