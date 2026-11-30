import type { ViewerShading } from '../hooks/useViewerShading';
import type { ShadingMode } from '../lib/cloudScene';
import type { RampName } from '../lib/ramps';
import { roundTo, withRangeAuto, type ViewerPrefs } from '../lib/viewPrefs';

export function ViewerShadingBar({
  shading,
  ramp,
  view,
  setPrefs,
}: {
  shading: ShadingMode;
  ramp: RampName;
  view: ViewerShading;
  setPrefs: (partial: Partial<ViewerPrefs>) => void;
}) {
  const {
    effectiveShading,
    hasIntensity,
    hasNormals,
    hasRgb,
    noRamp,
    lo,
    hi,
    rangeAuto,
    rangeDigitsNow,
    setRangeEnd,
    setManualRanges,
  } = view;
  return (
    <>
      <span className="viewer__label">着色</span>
      <select
        className="viewer__select"
        data-testid="viewer-shading"
        value={effectiveShading}
        onChange={(e) => setPrefs({ shading: e.target.value as ShadingMode })}
        title={
          shading === effectiveShading ? '着色方式' : '这片点云没有该通道，已换成它实际有的着色'
        }
      >
        <option value="intensity" disabled={!hasIntensity}>
          强度{hasIntensity ? '' : '（无）'}
        </option>
        <option value="height">高度</option>
        <option value="normal" disabled={!hasNormals} title="需要点云带法线通道">
          法线{hasNormals ? '' : '（无）'}
        </option>
        <option
          value="rgb"
          disabled={!hasRgb}
          title="点云自带的颜色（PCD 的 rgb、模型分割的类别色）"
        >
          RGB{hasRgb ? '' : '（无）'}
        </option>
        <option value="flat">单色</option>
      </select>
      <select
        className="viewer__select"
        data-testid="viewer-ramp"
        value={ramp}
        onChange={(e) => setPrefs({ ramp: e.target.value as RampName })}
        disabled={noRamp}
        title="色带"
      >
        <option value="viridis">viridis</option>
        <option value="gray">灰度</option>
        <option value="jet">蓝→红</option>
      </select>
      <input
        className="viewer__num"
        data-testid="viewer-range-min"
        type="number"
        step="any"
        value={rangeAuto ? roundTo(lo, rangeDigitsNow) : lo}
        onChange={(e) => setRangeEnd(0, e.target.value)}
        disabled={noRamp}
        title="着色范围下限"
      />
      <input
        className="viewer__num"
        data-testid="viewer-range-max"
        type="number"
        step="any"
        value={rangeAuto ? roundTo(hi, rangeDigitsNow) : hi}
        onChange={(e) => setRangeEnd(1, e.target.value)}
        disabled={noRamp}
        title="着色范围上限"
      />
      <button
        type="button"
        className="viewer__btn"
        data-testid="viewer-range-auto"
        onClick={() => setManualRanges((m) => withRangeAuto(m, effectiveShading))}
        disabled={noRamp || rangeAuto}
        title="范围回到数据实际的最小/最大"
      >
        自动
      </button>
    </>
  );
}
