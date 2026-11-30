import { useMemo, useState } from 'react';

import { dataRangeOf, type ShadingMode } from '../lib/cloudScene';
import {
  rangeDigits,
  rangeFor,
  roundTo,
  withRangeAuto,
  withRangeEnd,
  type ManualRanges,
} from '../lib/viewPrefs';
import type { CloudPayload } from '../types/execution';

export function useViewerShading(
  shading: ShadingMode,
  compareOn: boolean,
  cloud: CloudPayload | null,
  cloudB: CloudPayload | null,
) {
  // 手动着色范围按着色模式各记一份：强度下填的 0–255 不该搬到高度上（不落盘：跟数据强相关）
  const [manualRanges, setManualRanges] = useState<ManualRanges>({});

  // 对比时按两侧都有才算有（C5）：A 有强度 B 没有，两栏都退到高度 —— 同一个值涂同一种颜色
  const drawn = compareOn ? [cloud, cloudB].filter((c) => c && c.pointCount > 0) : [cloud];
  const allHave = (channel: 'intensity' | 'normals' | 'rgb') =>
    drawn.length > 0 && drawn.every((c) => c?.[channel] != null);
  const hasIntensity = allHave('intensity');
  const hasNormals = allHave('normals');
  const hasRgb = allHave('rgb');
  // 选了「强度」但这片云没有强度通道时实际走别的着色，那就让下拉框也显示实际那一种 ——
  // 下拉框写着强度、画面却是高度，用户只会以为强度数据本身有问题。没有强度但自带颜色的
  // （模型分割的类别色、PCD 里的 rgb）先退到 RGB：那本来就是给人看的颜色
  const effectiveShading: ShadingMode =
    shading === 'intensity' && !hasIntensity
      ? hasRgb
        ? 'rgb'
        : 'height'
      : (shading === 'normal' && !hasNormals) || (shading === 'rgb' && !hasRgb)
        ? 'height'
        : shading;
  const isFlat = effectiveShading === 'flat';
  const isRgbShading = effectiveShading === 'rgb';
  // 色带与范围只对「标量 → 颜色」的着色有意义
  const noRamp = isFlat || isRgbShading;

  // 「自动」范围：对比时取两侧的并集（C5）
  const dataRange = useMemo<[number, number]>(() => {
    const a = dataRangeOf(cloud, effectiveShading);
    if (!cloudB || cloudB.pointCount === 0) return a;
    const b = dataRangeOf(cloudB, effectiveShading);
    if (!cloud || cloud.pointCount === 0) return b;
    return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
  }, [cloud, cloudB, effectiveShading]);
  const { range: shownRange, auto: rangeAuto } = rangeFor(
    manualRanges,
    effectiveShading,
    dataRange,
  );
  const [lo, hi] = shownRange;
  const rangeDigitsNow = rangeDigits(lo, hi);

  const setRangeEnd = (end: 0 | 1, raw: string) => {
    const v = Number(raw);
    if (!Number.isFinite(v)) return;
    // 另一个界取框里看得到的那个数（自动时显示的是取整过的）：填完一个界，另一个框里的数不该跟着跳
    const shown: [number, number] = rangeAuto
      ? [roundTo(lo, rangeDigitsNow), roundTo(hi, rangeDigitsNow)]
      : [lo, hi];
    setManualRanges((m) => withRangeEnd(m, effectiveShading, end, v, shown));
  };
  const resetRange = () => setManualRanges((m) => withRangeAuto(m, effectiveShading));

  return {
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
    resetRange,
  };
}

export type ViewerShading = ReturnType<typeof useViewerShading>;
