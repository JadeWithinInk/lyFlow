import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';

import type { CameraMode, Scene } from '../lib/cloudScene';
import { errorMessage } from '../lib/errors';
import { withBoundValues } from '../lib/graphParams';
import { effectiveParams } from '../lib/params';
import { fetchCloudPayload } from '../lib/profileFetch';
import {
  copyFrameWrites,
  pickFrame,
  roiFramesOf,
  resolveBackdropInputs,
  roiBackdropPoints,
  ROI_COLORS,
  type RoiBackdropSource,
} from '../lib/roiFrames';
import { disposeOverlay } from '../lib/shapes2d';
import type { SubPath } from '../lib/subgraph';
import type { ViewerContent } from '../lib/viewRule';
import { transport } from '../transport';
import { useExecutionStore } from '../store/execution';
import { useGraphStore } from '../store/graph';
import { useManifestStore } from '../store/manifest';
import { useGraphParamOverrides } from '../store/recipe';
import { useUiStore } from '../store/ui';
import { decodeCloud, type CloudPayload } from '../types/execution';
import type { GraphDoc, GraphNode } from '../types/graph';
import type { OperatorDesc } from '../types/manifest';
import type { RoiItem } from '../components/RoiLayer';

// ------------------------------------------------------------ 2D 拖框（L15）

const NO_BACKDROP = { key: '', bounds: null, count: 0, error: null };

/** 没填过的框画在哪：底图（或数据云）的包围盒里一字排开，拖一下就落成真值。 */
function placeholderOf(
  i: number,
  n: number,
  bounds: ArrayLike<number> | null,
): [number, number, number, number] {
  if (!bounds) {
    const s = 0.005;
    const cx = (i - (n - 1) / 2) * s * 2.5;
    return [cx - s / 2, -s / 2, cx + s / 2, s / 2];
  }
  const w = bounds[3]! - bounds[0]!;
  const h = bounds[4]! - bounds[1]!;
  const cx = bounds[0]! + (w * (i + 0.5)) / n;
  const cy = (bounds[1]! + bounds[4]!) / 2;
  const hw = w / (n * 4);
  const hh = Math.max(h * 0.25, hw);
  return [cx - hw, cy - hh, cx + hw, cy + hh];
}

/** 这个底图键取不到底图：没有底图，或者底图是文件而宿主读不了点云文件。 */
function noBackdropFor(key: string): boolean {
  if (!key) return true;
  const spec = JSON.parse(key) as { files?: string[] };
  return spec.files !== undefined && typeof transport.loadCloudFile !== 'function';
}

export function useViewerRoi({
  sceneRef,
  pointSizeRef,
  doc,
  path,
  activeId,
  activeNode,
  activeOp,
  compareOn,
  content,
  cameraMode,
  cloud,
}: {
  sceneRef: { current: Scene | null };
  pointSizeRef: { readonly current: number };
  doc: GraphDoc;
  path: SubPath;
  activeId: string | null;
  activeNode: GraphNode | undefined;
  activeOp: OperatorDesc | undefined;
  compareOn: boolean;
  content: ViewerContent;
  cameraMode: CameraMode;
  cloud: CloudPayload | null;
}) {
  // 底图取自输入端口时同样按节点表反映的那一次运行取（见 store/execution 的 resultRunId）
  const runId = useExecutionStore((s) => s.resultRunId);
  const runStatus = useExecutionStore((s) => s.runStatus);
  const backdropBundles = useManifestStore((s) => s.bundle?.bundles);
  const graphPath = useGraphStore((s) => s.filePath);
  // 2D 拖框（m8-plan L15）：选中节点带 roi 语义标记的参数按底图分组；一次只画选中的那一组
  // （L20：locate_template 的一个模板槽），切换条列出全部组
  // 框的位置按有效值画（param-recipe P1.4）：被图参数绑定的 roi 参数取图参数的值，
  // 拖动写回照旧走 setParam —— 它在 store 里自己路由到图参数
  const overrides = useGraphParamOverrides();
  const roiNode = useMemo(
    () =>
      activeNode && activeOp
        ? withBoundValues(
            doc,
            path,
            activeNode,
            activeOp.params.map((p) => p.name),
            overrides,
          )
        : activeNode,
    [doc, path, activeNode, activeOp, overrides],
  );
  const roiFrames = useMemo(() => roiFramesOf(activeOp, roiNode), [activeOp, roiNode]);
  const selectedFrame = useUiStore((s) => (activeId ? s.roiFrame[activeId] : undefined));
  const roi = useMemo(() => pickFrame(roiFrames, selectedFrame), [roiFrames, selectedFrame]);
  // 底图的点（米，xyz 三个一组）：拖 2D 框时数框里有几个点
  const backdropXyz = useRef<Float32Array | null>(null);
  const [backdrop, setBackdrop] = useState<{
    key: string;
    bounds: Float32Array | null;
    count: number;
    error: string | null;
  }>(NO_BACKDROP);
  // 底图（L15）两种来源：roiBackdrop 指的文件，经宿主读；或者输入端口，沿边取上游那一次运行的结果
  // （gap.align_template 的模板是输入端口不是文件）。端口那种要带上 runId 与运行状态：跑完了要重取
  const portSources = useMemo(() => {
    if (!roi || roi.inputs.length === 0 || !activeNode || !activeOp) return null;
    return resolveBackdropInputs(
      doc,
      path,
      activeNode,
      activeOp,
      roi.inputs,
      backdropBundles ?? [],
    );
  }, [roi, activeNode, activeOp, doc, path, backdropBundles]);
  // 对比模式下没有拖框，也就不要底图（C8）
  const backdropKey = compareOn
    ? ''
    : roi && roi.files.length > 0
      ? JSON.stringify({ files: roi.files, graphPath })
      : roi && portSources
        ? JSON.stringify({
            ports: portSources.sources,
            error: portSources.error,
            inputs: roi.inputs,
            runId: runId ?? null,
            runStatus,
          })
        : '';
  // 换到取不到底图的键时在渲染里就清掉，不先显示上一张底图的点数、范围和错误。
  // 换到能取的键时照旧留着上一张的，等新的取回来再换
  const [backdropFor, setBackdropFor] = useState(backdropKey);
  if (backdropFor !== backdropKey) {
    setBackdropFor(backdropKey);
    if (noBackdropFor(backdropKey)) setBackdrop(NO_BACKDROP);
  }

  // -- 拖框的底图（L15）：roiBackdrop 指的文件（例如槽 1 的左右模板）不属于任何一次运行 ——
  // 框没填好时 locate_template 过不了校验，根本不会跑，底图却必须先看得见。指的是输入端口时
  // （align_template），底图就是上游那一次运行的结果，没跑过要说清楚。
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    disposeOverlay(scene.backdrop);
    backdropXyz.current = null;
    if (noBackdropFor(backdropKey)) return;
    const spec = JSON.parse(backdropKey) as {
      files?: string[];
      graphPath?: string | null;
      ports?: (RoiBackdropSource | null)[];
      error?: string | null;
      inputs?: string[];
      runId?: string | null;
    };
    const load = (): Promise<CloudPayload[]> => {
      if (spec.error) return Promise.reject(new Error(spec.error));
      if (spec.files) {
        return Promise.all(
          spec.files.map((f) =>
            transport.loadCloudFile!(f, spec.graphPath ?? null, 200_000).then(decodeCloud),
          ),
        );
      }
      const inputs = spec.inputs ?? [];
      const unwired = inputs.filter((_, i) => !spec.ports?.[i]);
      if (unwired.length > 0) {
        return Promise.reject(new Error(`底图取自输入 ${unwired.join(' / ')} 的上游，但它没接上`));
      }
      if (!spec.runId) {
        return Promise.reject(
          new Error(`先运行一次：底图取自输入 ${inputs.join(' / ')} 上游的结果`),
        );
      }
      return Promise.all(
        (spec.ports ?? []).map((src) =>
          fetchCloudPayload(transport, src!.type, spec.runId!, src!.nodeId, src!.port, 200_000),
        ),
      );
    };
    let cancelled = false;
    void (async () => {
      try {
        const payloads = await load();
        if (cancelled) return;
        // 几片拼成一片；NaN 槽不画（包围盒会被它毒成 NaN）
        const xyz: number[] = [];
        for (const p of payloads) {
          const points = roiBackdropPoints(p);
          for (const point of points) xyz.push(point);
        }
        const geometry = new THREE.BufferGeometry();
        const flat = new Float32Array(xyz);
        backdropXyz.current = flat;
        geometry.setAttribute('position', new THREE.BufferAttribute(flat, 3));
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        const material = new THREE.PointsMaterial({
          size: pointSizeRef.current + 0.6,
          sizeAttenuation: false,
          color: 0xd1d5db,
          transparent: true,
          opacity: 0.85,
        });
        const points = new THREE.Points(geometry, material);
        points.renderOrder = 5;
        scene.backdrop.add(points);
        const bb = geometry.boundingBox;
        setBackdrop({
          key: backdropKey,
          bounds:
            xyz.length > 0 && bb
              ? new Float32Array([bb.min.x, bb.min.y, 0, bb.max.x, bb.max.y, 0])
              : null,
          count: xyz.length / 3,
          error: null,
        });
      } catch (e) {
        if (cancelled) return;
        setBackdrop({
          key: backdropKey,
          bounds: null,
          count: 0,
          error: errorMessage(e),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [backdropKey, sceneRef, pointSizeRef]);

  const roiItems = useMemo<RoiItem[]>(() => {
    if (!roi || !activeOp || !roiNode) return [];
    const eff = effectiveParams(activeOp, roiNode);
    const bounds =
      backdrop.bounds ??
      (roi.files.length === 0 && roi.inputs.length === 0 && cloud && cloud.pointCount > 0
        ? cloud.bounds
        : null);
    const n = roi.params.length;
    return roi.params.map((param, i) => {
      const raw = eff[param.name];
      const value = Array.isArray(raw) && raw.length === 4 ? raw.map(Number) : [0, 0, 0, 0];
      return {
        param: param.name,
        label: param.label ?? param.name,
        // 颜色按组内位置取：每个槽的 datum 都是同一种颜色，切槽时不换色
        color: ROI_COLORS[i % ROI_COLORS.length]!,
        value: [value[0]!, value[1]!, value[2]!, value[3]!],
        scale: param.unit === 'mm' ? 0.001 : 1,
        placeholder: placeholderOf(i, n, bounds),
      };
    });
  }, [roi, activeOp, roiNode, backdrop.bounds, cloud]);
  const roiEditing =
    !compareOn &&
    content === 'cloud' &&
    cameraMode === '2d' &&
    roiItems.length > 0 &&
    activeNode !== undefined;
  // 切换条只给带底图的组（有名字的）；数据坐标系那一组只有一组，不需要切
  const roiTabs = roiEditing && roiFrames.some((f) => f.label) ? roiFrames : [];

  /** 把当前这组框原样写进其它启用的组（L20「复制到其它槽」），整个算一条撤销。 */
  const copyFrameToOthers = () => {
    if (!roi || !activeOp || !activeNode || !roiNode) return;
    const writes = copyFrameWrites(activeOp, roiNode, roi, roiFrames);
    if (writes.length === 0) return;
    const g = useGraphStore.getState();
    g.begin();
    for (const w of writes) useGraphStore.getState().setParam(activeNode.id, w.param, w.value);
    useGraphStore.getState().commit(`把${roi.label || '当前'}的框复制到其它槽`);
  };

  return {
    roiNode,
    roi,
    backdrop,
    backdropKey,
    backdropXyz,
    roiItems,
    roiEditing,
    roiTabs,
    copyFrameToOthers,
  };
}

export type ViewerRoi = ReturnType<typeof useViewerRoi>;
