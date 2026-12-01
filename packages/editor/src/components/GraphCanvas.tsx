// 画布。React Flow 的交互事件在这里翻译成 graph store 的语义化动作。
// M4 起只渲染 ui.path 指的那一层，面包屑负责进出（ADR-0010）。

import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  SelectionMode,
  useReactFlow,
  ViewportPortal,
} from '@xyflow/react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useAdditiveSelection } from '../hooks/useAdditiveSelection';
import { useMotionEnabled, viewportMs } from '../lib/motion';
import { registerViewportHandle } from '../lib/viewportHandle';
import { createMappingCache, toReactFlow } from '../lib/mapping';
import { augmentOperators, levelOf, pathIsValid } from '../lib/subgraph';
import { inferAnyTypes } from '../lib/typecheck';
import { keyHint } from '../lib/keymap';
import { useGraphStore } from '../store/graph';
import { useExecutionStore } from '../store/execution';
import { useManifestStore } from '../store/manifest';
import { usePeekStore } from '../store/peek';
import { useUiStore } from '../store/ui';
import { transport, type RecentEntry } from '../transport';
import type { GraphDoc } from '../types/graph';

import { levelView } from '../lib/canvasLevel';
import { baseName, parentName, recentFiles } from '../lib/files';
import { EdgePeekLayer } from './EdgePeekLayer';
import { FlowEdge } from './FlowEdge';
import { EdgeContextMenu } from './EdgeContextMenu';
import { NodeContextMenu } from './NodeContextMenu';
import { PaneContextMenu } from './PaneContextMenu';
import { OperatorNode } from './OperatorNode';
import { SelectionToolbar } from './SelectionToolbar';
import { useCanvasChanges } from './useCanvasChanges';
import { useCanvasConnect } from './useCanvasConnect';
import { useCanvasContextMenu } from './useCanvasContextMenu';
import { useCanvasDoubleClick } from './useCanvasDoubleClick';
import { useCanvasDrag } from './useCanvasDrag';
import { useCanvasDrop } from './useCanvasDrop';
import { useCanvasHover } from './useCanvasHover';
import { useCanvasMotion } from './useCanvasMotion';
import { useCanvasReveal } from './useCanvasReveal';
import { errorMessage } from '../lib/errors';

import '@xyflow/react/dist/style.css';

const nodeTypes = { operator: OperatorNode };

/** 所有连线都走同一个组件（docs/motion-plan.md E1）：惰性边的虚线与 tooltip、hover、
 *  流动、生长都在里面。替换的是 default 类型，所以 mapping 不用给边写 type。 */
const edgeTypes = { default: FlowEdge };

/** 吸附半径。24 px 是「靠近就吸上」和「误吸到隔壁端口」之间的平衡点（P1 #17）。 */
const CONNECTION_RADIUS = 24;
/** 网格步长。8 是常见节点宽高的公约数，吸上去不会看着歪。 */
const GRID: [number, number] = [8, 8];
/** 超过这个节点数就只渲染可见的那些（§4）。小图下全量渲染的手感更好。 */
const VIRTUALIZE_ABOVE = 80;

// 下面这几个都必须是模块常量，不能写成 JSX 里的字面量。React Flow 的 StoreUpdater
// 按**引用**比较它跟踪的那批 props（`defaultEdgeOptions` 就在里面），内联对象每次渲染
// 都是新引用，effect 于是每帧跑满一遍并往 store 里写一次、通知一遍所有订阅者。
// 剩下几个虽然不在跟踪表里，但一样会白白透传给内层组件。
const MULTI_SELECTION_KEYS = ['Shift', 'Control', 'Meta'];
const BOX_SELECTION_KEYS = ['Control', 'Meta'];
const PAN_BUTTONS = [0, 1];
const PRO_OPTIONS = { hideAttribution: false };
const CONNECTION_LINE_STYLE = { stroke: 'var(--lyflow-accent)', strokeWidth: 2 };
const DEFAULT_EDGE_OPTIONS = { type: 'default' };
const FIT_VIEW_OPTIONS = { maxZoom: 1, padding: 0.22 };

interface CanvasActions {
  /** 只跑到某个节点（交互清单 P1 #27）。 */
  onRunToNode: (nodeId: string) => void;
  onRunToSelected: () => void;
  /** 空画布上点了一个最近打开的文件。不给就不列。 */
  onOpenRecent?: ((path: string) => void) | undefined;
  /** 整张图整理布局（与 Ctrl+L 同一个）。空白处右键菜单用；不给就不列这一项。 */
  onLayout?: (() => void) | undefined;
}

/** 空画布的提示：第一次打开就是一片空白，看不出从哪开始。三种加节点的方式都写上（算子面板拖、双击、键盘搜），
 *  不挡鼠标（双击照样落到画布上），这一层有了节点就消失。 */
function EmptyHint({
  inSubgraph,
  onOpenRecent,
}: {
  inSubgraph: boolean;
  onOpenRecent?: ((path: string) => void) | undefined;
}) {
  // 还没打开文件的空白新图：把最近打开的几个直接列在这里（以前藏在工具栏 16 px 宽的 ▾ 里，每次开 app 都是一张空图）
  const { screenToFlowPosition } = useReactFlow();
  const filePath = useGraphStore((s) => s.filePath);
  const showRecent = !inSubgraph && !filePath && onOpenRecent !== undefined;
  const [recent, setRecent] = useState<RecentEntry[]>([]);
  useEffect(() => {
    if (!showRecent) return;
    let live = true;
    void recentFiles().then((items) => {
      if (live) setRecent(items.slice(0, 5));
    });
    return () => {
      live = false;
    };
  }, [showRecent]);
  return (
    <div className="lyflow-canvas__empty" data-testid="canvas-empty-hint">
      <svg
        className="lyflow-canvas__empty-illustration"
        viewBox="0 0 180 92"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M54 46h22c16 0 12-24 28-24h20M54 46h22c16 0 12 24 28 24h20"
          stroke="var(--primary-container)"
          strokeWidth="2"
        />
        <path
          className="lyflow-canvas__empty-flow"
          d="M56 46h20c16 0 12-24 28-24h20"
          pathLength="1"
        />
        <path
          className="lyflow-canvas__empty-flow lyflow-canvas__empty-flow--lower"
          d="M56 46h20c16 0 12 24 28 24h20"
          pathLength="1"
        />
        <rect x="8" y="26" width="48" height="40" rx="12" fill="var(--secondary-container)" />
        <rect x="124" y="4" width="48" height="36" rx="12" fill="var(--surface-high)" />
        <rect x="124" y="52" width="48" height="36" rx="12" fill="var(--surface-high)" />
        <path
          d="M25 46h14m-7-7v14"
          stroke="var(--on-secondary-container)"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="56" cy="46" r="4" fill="var(--primary)" />
        <circle cx="124" cy="22" r="4" fill="var(--primary)" />
        <circle cx="124" cy="70" r="4" fill="var(--secondary)" />
        <circle className="lyflow-canvas__empty-pulse" cx="56" cy="46" r="6" />
        <circle
          className="lyflow-canvas__empty-pulse lyflow-canvas__empty-pulse--target"
          cx="124"
          cy="22"
          r="6"
        />
        <circle
          className="lyflow-canvas__empty-pulse lyflow-canvas__empty-pulse--target lyflow-canvas__empty-pulse--lower"
          cx="124"
          cy="70"
          r="6"
        />
        <path
          d="M140 22h16m-16 48h16"
          stroke="var(--outline)"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
      <p className="lyflow-canvas__empty-eyebrow">{inSubgraph ? '子图工作区' : 'LYFLOW 工作区'}</p>
      <p className="lyflow-canvas__empty-title">
        {inSubgraph ? '这个子图还是空的' : '从一个算子开始'}
      </p>
      <p>从左侧拖入算子，连接节点，构建你的视觉处理流程。</p>
      <div className="lyflow-canvas__empty-actions" onDoubleClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="qs-btn tonal"
          data-testid="canvas-add-operator"
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.closest('.lyflow__canvas')?.getBoundingClientRect();
            if (!rect) return;
            const screen = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            useUiStore.getState().openSearch({ screen, flow: screenToFlowPosition(screen) });
          }}
        >
          <span aria-hidden="true">＋</span> 添加算子 <kbd>{keyHint('search')}</kbd>
        </button>
      </div>
      {inSubgraph ? (
        <p>
          按 <kbd>Esc</kbd> 回到上一层
        </p>
      ) : (
        <p>
          已有的图按 <kbd>{keyHint('open')}</kbd> 打开
        </p>
      )}
      {showRecent && recent.length > 0 && (
        // 只有这一块接鼠标：别处的双击照样落到画布上开算子搜索
        <div
          className="lyflow-canvas__recent"
          data-testid="empty-recent"
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <p className="lyflow-canvas__recent-title">最近打开</p>
          {recent.map((r) => (
            <button
              key={r.path}
              type="button"
              data-testid="empty-recent-item"
              title={r.path}
              onClick={() => onOpenRecent?.(r.path)}
            >
              {baseName(r.path)}
              <span className="lyflow-recent__dir">{parentName(r.path)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 面包屑。点任意一段回到那一层（F2）。 */
function Breadcrumb() {
  const path = useUiStore((s) => s.path);
  const doc = useGraphStore((s) => s.doc);
  const leaveTo = useUiStore((s) => s.leaveTo);
  if (path.length === 0) return null;
  return (
    <nav className="lyflow-breadcrumb" data-testid="breadcrumb" data-depth={path.length}>
      <button type="button" data-testid="breadcrumb-root" onClick={() => leaveTo(0)}>
        顶层
      </button>
      {path.map((seg, i) => (
        <span key={`${seg.nodeId}-${i}`} className="lyflow-breadcrumb__seg">
          <span className="lyflow-breadcrumb__sep">/</span>
          <button
            type="button"
            data-testid={`breadcrumb-${i}`}
            onClick={() => leaveTo(i + 1)}
            disabled={i === path.length - 1}
          >
            {doc.subgraphs?.[seg.subgraphId]?.name || seg.subgraphId}
          </button>
        </span>
      ))}
      <span className="lyflow-breadcrumb__hint">Esc 退出上一层</span>
    </nav>
  );
}

/** 保存到库的小表单。id 决定文件名与算子 id，所以必须让人自己填。 */
function LibraryDialog({ subgraphId, onClose }: { subgraphId: string; onClose: () => void }) {
  const def = useGraphStore((s) => s.doc.subgraphs?.[subgraphId]);
  const [id, setId] = useState((def?.name || subgraphId).replace(/[^\w.-]+/g, '_'));
  const [category, setCategory] = useState(def?.category?.replace(/^Library\//, '') || 'General');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const status = await transport.saveAsLibrary(useGraphStore.getState().doc, subgraphId, {
        id,
        category,
      });
      const refreshed = await transport.refreshLibrary();
      useManifestStore.getState().replaceBundle(refreshed.manifest, 0);
      useUiStore.getState().showToast(`已保存到库：lib.${id}（库里现在有 ${status.count} 个算子）`);
      onClose();
    } catch (e) {
      useUiStore.getState().showToast(errorMessage(e), 'warn');
      setBusy(false);
    }
  };

  return (
    <div className="lyflow-modal" data-testid="library-dialog" onClick={(e) => e.stopPropagation()}>
      <h4>保存到库</h4>
      <label>
        算子 id
        <input
          data-testid="library-id"
          value={id}
          spellCheck={false}
          onChange={(e) => setId(e.target.value)}
        />
      </label>
      <label>
        分类
        <input
          data-testid="library-category"
          value={category}
          spellCheck={false}
          onChange={(e) => setCategory(e.target.value)}
        />
      </label>
      <p className="lyflow-modal__hint">
        会写成 <code>{id}.lyflow-op.json</code>，在面板的 <code>Library/{category}</code> 下出现。
      </p>
      <div className="lyflow-modal__row">
        <button type="button" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          data-testid="library-save"
          disabled={busy || !id.trim()}
          onClick={() => void save()}
        >
          保存
        </button>
      </div>
    </div>
  );
}

export function GraphCanvas({
  onRunToNode,
  onRunToSelected,
  onOpenRecent,
  onLayout,
}: CanvasActions) {
  const doc = useGraphStore((s) => s.doc);
  const epoch = useGraphStore((s) => s.epoch);
  const topologyLocked = useGraphStore((s) => s.topologyLocked);
  const path = useUiStore((s) => s.path);
  const baseOperators = useManifestStore((s) => s.operatorsById);
  const typesByName = useManifestStore((s) => s.typesByName);
  const selectedNodes = useUiStore((s) => s.selectedNodes);
  const selectedEdges = useUiStore((s) => s.selectedEdges);
  const selectedNodeIds = useMemo(() => [...selectedNodes], [selectedNodes]);
  const running = useExecutionStore((s) => s.runStatus === 'running');

  const { screenToFlowPosition, fitView, getViewport, setViewport, setCenter } = useReactFlow();
  useEffect(() => {
    registerViewportHandle({ get: getViewport, set: (v) => void setViewport(v) });
    return () => registerViewportHandle(null);
  }, [getViewport, setViewport]);
  const wrapper = useRef<HTMLDivElement>(null);
  const keepSelected = useAdditiveSelection(wrapper);
  // 删除残影挂在这一层（N3）。它在 ViewportPortal 里，坐标就是画布坐标
  const ghostLayer = useRef<HTMLDivElement>(null);
  const motionOn = useMotionEnabled();
  const { override, cancelLayout } = useCanvasMotion(wrapper, ghostLayer, motionOn);

  /**
   * 节点量测尺寸的旁路缓存。不进 GraphDoc，但 MiniMap 靠它才肯画节点：React Flow 的
   * `NodeComponentWrapperInner` 走的是 `getNodeDimensions(node.internals.userNode)` 加
   * `nodeHasDimensions(userNode)`，读的是**这里传进 props 的那份 measured**，而不是它自己
   * 量完存在 internals 上的那份。所以量测结果必须回流到节点对象上，这条边不能简单砍掉。
   *
   * 回流意味着存在一条 量测 -> setState -> 新节点对象 -> setNodes -> 重新量测 的回路，
   * useCanvasChanges 里 onNodesChange 的容差与熔断是给它加的阻尼；lib/mapping.ts 的引用归一让没变的
   * 节点保持同一个对象，把每轮的重建面从"整张图"缩到"真的变了的那个节点"。
   */
  const measured = useRef(new Map<string, { width: number; height: number }>());
  const [measuredTick, setMeasuredTick] = useState(0);
  /** 让下面的映射换掉几个节点对象、React Flow 重建它们的内部节点（见 onSelectionEnd）。 */
  const [resyncTick, setResyncTick] = useState(0);
  // 映射结果的引用归一：没变的节点保持同一个对象，React Flow 的 adoptUserNodes 才会走
  // checkEquality 快路径，不重建内部节点、不丢 measured。详见 lib/mapping.ts 的 MappingCache。
  const mapping = useRef(createMappingCache());
  useEffect(() => {
    measured.current.clear();
    mapping.current = createMappingCache();
    setMeasuredTick((tick) => tick + 1);
  }, [epoch]);
  const [libraryFor, setLibraryFor] = useState<string | null>(null);

  const operatorsById = useMemo(
    () => augmentOperators(baseOperators, doc.subgraphs),
    [baseOperators, doc.subgraphs],
  );
  const ctx = useMemo(() => ({ operatorsById, typesByName }), [operatorsById, typesByName]);

  // 当前层级。子图被删掉之后路径就失效了，弹回顶层比画一张空图诚实。
  const view = useMemo<GraphDoc>(() => {
    const lvl = levelOf(doc, path);
    return lvl === doc ? doc : { ...doc, nodes: lvl.nodes, edges: lvl.edges };
  }, [doc, path]);

  useEffect(() => {
    if (path.length > 0 && !pathIsValid(doc, path)) useUiStore.getState().setPath([]);
  }, [doc, path]);

  useEffect(() => {
    usePeekStore.getState().prune(doc, path);
  }, [doc, path]);

  // 选中里这一层已经没有的 id 剪掉（撤销掉一次添加、右键删除……）。以前是 onSelectionChange 顺带剪的 ——
  // React Flow 报回来的选中里自然没有它们；那个回调拿掉之后（见 useCanvasChanges 里 onNodesChange 的注释）由这里管
  useEffect(() => {
    const ui = useUiStore.getState();
    const nodeIds = new Set(view.nodes.map((n) => n.id));
    const edgeIds = new Set(view.edges.map((e) => e.id));
    const keptNodes = [...ui.selectedNodes].filter((id) => nodeIds.has(id));
    const keptEdges = [...ui.selectedEdges].filter((id) => edgeIds.has(id));
    if (keptNodes.length < ui.selectedNodes.size || keptEdges.length < ui.selectedEdges.size) {
      ui.setSelection(keptNodes, keptEdges);
    }
  }, [view]);

  const anyTypes = useMemo(() => inferAnyTypes(ctx, view), [ctx, view]);

  /* eslint-disable react-hooks/refs, react-hooks/exhaustive-deps -- measured 与 mapping 是 ref 里的旁路缓存，在 React Flow 的回调里就地更新，
     熔断时只记不重渲；measuredTick、resyncTick 是它们变了的信号，故意作为依赖 */
  const { nodes: docNodes, edges } = useMemo(
    () =>
      toReactFlow(
        view,
        ctx,
        { nodes: selectedNodes, edges: selectedEdges },
        measured.current,
        anyTypes,
        mapping.current,
      ),
    [view, ctx, selectedNodes, selectedEdges, measuredTick, resyncTick, anyTypes],
  );
  /* eslint-enable react-hooks/refs, react-hooks/exhaustive-deps */

  // 自动布局过渡（N4）：只把这一帧的临时位置叠在映射结果上，映射缓存里仍是 doc 的位置 ——
  // 过渡一结束 override 变回 null，节点对象原样复用，不会白重建一轮。
  const nodes = useMemo(
    () =>
      override
        ? docNodes.map((n) => {
            const p = override.get(n.id);
            return p ? { ...n, position: p } : n;
          })
        : docNodes,
    [docNodes, override],
  );

  const { onNodesChange, onEdgesChange } = useCanvasChanges({
    measured,
    setMeasuredTick,
    keepSelected,
  });

  const {
    guides,
    snapping,
    onNodeDragStart,
    onNodeDrag,
    onSelectionDragStart,
    onSelectionDragStop,
    onNodeDragStop,
  } = useCanvasDrag({ measured, ctx, cancelLayout });

  const {
    onConnect,
    onConnectStart,
    onConnectEnd,
    onReconnectStart,
    onReconnect,
    onReconnectEnd,
    isValidConnection,
  } = useCanvasConnect({ ctx, wrapper, screenToFlowPosition });

  const {
    selecting,
    onNodeMouseEnter,
    onNodeMouseLeave,
    onEdgeMouseEnter,
    onEdgeMouseLeave,
    onSelectionStart,
    onSelectionEnd,
  } = useCanvasHover({ wrapper, keepSelected, mapping, setResyncTick });

  const {
    onDoubleClick,
    enterSubgraph,
    onNodeDoubleClick,
    insertReroute,
    openPeek,
    onEdgeDoubleClick,
  } = useCanvasDoubleClick({ wrapper, screenToFlowPosition, fitView, motionOn });

  useCanvasReveal({ wrapper, measured, motionOn, fitView, getViewport, setCenter });

  const {
    menu,
    edgeMenu,
    paneMenu,
    viewerMax,
    menuOpen,
    closeMenu,
    onNodeContextMenu,
    onEdgeContextMenu,
    onCanvasContextMenu,
    onPaneClick,
  } = useCanvasContextMenu({ wrapper });

  const { onDragOver, onDrop } = useCanvasDrop({ wrapper, screenToFlowPosition });

  return (
    <div
      className="lyflow-canvas"
      ref={wrapper}
      onDoubleClick={onDoubleClick}
      onContextMenu={onCanvasContextMenu}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onClick={() => {
        closeMenu();
        setLibraryFor(null);
      }}
      data-snapping={snapping ? '1' : '0'}
      data-depth={path.length}
      data-layout-moving={override ? '1' : undefined}
    >
      <Breadcrumb />
      {view.nodes.length === 0 && (
        <EmptyHint inSubgraph={path.length > 0} onOpenRecent={onOpenRecent} />
      )}
      <ReactFlow
        // 预览最大化时画布看不见：React Flow 自己的方向键挪节点（框选的选区还拿着焦点时）也关掉
        disableKeyboardA11y={viewerMax}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStart={onNodeDragStart}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        onSelectionDragStart={onSelectionDragStart}
        onSelectionDragStop={onSelectionDragStop}
        onConnect={onConnect}
        onConnectStart={onConnectStart}
        onConnectEnd={onConnectEnd}
        onReconnectStart={onReconnectStart}
        onReconnect={onReconnect}
        onReconnectEnd={onReconnectEnd}
        // 拓扑锁着：端口拖不出线、线头拖不动（store 那道关之外，手感上也别让人拖出来再被拒）
        nodesConnectable={!topologyLocked}
        edgesReconnectable={!topologyLocked}
        reconnectRadius={CONNECTION_RADIUS}
        connectionRadius={CONNECTION_RADIUS}
        isValidConnection={isValidConnection}
        onNodeContextMenu={onNodeContextMenu}
        onNodeDoubleClick={onNodeDoubleClick}
        onEdgeDoubleClick={onEdgeDoubleClick}
        onEdgeContextMenu={onEdgeContextMenu}
        onPaneClick={onPaneClick}
        onNodeMouseEnter={onNodeMouseEnter}
        onNodeMouseLeave={onNodeMouseLeave}
        onEdgeMouseEnter={onEdgeMouseEnter}
        onEdgeMouseLeave={onEdgeMouseLeave}
        onSelectionStart={onSelectionStart}
        onSelectionEnd={onSelectionEnd}
        // 大图只画视野里的节点（§4）。小图不开：开了之后平移会有一帧空窗。
        onlyRenderVisibleElements={nodes.length > VIRTUALIZE_ABOVE}
        // zoomOnDoubleClick 必须关：d3-zoom 会 stopImmediatePropagation 把双击拦死。
        // 删除只走键表（useShortcuts 的 delete，Backspace 不删：输入框里退格却删掉节点是经典事故，app/README.md）。
        // React Flow 自己的 deleteKeyCode 关掉：它不管编辑器的对话框开没开（对话框开着、焦点不在它里面时按 Delete，
        // 后面选中的节点就没了），删节点与断边也各记一条撤销
        zoomOnDoubleClick={false}
        deleteKeyCode={null}
        multiSelectionKeyCode={MULTI_SELECTION_KEYS}
        selectionKeyCode={BOX_SELECTION_KEYS}
        selectionMode={SelectionMode.Partial}
        panOnDrag={PAN_BUTTONS}
        selectionOnDrag={false}
        snapToGrid={snapping}
        snapGrid={GRID}
        proOptions={PRO_OPTIONS}
        fitView
        fitViewOptions={FIT_VIEW_OPTIONS}
        minZoom={0.2}
        maxZoom={2.5}
        connectionLineStyle={CONNECTION_LINE_STYLE}
        defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={24}
          size={1}
          color="var(--lyflow-border)"
        />
        <div className="lyflow-canvas__gesture-hint" data-testid="canvas-gesture-hint">
          左键拖动画布{' '}
          <span>
            按住 <kbd>Ctrl</kbd> 拖动框选
          </span>
        </div>
        <SelectionToolbar
          selectedNodeIds={selectedNodeIds}
          visible={!selecting && !menuOpen && !viewerMax}
          disabled={running}
          onRun={onRunToSelected}
          onLayout={() => onLayout?.()}
          onClear={() => useUiStore.getState().clearSelection()}
        />
        <Controls showInteractive={false} fitViewOptions={FIT_VIEW_OPTIONS} />
        <MiniMap
          pannable
          zoomable
          nodeColor="var(--secondary-container)"
          nodeStrokeColor="var(--primary)"
          maskColor="color-mix(in srgb, var(--surface-lowest) 80%, transparent)"
        />
        {/* 参考线自绘：React Flow 没有这个能力，而它是「摆得整齐」的全部来源。
            ViewportPortal 让这几条线活在画布坐标系里，跟着平移缩放走。 */}
        <ViewportPortal>
          <div
            className="lyflow-canvas__guides"
            data-testid="align-guides"
            data-count={guides.length}
          >
            {guides.map((g, i) => (
              <div
                key={`${g.axis}${i}`}
                className={`lyflow-canvas__guide lyflow-canvas__guide--${g.axis}`}
                data-axis={g.axis}
                data-at={g.at}
                style={
                  g.axis === 'x'
                    ? { left: g.at, top: -10000, height: 20000 }
                    : { top: g.at, left: -10000, width: 20000 }
                }
              />
            ))}
          </div>
          {/* 删除残影（N3）。React 不往里放任何子节点，全由 useCanvasMotion 命令式地挂/摘 */}
          <div className="lyflow-canvas__ghosts" ref={ghostLayer} />
        </ViewportPortal>
      </ReactFlow>

      <EdgePeekLayer />

      {edgeMenu && (
        <EdgeContextMenu
          menu={edgeMenu}
          onInsertOp={(edgeId, at) =>
            useUiStore
              .getState()
              .openSearch({ screen: at, flow: screenToFlowPosition(at), insertEdge: edgeId })
          }
          onPeek={openPeek}
          onReroute={insertReroute}
          onClose={closeMenu}
        />
      )}

      {paneMenu && (
        <PaneContextMenu
          menu={paneMenu}
          onAddOperator={
            topologyLocked
              ? undefined
              : (at) =>
                  useUiStore.getState().openSearch({ screen: at, flow: screenToFlowPosition(at) })
          }
          onSelectAll={() =>
            useUiStore.getState().setSelection(
              levelView().nodes.map((n) => n.id),
              [],
            )
          }
          onLayout={onLayout}
          onFitView={() =>
            void fitView({ duration: viewportMs(motionOn), maxZoom: 1, padding: 0.22 })
          }
          onHelp={() => useUiStore.getState().setHelpOpen(true)}
          onClose={closeMenu}
        />
      )}

      {menu && (
        <NodeContextMenu
          menu={menu}
          view={view}
          operatorsById={operatorsById}
          measured={measured}
          onClose={closeMenu}
          onRunToNode={onRunToNode}
          onEnterSubgraph={enterSubgraph}
          onSaveLibrary={setLibraryFor}
        />
      )}

      {libraryFor && <LibraryDialog subgraphId={libraryFor} onClose={() => setLibraryFor(null)} />}
    </div>
  );
}
