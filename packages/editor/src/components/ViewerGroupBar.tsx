import type { useCloudGroups } from '../hooks/useCloudGroups';
import type { CloudPayload } from '../types/execution';

export function ViewerGroupBar({
  groups,
  cloud,
}: {
  groups: ReturnType<typeof useCloudGroups>;
  cloud: CloudPayload | null;
}) {
  return (
    <div className="lyflow-viewer__bar" data-testid="viewer-group-controls">
      <select
        aria-label="点云分组来源"
        value={groups.pick}
        onChange={(event) => groups.setPick(event.target.value)}
      >
        <option value="">原始着色</option>
        {groups.groupOutputs.map((output) => (
          <option key={`${output.nodeId}:${output.port}`} value={`${output.nodeId}:${output.port}`}>
            {output.nodeId}.{output.port}
          </option>
        ))}
      </select>
      {groups.indexOutputs.length > 1 && (
        <select
          aria-label="分组索引端口"
          value={groups.indicesPick}
          onChange={(event) => groups.setIndicesPick(event.target.value)}
        >
          <option value="">选择配套 Indices</option>
          {groups.indexOutputs.map((output) => (
            <option key={output.port} value={output.port}>
              {output.port}
            </option>
          ))}
        </select>
      )}
      {groups.preview && (
        <>
          <span>{groups.preview.frame} · m</span>
          <select
            aria-label="点云组身份"
            value={groups.selectedId}
            onChange={(event) => groups.setSelectedId(event.target.value)}
          >
            <option value="">全部组</option>
            {groups.preview.groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.id} · {group.count} 点
              </option>
            ))}
          </select>
          <span>
            显示 {cloud?.pointCount ?? 0} / 原云 {groups.preview.totalPoints} 点 · 按 ID 着色
          </span>
        </>
      )}
      {groups.error && <span role="alert">{groups.error}</span>}
    </div>
  );
}
