// 3D 点云预览（交互清单 P1 #30）。three.js 随包打、**不走 CDN**：桌面应用断网也得能用。
// 点云走二进制 IPC，`decodeCloud` 给的 Float32Array 是缓冲上的**视图**，全程零拷贝（ADR-0006）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  applyViewPreset,
  boundsAttr,
  fitToBounds,
  overlayBoundsOf,
  round3,
  unionBounds,
  type CameraMode,
  type Scene,
  type SplitMode,
} from '../lib/cloudScene';
import { rememberRoiBounds } from '../lib/roiThumbs';
import { countInRect, extentText } from '../lib/pick';
import { fullId, levelOf } from '../lib/subgraph';
import { gridSpec, sameFrame } from '../lib/viewFit';
import { exportCanvasPng } from '../lib/exportPng';
import { profileCanvas } from '../lib/sceneExport';
import { MAX_POINTS_CHOICES } from '../lib/viewPrefs';
import { useCompareStore } from '../store/compare';
import { useExecutionStore } from '../store/execution';
import { useGraphStore } from '../store/graph';
import { useUiStore } from '../store/ui';
import { CompareDiff } from './CompareDiff';
import { CompareStage } from './CompareStage';
import { ImagePane } from './ImagePane';
import { StaleBadge, ViewerStatus } from './ViewerStatus';
import { keyHint } from '../lib/keymap';
import { MeasureReadout } from './MeasureReadout';
import { RoiLayer } from './RoiLayer';
import { ValuePane } from './ValuePane';
import { ViewerGroupBar } from './ViewerGroupBar';
import { ViewerPoseBar } from './ViewerPoseBar';
import { ViewerRoiTabs } from './ViewerRoiTabs';
import { ViewerShadingBar } from './ViewerShadingBar';
import { useFocusOnDoubleClick } from '../hooks/useFocusOnDoubleClick';
import { measureAttrs, useMeasure } from '../hooks/useMeasure';
import { useViewerSource } from '../hooks/useViewerSource';
import { useCloudGroups } from '../hooks/useCloudGroups';
import { snapshotOf, useCompareB, withoutFailedInput } from '../hooks/useCompareB';
import { useScenePoints } from '../hooks/useScenePoints';
import { useShapeOverlays } from '../hooks/useShapeOverlays';
import { useViewerPoses } from '../hooks/useViewerPoses';
import { useViewerRoi } from '../hooks/useViewerRoi';
import { useViewerScene } from '../hooks/useViewerScene';
import { useViewerShading } from '../hooks/useViewerShading';
import '../styles.viewer.css';
import type { ViewPreset } from '../lib/viewFit';
import { ViewPresetButtons, useViewPresetEvents } from './ViewPresetButtons';

export function Viewer3D({
  onRunToNode,
}: { onRunToNode?: ((nodeId: string) => void) | undefined } = {}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<Scene | null>(null);

  // 着色、色带、点大小、显示点数在 ui store（落 localStorage，重启后还是上次的，lib/viewPrefs）
  const { shading, ramp, pointSize, maxPoints } = useUiStore((s) => s.viewerPrefs);
  const setPrefs = useUiStore((s) => s.setViewerPrefs);
  // 相机模式在 ui store：参数面板的 ROI 行「进入拖框」要能把它切到 2D（param-recipe P2.7）
  const cameraMode = useUiStore((s) => s.viewerMode);
  const setCameraMode = useUiStore((s) => s.setViewerMode);
  // 只读地暴露给验收脚本：底图云与叠画几何各自的包围盒，用来断言两者在同一个平面上。
  const [overlayBounds, setOverlayBounds] = useState<Float32Array | null>(null);

  const selected = useUiStore((s) => s.selectedNodes);
  const path = useUiStore((s) => s.path);
  const storedPin = useUiStore((s) => s.pinnedNode);
  const viewerMax = useUiStore((s) => s.viewerMaximized);
  const viewerRoot = useRef<HTMLDivElement>(null);
  // 标准视角：按钮与「鼠标在预览上按 1–4」两路都走这里。对比时两栏共用一台相机，一起转
  const pickPreset = useCallback((view: ViewPreset) => {
    const scene = sceneRef.current;
    return scene ? applyViewPreset(scene, view) : false;
  }, []);
  useViewPresetEvents(viewerRoot, pickPreset);
  const setViewerMax = useUiStore((s) => s.setViewerMaximized);
  const setPinnedId = useUiStore((s) => s.setPinnedNode);
  const doc = useGraphStore((s) => s.doc);
  const nodes = useMemo(() => levelOf(doc, path).nodes, [doc, path]);
  // 钉住的节点被删掉（或不在当前这一层）就当没钉：视图不会先停在一个不存在的节点上
  const pinnedId = storedPin && nodes.some((n) => n.id === storedPin) ? storedPin : null;
  const isPreview = useExecutionStore((s) => s.preview);
  const previewMaxPoints = useUiStore((s) => s.previewMaxPoints);

  const selectedId = selected.size === 1 ? [...selected][0]! : null;
  // 钉住优先于选中：钉住期间在画布上点别的节点，视图不跟着走（§2.6）。
  const activeId = pinnedId ?? selectedId;
  const activeKey = activeId ? fullId(path, activeId) : null;
  // 手动选的「值 / 点云」只对当时那个节点有效，换节点就回到自动
  const contentPick = useUiStore((s) => s.viewerContentPick);
  const setContentPick = useUiStore((s) => s.setViewerContentPick);
  const slotA = useMemo(() => (activeId ? { path, nodeId: activeId } : null), [path, activeId]);
  const portPick = useUiStore((s) =>
    activeKey ? (s.viewerPortPick.get(activeKey) ?? null) : null,
  );
  const setPortPick = useUiStore((s) => s.setViewerPortPick);
  const compareOn = useCompareStore((s) => s.on);
  // 取数（hooks/useViewerSource）：状态、输出统计、显示点云还是值、取云或借上游的底图
  const sourceA = useViewerSource({
    slot: slotA,
    idleText: selected.size > 1 ? '选中了多个节点' : '选中一个节点查看它的输出',
    maxPoints,
    pick: contentPick && contentPick.nodeId === activeKey ? contentPick.content : null,
    portPick,
    frozen: null,
  });
  const source = compareOn ? withoutFailedInput(sourceA) : sourceA;
  const {
    display,
    loading,
    node: activeNode,
    op: activeOp,
    outputs: activeOutputs,
    autoContent,
  } = source;
  // 20：出错节点画的是它的输入（failed 只在取到云时才置）：哪怕节点自己只输出值，栏与工具也按点云场景给
  const content = display.failed ? 'cloud' : source.content;
  const groups = useCloudGroups(
    display.runId,
    display.cloud,
    maxPoints,
    !compareOn && content === 'cloud',
  );
  const cloud = groups.cloud;
  // -- 2D 几何叠画（G7）：整组重建，线与端口同色 -----------------------------
  const overlayShapes = useMemo(
    () => (activeOutputs ?? []).filter((o) => o.value !== undefined),
    [activeOutputs],
  );
  const pose = useViewerPoses(activeOutputs, overlayShapes, cloud, activeKey, display.runId);
  const { poses, poseOptions, overlayCount } = pose;
  const extent = cloud && cloud.pointCount > 0 ? extentText(cloud.bounds) : null;

  const {
    compareB,
    frozenB,
    sourceB,
    cloudB,
    stageContent,
    labelA,
    labelB,
    diff,
    canFreezeB,
    overlayShapesB,
  } = useCompareB({ compareOn, source, content, activeId, path, maxPoints, doc });
  // 参数面板的 ROI 缩略图拿这片云的范围当底图（param-recipe P2.7）
  useEffect(() => {
    // 出错节点画的是它的输入，不是它自己的结果：不记
    if (display.nodeId && cloud && cloud.pointCount > 0 && !display.failed) {
      rememberRoiBounds(fullId(useUiStore.getState().path, display.nodeId), cloud.bounds);
    }
  }, [display.nodeId, display.failed, cloud]);
  // 离开那个节点就忘掉手动选的：换走再回来也回到自动，而不是悄悄停在上次选的值表格上
  useEffect(() => {
    if (contentPick && contentPick.nodeId !== activeKey) setContentPick(null);
  }, [activeKey, contentPick, setContentPick]);
  const shadingView = useViewerShading(shading, compareOn, cloud, cloudB);
  const { effectiveShading, lo, hi } = shadingView;

  const pinnedLabel = useMemo(() => {
    if (!pinnedId) return '';
    return nodes.find((n) => n.id === pinnedId)?.ui?.title ?? pinnedId;
  }, [pinnedId, nodes]);

  // 钉住的节点被删掉就自动松开，否则视图会一直停在一个不存在的节点上。
  useEffect(() => {
    if (storedPin && !pinnedId) setPinnedId(null);
  }, [storedPin, pinnedId, setPinnedId]);

  const { sceneHost, split } = useViewerScene(hostRef, sceneRef, compareOn);

  const pointSizeRef = useScenePoints(sceneRef, {
    cloud,
    cloudB,
    pointSize,
    effectiveShading,
    ramp,
    lo,
    hi,
    preview: groups.preview,
  });

  useShapeOverlays(sceneRef, overlayShapes, cloud, poseOptions, overlayShapesB, cloudB);

  const {
    roiNode,
    roi,
    backdrop,
    backdropKey,
    backdropXyz,
    roiItems,
    roiEditing,
    roiTabs,
    copyFrameToOthers,
  } = useViewerRoi({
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
  });

  // -- 测量（docs/measure-plan.md）：单击选点、两点测距；逻辑在 hooks/useMeasure，与连线查看器共用 --
  const measuring = useUiStore((s) => s.viewerMeasuring);
  const setMeasuring = useUiStore((s) => s.setViewerMeasuring);
  // 只在点云场景里、且不在拖框时可用：拖框独占指针（M7）
  const measureOn = measuring && stageContent === 'cloud' && !roiEditing;
  useEffect(() => {
    if (measuring && roiEditing) setMeasuring(false);
  }, [measuring, roiEditing, setMeasuring]);
  const { measure, clear: clearMeasure } = useMeasure(
    sceneHost,
    measureOn,
    [cloud, cloudB],
    `${display.nodeId ?? ''}|${compareB?.nodeId ?? ''}`,
  );
  // 双击一个点：转心挪到它上面（测量、拖框时不接）
  useFocusOnDoubleClick(
    sceneHost,
    [cloud, cloudB],
    measureOn || roiEditing || stageContent !== 'cloud',
  );

  // 换了云或换了几何时看一眼要不要取景：还在同一个坐标系里（sameFrame）就不动相机 —— 调参数重跑、在链上逐个点节点时，
  // 视角连同双击设好的转心都留着。以前每片新云都取景一次，方向写死成斜 45°，正交相机的缩放也回到 1。
  // 第一片云、开关对比、换分栏方向时照旧取景。必须排在上面那个 effect 之后：取景要量的是它刚建好的那一组线。
  const fitted = useRef<{ bounds: Float32Array; compare: boolean; split: SplitMode } | null>(null);
  const [gridText, setGridText] = useState<string | null>(null);
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    setOverlayBounds(overlayBoundsOf(scene.overlay));
    // 对比时按 A ∪ B 取景（§1.3）：同一台相机，两栏里的东西都要装得下
    const bounds = unionBounds(
      [cloud, cloudB],
      scene.overlays[0],
      scene.overlays[1],
      scene.backdrop,
    );
    if (!bounds) {
      setGridText(null);
      return;
    }
    const last = fitted.current;
    // 两栏换排法（最大化 / 还原时上下 ↔ 左右）不算：每栏的宽高比跟着 resize 变了，视角与转心留着
    if (last && last.compare === compareOn && sameFrame(last.bounds, bounds)) {
      // 不重新取景：网格跟到这片云下面，格子能不换档就不换
      scene.setGrid(gridSpec(bounds, scene.grid?.cell ?? null));
    } else {
      fitToBounds(scene, bounds);
      fitted.current = { bounds, compare: compareOn, split };
    }
    setGridText(scene.grid?.text ?? null);
  }, [cloud, cloudB, overlayShapes, overlayShapesB, backdrop.bounds, compareOn, split]);

  // 相机模式（G7）。只换 controls 挂的那台相机，场景与几何原封不动。
  useEffect(() => {
    sceneRef.current?.setMode(cameraMode);
  }, [cameraMode]);

  const exportPng = async () => {
    const scene = sceneRef.current;
    if (!scene) return;
    // 读 buffer 前立刻重画一帧：换成 preserveDrawingBuffer 的话每一帧都要多付一次代价。
    scene.renderFrame();
    // 对比时一块画布就是两栏，导出的天然是一张并排图（C4）
    const name = compareOn
      ? `${display.nodeId ?? 'A'}_vs_${compareB?.nodeId ?? 'B'}`
      : (display.nodeId ?? 'view');
    const canvas =
      cameraMode === '2d'
        ? await profileCanvas(
            scene,
            [display.nodeId ?? 'A', compareB?.nodeId ?? 'B'],
            roiEditing ? roiItems : [],
            [
              { runId: display.runId, nodeId: display.nodeId, port: display.port },
              { runId: sourceB.display.runId ?? null, nodeId: compareB?.nodeId ?? null },
            ],
          )
        : scene.renderer.domElement;
    await exportCanvasPng(canvas, name);
  };

  return (
    <div
      ref={viewerRoot}
      className="viewer"
      data-view-presets={stageContent === 'cloud' && cameraMode === '3d' ? '1' : undefined}
      // 验收脚本靠这两个属性判断「视图已经切到这个节点了」，
      // 而不是去猜多久之后 React 会渲染完（scripts/e2e）。
      data-node={display.nodeId ?? ''}
      data-view={
        loading
          ? 'loading'
          : (content === 'value' || content === 'image') && !display.status
            ? content
            : cloud
              ? 'cloud'
              : 'empty'
      }
      data-content={content}
      data-shading={effectiveShading}
      data-pinned={pinnedId ? '1' : '0'}
      data-run={display.runId ?? ''}
      data-busy={display.busy ? '1' : undefined}
      data-preview={isPreview ? '1' : '0'}
      data-camera={cameraMode}
      data-overlay={overlayCount}
      data-base={display.base?.localId ?? ''}
      data-cloud-bounds={boundsAttr(cloud && cloud.pointCount > 0 ? cloud.bounds : null)}
      data-overlay-bounds={boundsAttr(overlayBounds)}
      data-roi-edit={roiEditing ? roiItems.length : 0}
      data-roi-frame={roiEditing && roi ? roi.key : undefined}
      data-backdrop={backdrop.count}
      data-backdrop-bounds={boundsAttr(backdrop.bounds)}
      data-backdrop-error={backdrop.error ?? undefined}
      data-compare={compareOn ? '1' : '0'}
      data-compare-a={compareOn ? (activeKey ?? '') : undefined}
      data-compare-b={compareOn && compareB ? fullId(compareB.path, compareB.nodeId) : undefined}
      data-compare-frozen={compareOn ? (frozenB ? '1' : '0') : undefined}
      data-compare-run-b={compareOn ? (sourceB.display.runId ?? '') : undefined}
      data-split={compareOn ? split : undefined}
      {...measureAttrs(measureOn, measure)}
    >
      <div className="viewer__bar">
        <span className="viewer__title">预览</span>
        {isPreview && (
          <span className="viewer__preview" data-testid="viewer-preview-badge">
            预览 {Math.round(previewMaxPoints / 10000)} 万点
          </span>
        )}
        {display.base && (
          <span
            className="viewer__base"
            data-testid="viewer-base"
            data-node={display.base.localId}
            title={
              display.failed
                ? display.base.direct
                  ? `该节点出错了，画面是它的输入（取自 ${display.base.localId}）：看看是不是数据的问题`
                  : `该节点出错了，它的输入里没有点云，画面是上游最近的一片云（取自 ${display.base.localId}）`
                : `该节点没有点云输出，底图取自上游最近的一片云（${display.base.localId}）`
            }
          >
            {display.failed ? (display.base.direct ? '输入' : '上游') : '底图'}：
            {display.base.label}
          </span>
        )}
        {!compareOn && content === 'cloud' && activeKey && source.cloudPorts.length > 1 && (
          // 多个点云输出（提取下标的 selected / rest……）：选看哪一个。以前固定第一个，rest 怎么都看不到
          <select
            className="viewer__select"
            data-testid="viewer-port"
            // 选过就显示选的那个：没跑过、出错时 display.port 是空的，框不该跳回第一个
            value={
              portPick && source.cloudPorts.includes(portPick)
                ? portPick
                : (display.port ?? source.cloudPorts[0])
            }
            onChange={(e) => setPortPick(activeKey, e.target.value)}
            title="看这个节点的哪个点云输出（按节点记着，换节点再回来还是它）"
          >
            {source.cloudPorts.map((p) => {
              const n = activeOutputs?.find((o) => o.port === p)?.elementCount;
              return (
                <option key={p} value={p}>
                  {p}
                  {n !== undefined ? `（${n.toLocaleString()} 点）` : ''}
                </option>
              );
            })}
          </select>
        )}
        {!compareOn && content === 'cloud' && extent && (
          // 包围盒尺寸：看一眼就知道这片云多大、单位对不对（全量云的，不随显示点数抽样变）
          <span
            className="viewer__extent"
            data-testid="viewer-extent"
            data-size={extent.size.map(round3).join(',')}
            title={`包围盒尺寸${display.base ? `（底图 ${display.base.label}）` : ''}\n${extent.title}`}
          >
            {extent.text}
          </span>
        )}
        {content === 'cloud' && gridText && (
          <span
            className="viewer__grid"
            data-testid="viewer-grid"
            title="网格一格多大（跟着云取 1 / 2 / 5 × 10ⁿ，铺在云的最低处）"
          >
            {gridText}
          </span>
        )}
        {cloud && (
          <span className="viewer__count" title="显示点数 / 总点数">
            {cloud.pointCount.toLocaleString()} / {cloud.totalPoints.toLocaleString()} 点
          </span>
        )}
        {cloud?.profile && (
          <span
            className="viewer__count"
            data-testid="viewer-profile-metadata"
            title={`来源 ${cloud.profile.descriptor.sourceId}；显示坐标为米，保留全部采样槽`}
          >
            {cloud.profile.validCount} 有效 · 源 {cloud.profile.descriptor.unit} ·{' '}
            {cloud.profile.descriptor.plane} · {cloud.profile.descriptor.handedness} ·{' '}
            {cloud.profile.descriptor.sampleOrder} · {cloud.profile.descriptor.frame}
          </span>
        )}
        <span className="viewer__spacer" />
        <select
          className="viewer__select"
          data-testid="viewer-camera"
          value={content === 'value' || content === 'image' ? content : cameraMode}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'value' || v === 'image') {
              if (activeKey) setContentPick({ nodeId: activeKey, content: v });
              return;
            }
            setCameraMode(v as CameraMode);
            if (activeKey && content !== 'cloud')
              setContentPick({ nodeId: activeKey, content: 'cloud' });
          }}
          title="3D 自由视角 / 2D 正交俯视 XY（剖面）/ 图像（图像域的节点）/ 输出值的表格。默认按节点的输入输出类型选，换节点就回到默认"
        >
          <option value="3d">3D</option>
          <option value="2d">2D 剖面</option>
          <option
            value="image"
            disabled={
              !activeKey ||
              !(
                autoContent === 'image' ||
                activeOutputs?.some((output) => output.type === 'Image') ||
                activeOp?.inputs.some((port) => port.type === 'Image') ||
                activeOp?.outputs.some((port) => port.type === 'Image')
              )
            }
          >
            图像
          </option>
          <option value="value" disabled={!activeKey}>
            值
          </option>
        </select>
        {content === 'cloud' && (
          <>
            <select
              className="viewer__select"
              value={maxPoints}
              onChange={(e) => setPrefs({ maxPoints: Number(e.target.value) })}
              title="最多显示多少点（抽样在 C++ 侧做）"
            >
              {MAX_POINTS_CHOICES.map((n) => (
                <option key={n} value={n}>
                  {n >= 1_000_000 ? `${n / 1_000_000}M` : `${n / 1000}K`}
                </option>
              ))}
            </select>
            <input
              className="viewer__size"
              type="range"
              min={0.5}
              max={6}
              step={0.1}
              value={pointSize}
              onChange={(e) => setPrefs({ pointSize: Number(e.target.value) })}
              title="点大小"
            />
            <button
              type="button"
              className="viewer__fit"
              onClick={() => {
                const scene = sceneRef.current;
                const bounds = scene
                  ? unionBounds(
                      [cloud, cloudB],
                      scene.overlays[0],
                      scene.overlays[1],
                      scene.backdrop,
                    )
                  : null;
                if (scene && bounds) {
                  fitToBounds(scene, bounds);
                  fitted.current = { bounds, compare: compareOn, split };
                  setGridText(scene.grid?.text ?? null);
                }
              }}
              disabled={!cloud && overlayCount === 0 && backdrop.count === 0}
              title="缩放到全部（底图云 + 叠画几何）"
            >
              ⤢
            </button>
          </>
        )}
        <button
          type="button"
          className="viewer__fit viewer__max"
          data-testid="viewer-maximize"
          aria-pressed={viewerMax}
          onClick={() => setViewerMax(!viewerMax)}
          title={
            viewerMax
              ? '还原（Esc / Shift+Space）'
              : '最大化预览：画布与两侧面板收起（Shift+Space，Esc 还原）'
          }
        >
          {viewerMax ? '❐' : '□'}
        </button>
      </div>

      <div className="viewer__bar viewer__bar--tools">
        {content === 'cloud' && (
          <ViewerShadingBar shading={shading} ramp={ramp} view={shadingView} setPrefs={setPrefs} />
        )}
        <span className="viewer__spacer" />
        {stageContent === 'cloud' && (
          <ViewPresetButtons
            className="viewer__btn"
            disabled={cameraMode !== '3d'}
            onPick={pickPreset}
          />
        )}
        {pinnedId && (
          <span className="viewer__pinned" title={`已钉住 ${pinnedId}`}>
            📌 {pinnedLabel}
          </span>
        )}
        <button
          type="button"
          className="viewer__btn"
          data-testid="viewer-pin"
          data-pinned={pinnedId ? '1' : '0'}
          onClick={() => setPinnedId(pinnedId ? null : selectedId)}
          disabled={!pinnedId && !selectedId}
          title={`${pinnedId ? '取消钉住，重新跟随选中' : '钉住当前节点，选别的节点也不切换'}（${keyHint('pin')}）`}
        >
          {pinnedId ? '已钉住' : '钉住'}
        </button>
        <button
          type="button"
          className="viewer__btn"
          data-testid="viewer-compare"
          data-on={compareOn ? '1' : '0'}
          onClick={() => useCompareStore.getState().toggle()}
          disabled={!compareOn && !activeId}
          title={
            compareOn
              ? '退出对比（Ctrl+Shift+D）'
              : '与基准对比（Ctrl+Shift+D）：B 冻结在当前结果上，之后改参数重跑只有 A 变'
          }
        >
          {compareOn ? '退出对比' : '对比'}
        </button>
        {stageContent === 'cloud' && (
          <button
            type="button"
            className="viewer__btn"
            data-testid="viewer-measure"
            data-on={measureOn ? '1' : '0'}
            onClick={() => setMeasuring(!measuring)}
            disabled={roiEditing}
            title={
              roiEditing
                ? '拖框时不能测量'
                : measuring
                  ? '关掉测量（M）'
                  : '测量（M）：单击选点看坐标，再点一个量距离；拖动照旧转视角'
            }
          >
            {measureOn ? '测量中' : '测量'}
          </button>
        )}
        {stageContent === 'cloud' && (
          <button
            type="button"
            className="viewer__btn"
            data-testid="viewer-export"
            onClick={() => void exportPng()}
            title="把当前画面存成 PNG"
          >
            PNG
          </button>
        )}
      </div>

      {roiTabs.length > 0 && roi && activeNode && (
        <ViewerRoiTabs
          roiTabs={roiTabs}
          roi={roi}
          activeNode={activeNode}
          copyFrameToOthers={copyFrameToOthers}
        />
      )}

      {!compareOn && content === 'cloud' && groups.groupOutputs.length > 0 && (
        <ViewerGroupBar groups={groups} cloud={cloud} />
      )}
      {!compareOn && content === 'cloud' && poses.length > 0 && (
        <ViewerPoseBar pose={pose} cloud={cloud} overlayShapes={overlayShapes} />
      )}
      <div className="viewer__stage">
        <div className="viewer__canvas" ref={hostRef} data-testid="viewer3d-canvas" />
        {compareOn && (
          <CompareStage
            split={split}
            stage={stageContent}
            a={{ display, loading, content, outputs: activeOutputs, label: labelA }}
            b={{
              display: sourceB.display,
              loading: sourceB.loading,
              content: sourceB.content,
              outputs: sourceB.outputs,
              label: labelB,
            }}
            frozen={frozenB !== null}
            canFreeze={canFreezeB}
            frozenPoints={frozenB?.maxPoints ?? null}
            onFreeze={() => {
              const snap = snapshotOf(sourceB, labelB, maxPoints);
              if (snap) useCompareStore.getState().freeze(snap);
            }}
            onUnfreeze={() => useCompareStore.getState().unfreeze()}
            onExit={() => useCompareStore.getState().exit()}
          />
        )}
        {!compareOn && content === 'value' && !display.status && !loading && (
          <ValuePane outputs={activeOutputs} />
        )}
        {!compareOn && content === 'image' && activeNode && activeOp && roiNode && (
          // 状态（未运行 / 正在计算…）由 ImagePane 自己画：运行中它继续显示上一次的图，状态缩在角上
          <ImagePane
            doc={doc}
            path={path}
            node={activeNode}
            op={activeOp}
            roiNode={roiNode}
            runId={display.runId}
            status={display.status}
            nodeState={source.state}
            outputs={activeOutputs}
            onRunToNode={onRunToNode}
          />
        )}
        {roiEditing && activeNode && (
          <RoiLayer
            host={sceneHost}
            nodeId={activeNode.id}
            items={roiItems}
            // 有底图数底图的点，没有（框在数据坐标系里）数画面上这片云的
            // 框在模板坐标系（有底图）就只数底图的：底图正在重取、取不到时不写，不拿数据坐标系的云去数
            countIn={(rect) =>
              backdropKey
                ? backdropXyz.current
                  ? countInRect(backdropXyz.current, rect)
                  : null
                : cloud
                  ? countInRect(cloud.xyz, rect)
                  : null
            }
          />
        )}
        {!compareOn &&
          !(content === 'image' && activeNode && activeOp && roiNode) &&
          (display.status || loading || (roiEditing && backdrop.error)) && (
            // 拖框时底图（模板）已经画出来了，状态只缩在角上，不盖住画面。底图取不到的原因也在这里说
            // （它比「未运行」有用：说的是要先跑哪一段）。说的是节点运行状态时跟着给下一步（运行到此、定位出错处）
            <ViewerStatus
              corner={roiEditing || !!display.busy}
              docked={!!display.failed && !display.busy && !loading}
              note={
                display.failed && display.base && cloud && !display.busy && !loading
                  ? `画面是${display.base.direct ? '它的输入' : '上游最近的一片云'}（取自「${display.base.label}」` +
                    (cloud.totalPoints === 0
                      ? '）：是空的 —— 根因多半在上游'
                      : `，${cloud.totalPoints.toLocaleString()} 点）`)
                  : null
              }
              text={
                loading
                  ? '正在取点云…'
                  : roiEditing && backdrop.error
                    ? backdrop.error
                    : (display.status ?? '')
              }
              nodeId={
                activeNode && !loading && !(roiEditing && backdrop.error) ? display.nodeId : null
              }
              onRunToNode={onRunToNode}
            />
          )}
        {!compareOn && activeId && !display.status && !loading && (
          // 画面上有结果、但参数改过还没重跑：左上角说一声，给「运行到此节点」
          <StaleBadge nodeId={activeId} onRunToNode={onRunToNode} />
        )}
        {measureOn && (
          <MeasureReadout
            measure={measure}
            mode={cameraMode}
            compare={compareOn}
            pointCount={(cloud?.pointCount ?? 0) + (compareOn ? (cloudB?.pointCount ?? 0) : 0)}
            onClear={clearMeasure}
          />
        )}
      </div>
      {diff && <CompareDiff diff={diff} />}
    </div>
  );
}
