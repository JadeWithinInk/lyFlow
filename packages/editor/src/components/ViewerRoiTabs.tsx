import type { ViewerRoi } from '../hooks/useViewerRoi';
import { useUiStore } from '../store/ui';

export function ViewerRoiTabs({
  roiTabs,
  roi,
  activeNode,
  copyFrameToOthers,
}: {
  roiTabs: ViewerRoi['roiTabs'];
  roi: NonNullable<ViewerRoi['roi']>;
  activeNode: { id: string };
  copyFrameToOthers: () => void;
}) {
  const setRoiFrame = useUiStore((s) => s.setRoiFrame);
  return (
    <div className="viewer__bar viewer__bar--roi" data-testid="roi-frames" role="tablist">
      {roiTabs.map((f) => (
        <button
          key={f.key}
          type="button"
          role="tab"
          className={`viewer__tab${f.key === roi.key ? ' is-active' : ''}`}
          data-testid="roi-frame-tab"
          data-frame={f.key}
          data-active={f.key === roi.key ? '1' : '0'}
          aria-selected={f.key === roi.key}
          onClick={() => setRoiFrame(activeNode.id, f.key)}
          title={`只显示${f.label}的模板与它的 ${f.params.length} 个框`}
        >
          {f.label}
        </button>
      ))}
      <span className="viewer__spacer" />
      <button
        type="button"
        className="viewer__btn"
        data-testid="roi-copy-frame"
        disabled={roiTabs.length < 2}
        onClick={copyFrameToOthers}
        title={`把${roi.label}的 ${roi.params.length} 个框原样复制到其它启用的槽（按角色一一对应）`}
      >
        复制到其它槽
      </button>
    </div>
  );
}
