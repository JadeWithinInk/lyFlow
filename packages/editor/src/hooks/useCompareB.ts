import { useEffect, useMemo } from 'react';

import { diffSides, type CompareSide } from '../lib/compareDiff';
import { fullId, type SubPath } from '../lib/subgraph';
import { compareContentFor, type ViewerContent } from '../lib/viewRule';
import { useCompareStore, type CompareSlot, type CompareSnapshot } from '../store/compare';
import { useUiStore } from '../store/ui';
import type { GraphDoc } from '../types/graph';
import { useLatest } from './useLatest';
import { useViewerSource, type ViewerSource } from './useViewerSource';

/** 对比里出错的那一侧不画它的输入：并排时那一栏整个盖着「出错」，画了也看不见，还会算进两栏的取景与差异表。 */
export function withoutFailedInput(src: ViewerSource): ViewerSource {
  return src.display.failed
    ? { ...src, display: { ...src.display, cloud: null, base: null, failed: false } }
    : src;
}

/** 这一侧此刻显示着的结果冻成快照；还没有结果（在取、没跑、出错……）返回 null。
 *  判据与 Edge Peek 的锁定条件相同：状态文字为空且不在取数。 */
function snapshotOf(src: ViewerSource, label: string, maxPoints: number): CompareSnapshot | null {
  const d = src.display;
  if (src.loading || d.status !== null || !d.runId || !d.nodeId) return null;
  return {
    runId: d.runId,
    preview: d.preview,
    label,
    content: src.content,
    outputs: src.outputs,
    cloud: d.cloud,
    cloudPort: d.port,
    base: d.base,
    maxPoints,
  };
}

function sideOf(display: ViewerSource['display'], outputs: ViewerSource['outputs']): CompareSide {
  return {
    outputs,
    cloud: display.cloud,
    cloudPort: display.port,
    preview: display.preview,
  };
}

/** 栏标题：节点标题优先，其次算子 label（与「底图：xxx」同一条规则）。 */
function nodeLabel(src: ViewerSource, fallback: string | null): string {
  return src.node?.ui?.title ?? src.op?.label ?? src.node?.id ?? fallback ?? '';
}

export function useCompareB({
  compareOn,
  source,
  content,
  activeId,
  path,
  maxPoints,
  doc,
}: {
  compareOn: boolean;
  source: ViewerSource;
  content: ViewerContent;
  activeId: string | null;
  path: SubPath;
  maxPoints: number;
  doc: GraphDoc;
}) {
  const display = source.display;
  // -- 对比（交互清单 #35）：A 就是上面那个（跟随选中 / 钉住），B 是一个显式的槽 ---------------
  const compareB = useCompareStore((s) => s.b);
  const frozenB = useCompareStore((s) => s.snapshot);
  const portPickB = useUiStore((s) =>
    compareOn && compareB
      ? (s.viewerPortPick.get(fullId(compareB.path, compareB.nodeId)) ?? null)
      : null,
  );
  const sourceB = withoutFailedInput(
    useViewerSource({
      slot: compareOn ? compareB : null,
      idleText: '',
      maxPoints,
      pick: null,
      portPick: portPickB,
      frozen: compareOn ? frozenB : null,
    }),
  );
  const cloudB = compareOn ? sourceB.display.cloud : null;
  // 一侧可画就两栏都是点云场景；两侧都只有值才换成两张值表格（§1.6）
  const stageContent = compareOn ? compareContentFor(content, sourceB.content) : content;
  const labelA = nodeLabel(source, activeId);
  const labelB = compareOn ? nodeLabel(sourceB, compareB?.nodeId ?? null) : '';
  // source / sourceB 每次渲染都是新对象；差异只随这四样变
  const diff = useMemo(
    () =>
      compareOn
        ? diffSides(
            sideOf(source.display, source.outputs),
            sideOf(sourceB.display, sourceB.outputs),
          )
        : null,
    [compareOn, source.display, source.outputs, sourceB.display, sourceB.outputs],
  );
  const canFreezeB = compareOn && !frozenB && snapshotOf(sourceB, labelB, maxPoints) !== null;
  const freezeB = () => {
    const snap = snapshotOf(sourceB, labelB, maxPoints);
    if (snap) useCompareStore.getState().freeze(snap);
  };
  // 进入对比时顺手冻住 B（C2）：store 的 toggle 调这里，拿 A 此刻显示着的结果
  const captureRef = useLatest((slot: CompareSlot): CompareSnapshot | null =>
    slot.path === path && slot.nodeId === display.nodeId
      ? snapshotOf(source, labelA, maxPoints)
      : null,
  );
  useEffect(() => {
    useCompareStore.getState().setCapture((slot) => captureRef.current(slot));
    return () => useCompareStore.getState().setCapture(null);
  }, [captureRef]);
  // B 的节点被删（撤销也算）就退出对比
  useEffect(() => {
    useCompareStore.getState().prune(doc);
  }, [doc]);

  const overlayShapesB = useMemo(
    () => (compareOn ? (sourceB.outputs ?? []).filter((o) => o.value !== undefined) : []),
    [compareOn, sourceB.outputs],
  );

  return {
    compareB,
    frozenB,
    sourceB,
    cloudB,
    stageContent,
    labelA,
    labelB,
    diff,
    canFreezeB,
    freezeB,
    overlayShapesB,
  };
}
