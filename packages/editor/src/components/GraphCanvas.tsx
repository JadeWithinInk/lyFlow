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
  type Connection,
  type Edge,
  type EdgeChange,
  type FinalConnectionState,
  type NodeChange,
  type OnNodeDrag,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAdditiveSelection } from '../hooks/useAdditiveSelection';
import { useMotionEnabled, viewportMs } from '../lib/motion';
import { registerViewportHandle } from '../lib/viewportHandle';
import {
  createMappingCache,
  distanceToSegment,
  extractMoves,
  extractSizes,
  segmentHitsRect,
  toReactFlow,
  type LyNode,
} from '../lib/mapping';
import { peekSourceOf } from '../lib/peekSource';
import { defaultViewFor } from '../lib/viewRule';
import { augmentOperators, levelOf, nodeIndex, pathIsValid } from '../lib/subgraph';
import { NODE_FALLBACK_SIZE } from '../lib/layout';
import {
  canConnectReplacing,
  compatibleSources,
  compatibleTargets,
  dropOnNode,
  dropOnPort,
  inferAnyTypes,
  insertPortsFor,
  replaceableTargets,
  type ConnectVerdict,
  type DropOnNode,
  type GraphContext,
} from '../lib/typecheck';
import { keyHint } from '../lib/keymap';
import { rejectIfTopologyLocked, useGraphStore } from '../store/graph';
import { useExecutionStore } from '../store/execution';
import { useManifestStore } from '../store/manifest';
import { clampPeekScreen, findWindowForEdge, usePeekStore, PEEK_DEFAULT_SIZE } from '../store/peek';
import { useUiStore } from '../store/ui';
import { transport, type RecentEntry } from '../transport';
import { subgraphIdOf, type GraphDoc, type PortRef } from '../types/graph';

import { baseName, parentName, recentFiles } from '../lib/files';
import { addNodeWithAutoConnect, insertIntoEdge, insertSnippetById } from '../lib/insert';
import { revealShift } from '../lib/placement';
import { EdgePeekLayer } from './EdgePeekLayer';
import { FlowEdge } from './FlowEdge';
import { OPERATOR_DND_MIME, SNIPPET_DND_MIME } from './NodePalette';
import { EdgeContextMenu, type EdgeMenuState } from './EdgeContextMenu';
import { NodeContextMenu, type ContextMenuState } from './NodeContextMenu';
import { PaneContextMenu, type PaneMenuState } from './PaneContextMenu';
import { OperatorNode } from './OperatorNode';
import { SelectionToolbar } from './SelectionToolbar';
import { useCanvasMotion } from './useCanvasMotion';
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
/** 对齐参考线的容差，画布坐标。 */
const GUIDE_TOLERANCE = 4;
/** 拖节点到连线上的命中容差（P1 #21）。主判据是连线穿过节点矩形，
 *  这个半径只是给「擦着边过去」留一点余量。 */
const EDGE_HIT_RADIUS = 12;
/** 插入用的透传算子。它是普通算子不是特殊节点类型（E5）。 */
const REROUTE_OP = 'util.reroute';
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

const PEEK_FLASH_MS = 200;

function flashPeek(root: HTMLElement | null, id: string): void {
  const el = root?.querySelector(`[data-peek-id="${id}"]`);
  if (!el) return;
  el.classList.add('is-flash');
  setTimeout(() => el.classList.remove('is-flash'), PEEK_FLASH_MS);
}

interface Guide {
  axis: 'x' | 'y';
  at: number;
}

/** 节点在画布坐标下的矩形。参考线和边命中都要用。 */
function rectOf(
  doc: GraphDoc,
  id: string,
  measured: ReadonlyMap<string, { width: number; height: number }>,
) {
  const p = nodeIndex(doc.nodes).get(id)?.ui?.position ?? { x: 0, y: 0 };
  const size = measured.get(id) ?? NODE_FALLBACK_SIZE;
  return { x: p.x, y: p.y, w: size.width, h: size.height };
}

/** 松手的那一点落在哪：落在一个端口上只判那个端口（dropOnPort），落在节点身上交给 dropOnNode（lib/typecheck）。
 *  都不是 = none，照旧弹搜索面板。 */
function resolveDropOnNode(
  ctx: GraphContext,
  current: GraphDoc,
  ref: PortRef,
  side: 'output' | 'input',
  point: { x: number; y: number },
  owner: Document,
): DropOnNode {
  const hit = owner.elementFromPoint(point.x, point.y);
  const handle = hit?.closest('.react-flow__handle');
  const handleNode = handle?.getAttribute('data-nodeid');
  const handlePort = handle?.getAttribute('data-handleid');
  if (handle && handleNode && handlePort) {
    const targetSide = handle.classList.contains('source') ? 'output' : 'input';
    return dropOnPort(ctx, current, ref, side, { node: handleNode, port: handlePort }, targetSide);
  }
  const nodeId = hit?.closest('.react-flow__node')?.getAttribute('data-id');
  return nodeId ? dropOnNode(ctx, current, ref, side, nodeId) : { kind: 'none' };
}

/** 指针底下的那条连线（FlowEdge 的命中路径 20 px 宽）。只认这个画布里的。 */
function edgeAt(canvas: HTMLElement | null, point: { x: number; y: number }): string | null {
  if (!canvas) return null;
  for (const el of canvas.ownerDocument.elementsFromPoint(point.x, point.y)) {
    const edge = el.closest('.react-flow__edge');
    if (edge && canvas.contains(edge)) return edge.getAttribute('data-id');
  }
  return null;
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
    <div className="canvas__empty" data-testid="canvas-empty-hint">
      <svg
        className="canvas__empty-illustration"
        viewBox="0 0 180 92"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M54 46h22c16 0 12-24 28-24h20M54 46h22c16 0 12 24 28 24h20"
          stroke="var(--primary-container)"
          strokeWidth="2"
        />
        <path className="canvas__empty-flow" d="M56 46h20c16 0 12-24 28-24h20" pathLength="1" />
        <path
          className="canvas__empty-flow canvas__empty-flow--lower"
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
        <circle className="canvas__empty-pulse" cx="56" cy="46" r="6" />
        <circle
          className="canvas__empty-pulse canvas__empty-pulse--target"
          cx="124"
          cy="22"
          r="6"
        />
        <circle
          className="canvas__empty-pulse canvas__empty-pulse--target canvas__empty-pulse--lower"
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
      <p className="canvas__empty-eyebrow">{inSubgraph ? '子图工作区' : 'LYFLOW 工作区'}</p>
      <p className="canvas__empty-title">{inSubgraph ? '这个子图还是空的' : '从一个算子开始'}</p>
      <p>从左侧拖入算子，连接节点，构建你的视觉处理流程。</p>
      <div className="canvas__empty-actions" onDoubleClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="qs-btn tonal"
          data-testid="canvas-add-operator"
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.closest('.app__canvas')?.getBoundingClientRect();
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
          className="canvas__recent"
          data-testid="empty-recent"
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <p className="canvas__recent-title">最近打开</p>
          {recent.map((r) => (
            <button
              key={r.path}
              type="button"
              data-testid="empty-recent-item"
              title={r.path}
              onClick={() => onOpenRecent?.(r.path)}
            >
              {baseName(r.path)}
              <span className="recent__dir">{parentName(r.path)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 当前层级的「像一份 doc」的视图。只认 GraphDoc 的函数都吃它。 */
function levelView(): GraphDoc {
  const doc = useGraphStore.getState().doc;
  const lvl = levelOf(doc, useUiStore.getState().path);
  return lvl === doc ? doc : { ...doc, nodes: lvl.nodes, edges: lvl.edges };
}

/** 顶掉 occupant 那条线、接上 from → to（松在已接着线的输入上 = 换来源），一条撤销。接不上就整个不算。 */
function replaceInto(occupant: string, from: PortRef, to: PortRef): ConnectVerdict {
  const graph = useGraphStore.getState();
  return graph.batch('替换连线', (cancel) => {
    graph.disconnect([occupant]);
    const verdict = graph.connect(from, to);
    if (!verdict.ok) cancel();
    return verdict;
  });
}

/** 面包屑。点任意一段回到那一层（F2）。 */
function Breadcrumb() {
  const path = useUiStore((s) => s.path);
  const doc = useGraphStore((s) => s.doc);
  const leaveTo = useUiStore((s) => s.leaveTo);
  if (path.length === 0) return null;
  return (
    <nav className="breadcrumb" data-testid="breadcrumb" data-depth={path.length}>
      <button type="button" data-testid="breadcrumb-root" onClick={() => leaveTo(0)}>
        顶层
      </button>
      {path.map((seg, i) => (
        <span key={`${seg.nodeId}-${i}`} className="breadcrumb__seg">
          <span className="breadcrumb__sep">/</span>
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
      <span className="breadcrumb__hint">Esc 退出上一层</span>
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
    <div className="modal" data-testid="library-dialog" onClick={(e) => e.stopPropagation()}>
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
      <p className="modal__hint">
        会写成 <code>{id}.lyflow-op.json</code>，在面板的 <code>Library/{category}</code> 下出现。
      </p>
      <div className="modal__row">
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

/** React Flow 的 select 变更（增量：只列状态变了的那些）合进 ui store 的选中。setSelection 自己先比对再写。
 *  keep 里的不取消选中：Ctrl+Shift 追加框选时原先选着的节点（useAdditiveSelection）。 */
function applySelectChanges(
  changes: readonly { type: string; id?: string; selected?: boolean }[],
  kind: 'nodes' | 'edges',
  keep?: ReadonlySet<string>,
) {
  let touched = false;
  const ui = useUiStore.getState();
  const next = new Set(kind === 'nodes' ? ui.selectedNodes : ui.selectedEdges);
  for (const c of changes) {
    if (c.type !== 'select' || c.id === undefined) continue;
    touched = true;
    if (c.selected) next.add(c.id);
    else if (!keep?.has(c.id)) next.delete(c.id);
  }
  if (!touched) return;
  if (kind === 'nodes') ui.setSelection([...next], [...ui.selectedEdges]);
  else ui.setSelection([...ui.selectedNodes], [...next]);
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
  const [selecting, setSelecting] = useState(false);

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
   * 下面 onNodesChange 里的容差与熔断是给它加的阻尼；lib/mapping.ts 的引用归一让没变的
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
  // 同一次挂载/布局抖动里，允许连续触发重渲染的次数上限，见下面 onNodesChange 里的说明。
  const sizeBurst = useRef({ count: 0, resetHandle: null as number | null });
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [edgeMenu, setEdgeMenu] = useState<EdgeMenuState | null>(null);
  const [paneMenu, setPaneMenu] = useState<PaneMenuState | null>(null);
  const [guides, setGuides] = useState<Guide[]>([]);
  const [snapping, setSnapping] = useState(true);
  const [libraryFor, setLibraryFor] = useState<string | null>(null);
  const dragged = useRef<string | null>(null);
  /** onReconnect 有没有接住这次拖动。onReconnectEnd 的第四个参数各版本形态不一，
   *  与其猜它，不如自己记一笔 —— 猜错的后果是把一条好边直接删掉。 */
  const reconnected = useRef(false);
  /** 正在拖一条已有连线的线头（改接）。React Flow 改接时也调 onConnectStart，松手时先调 onConnectEnd、再调
   *  onReconnectEnd：去向归后者管，前者只收尾 —— 两边都处理的话，松在节点身上会接出两条一样的线。 */
  const reconnecting = useRef(false);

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
  // React Flow 报回来的选中里自然没有它们；那个回调拿掉之后（见 onNodesChange 里的注释）由这里管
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

  // -- 节点变更 ------------------------------------------------------------
  const onNodesChange = useCallback(
    (changes: NodeChange<LyNode>[]) => {
      const graph = useGraphStore.getState();

      const moves = extractMoves(
        changes as { type: string; id: string; position?: { x: number; y: number } }[],
      );
      if (moves.length > 0) {
        // 拖动（拖节点、拖框选出来的那个选区）由 onNodeDragStart / onSelectionDragStart 的 begin 与 Stop 的
        // commit 包成一条撤销。不在事务里的挪动 —— React Flow 的键盘挪动（选中节点按方向键）—— 各自记一条：
        // 以前直接写进 doc、撤销栈里没有，Ctrl+Z 撤掉的是上一步
        const inTransaction = graph.pendingSnapshot !== null;
        if (!inTransaction) graph.begin();
        graph.moveNodes(moves);
        if (!inTransaction) graph.commit();
      }

      const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
      if (removed.length > 0) graph.deleteNodes(removed);

      // 量测尺寸：不进 GraphDoc，但要回流到节点对象上供 MiniMap 使用（见上面 measured 的注释）。
      // 只在尺寸真的变了时才 bump，否则会和 React Flow 的重新量测互相触发。
      // 严格 !== 曾经假设 ResizeObserver 两次量出的同一个稳定尺寸会是完全相等的浮点数，
      // 但 Windows 下的分数 DPI 缩放会让同一个节点连续两次量出例如 142.3999939 / 142.4000015
      // 这种差 0.001px 的"抖动"，永远不会严格相等 -> sizeChanged 永远是 true -> 计数器无限自增
      // -> 触发 React Flow 自己的 setNodes 重新量测 -> 再抖一次，构成"Maximum update depth
      // exceeded" 的死循环。改成容差比较：小于半个像素的差异视为同一个尺寸，不再触发。
      const SIZE_EPSILON_PX = 0.5;
      let sizeChanged = false;
      for (const s of extractSizes(
        changes as { type: string; id: string; dimensions?: { width: number; height: number } }[],
      )) {
        const prev = measured.current.get(s.id);
        if (
          !prev ||
          Math.abs(prev.width - s.width) > SIZE_EPSILON_PX ||
          Math.abs(prev.height - s.height) > SIZE_EPSILON_PX
        ) {
          measured.current.set(s.id, { width: s.width, height: s.height });
          sizeChanged = true;
        }
      }
      // 容差挡不住的情况依然存在（比如画布在挂载瞬间跟着 Splitter/Segmented 一起被重新
      // 布局，量出的宽高每次都真的差好几像素，不是浮点抖动）。这里再加一道熔断：同一阵
      // "还在变"的连续触发超过 MAX_SIZE_BUMPS_PER_BURST 次就不再 setState 了 —— 尺寸缓存
      // 仍然照量到的最新值更新（下次真正需要用到时不会是陈旧值），只是不再拿它去触发
      // React Flow 重新渲染，从而不管抖动多大都不可能撞上 React 的嵌套更新上限。等一帧
      // 没有新的尺寸变化，计数器复位，不影响之后用户手动拖拽调整节点大小之类的正常场景。
      if (sizeChanged) {
        const burst = sizeBurst.current;
        burst.count += 1;
        if (burst.resetHandle !== null) cancelAnimationFrame(burst.resetHandle);
        burst.resetHandle = requestAnimationFrame(() => {
          sizeBurst.current.count = 0;
          sizeBurst.current.resetHandle = null;
        });
        const MAX_SIZE_BUMPS_PER_BURST = 8;
        if (burst.count <= MAX_SIZE_BUMPS_PER_BURST) {
          setMeasuredTick((t) => t + 1);
        } else if (burst.count === MAX_SIZE_BUMPS_PER_BURST + 1) {
          console.warn(
            '[LyFlow] 节点尺寸连续多次变化未收敛，已停止跟随重渲染以避免死循环（Maximum update depth exceeded）。',
          );
        }
      }

      // select / dragging 是 UI 运行时状态，不进 GraphDoc。选中只认这里（与 onEdgesChange）的 select 变更：
      // 受控模式下点选、框选、点空白处取消，React Flow 都经它们发出来，ui store 是唯一的来源。
      // 以前还有一个 onSelectionChange「兜底」，它报的是 React Flow 自己那份、比 props 慢一拍的选中 ——
      // 框选时它与这里一来一回地改连线的选中（[] ↔ [e]），StoreUpdater 撞上「Maximum update depth exceeded」，
      // 框选只选上第一个碰到的节点、选区也不出现。
      applySelectChanges(changes, 'nodes', keepSelected.current?.nodes);
    },
    [keepSelected],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange<Edge>[]) => {
      const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
      if (removed.length > 0) useGraphStore.getState().disconnect(removed);
      applySelectChanges(changes, 'edges', keepSelected.current?.edges);
    },
    [keepSelected],
  );

  // -- 拖动：整段拖动只记一条撤销 + 对齐参考线（交互清单 P1 #22）-------------
  const onNodeDragStart: OnNodeDrag<LyNode> = useCallback(
    (_e, node) => {
      dragged.current = node.id;
      // 拖动以 doc 的位置为准，布局过渡还没走完就直接落到终点
      cancelLayout();
      useUiStore.getState().setHoverPaused(true);
      useGraphStore.getState().begin();
    },
    [cancelLayout],
  );

  const onNodeDrag: OnNodeDrag<LyNode> = useCallback((e, node) => {
    // Shift 临时关掉吸附与参考线：需要摆一个「差一点」的位置时总得有出路
    const shift = 'shiftKey' in e && e.shiftKey;
    setSnapping(!shift);
    if (shift) {
      setGuides([]);
      return;
    }
    const current = levelView();
    const me = rectOf(current, node.id, measured.current);
    const found: Guide[] = [];
    const pairs = (axis: 'x' | 'y', mine: number[], theirs: number[]) => {
      for (let i = 0; i < mine.length; i += 1) {
        const a = mine[i] as number;
        const b = theirs[i] as number;
        if (Math.abs(a - b) < GUIDE_TOLERANCE) found.push({ axis, at: b });
      }
    };
    for (const other of current.nodes) {
      if (other.id === node.id) continue;
      const r = rectOf(current, other.id, measured.current);
      pairs('x', [me.x, me.x + me.w / 2, me.x + me.w], [r.x, r.x + r.w / 2, r.x + r.w]);
      pairs('y', [me.y, me.y + me.h / 2, me.y + me.h], [r.y, r.y + r.h / 2, r.y + r.h]);
    }
    setGuides(found.slice(0, 4));
  }, []);

  // 拖 React Flow 的选区框（nodesselection）：同拖节点一样整段一条撤销，不做对齐参考线与边命中。这层框在
  // styles.editor.css 里不接指针（拖任一个选中的节点就整组走），宿主改了样式让它接时这里兜着 —— 不然每一帧各记一条
  const onSelectionDragStart = useCallback(() => {
    cancelLayout();
    useUiStore.getState().setHoverPaused(true);
    useGraphStore.getState().begin();
  }, [cancelLayout]);
  const onSelectionDragStop = useCallback(() => {
    useUiStore.getState().setHoverPaused(false);
    useGraphStore.getState().commit();
  }, []);

  /** 拖动结束时对**单个**选中节点做边命中：多选时插入谁到中间是没有答案的。 */
  const insertOnHoveredEdge = useCallback(
    (nodeId: string) => {
      const graph = useGraphStore.getState();
      if (graph.topologyLocked) return false;
      const current = levelView();
      const me = rectOf(current, nodeId, measured.current);
      const center = { x: me.x + me.w / 2, y: me.y + me.h / 2 };
      const op = ctx.operatorsById.get(current.nodes.find((n) => n.id === nodeId)?.op ?? '');
      if (!op) return false;
      // 已经有连线的节点不参与插入：它多半只是被挪到了别的连线附近
      if (current.edges.some((e) => e.from.node === nodeId || e.to.node === nodeId)) return false;

      for (const edge of current.edges) {
        const a = rectOf(current, edge.from.node, measured.current);
        const b = rectOf(current, edge.to.node, measured.current);
        const from = { x: a.x + a.w, y: a.y + a.h / 2 };
        const to = { x: b.x, y: b.y + b.h / 2 };
        const hit =
          segmentHitsRect(from, to, me) || distanceToSegment(center, from, to) <= EDGE_HIT_RADIUS;
        if (!hit) continue;

        // 有且仅有一对兼容端口时才插入。多于一对就没有唯一解，宁可不动。
        const ports = insertPortsFor(ctx, current, edge, nodeId);
        if (!ports) continue;
        graph.insertOnEdge(edge.id, nodeId, ports.inPort, ports.outPort);
        return true;
      }
      return false;
    },
    [ctx],
  );

  const onNodeDragStop: OnNodeDrag<LyNode> = useCallback(
    (_e, node) => {
      setGuides([]);
      setSnapping(true);
      useUiStore.getState().setHoverPaused(false);
      const graph = useGraphStore.getState();
      // 插进连线并进这次拖动的那一条撤销：以前先记「移动节点」、再记一条插入，Ctrl+Z 一次节点还插在线上
      const selection = useUiStore.getState().selectedNodes;
      const inserted =
        selection.size <= 1 &&
        dragged.current === node.id &&
        graph.batch('插入到连线中间', () => insertOnHoveredEdge(node.id));
      graph.commit(inserted ? '插入到连线中间' : undefined);
      if (inserted) useUiStore.getState().showToast('已插入到连线中间');
      dragged.current = null;
    },
    [insertOnHoveredEdge],
  );

  // -- 连线 ----------------------------------------------------------------
  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.source || !c.target || !c.sourceHandle || !c.targetHandle) return;
      const from = { node: c.source, port: c.sourceHandle };
      const to = { node: c.target, port: c.targetHandle };
      // 松在已接着线的输入上：给它换来源（顶掉原来那条），一条撤销
      const replacing = canConnectReplacing(ctx, levelView(), from, to);
      const verdict =
        replacing.ok && replacing.replaces
          ? replaceInto(replacing.replaces, from, to)
          : useGraphStore.getState().connect(from, to);
      if (!verdict.ok) {
        useUiStore.getState().showToast(verdict.reason, 'warn');
      } else {
        // 人自己接了一条：自动连线留下的候选高亮就完成了使命
        useUiStore.getState().clearAutoHint();
      }
    },
    [ctx],
  );

  /** 拖线开始：把「哪些端口能落」算一次存进 ui store，端口自己去读（P1 #20）。 */
  const onConnectStart = useCallback(
    (
      _e: unknown,
      params: { nodeId: string | null; handleId: string | null; handleType: string | null },
    ) => {
      if (!params.nodeId || !params.handleId) return;
      const current = levelView();
      const fromOutput = params.handleType === 'source';
      const ref = { node: params.nodeId, port: params.handleId };
      const compatible = fromOutput
        ? compatibleTargets(ctx, current, ref)
        : compatibleSources(ctx, current, ref);
      useUiStore.getState().beginConnection(
        { ...ref, side: fromOutput ? 'output' : 'input' },
        compatible,
        // 从输出往外拖时，已接着线的输入松上去是换来源
        fromOutput ? replaceableTargets(ctx, current, ref) : undefined,
      );
    },
    [ctx],
  );

  /** 拖到空白处松手 → 弹搜索面板，选中后自动接上（交互清单 P1 #18）。 */
  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      const ui = useUiStore.getState();
      const pending = ui.pendingFrom;
      ui.endConnection();
      if (reconnecting.current || state.isValid || !pending) return;
      const point =
        'clientX' in event
          ? { x: event.clientX, y: event.clientY }
          : { x: event.changedTouches[0]?.clientX ?? 0, y: event.changedTouches[0]?.clientY ?? 0 };
      const ref = { node: pending.node, port: pending.port };
      // React Flow 吸附到了一个端口（指针离它 24 px 以内）却没接上：同样只判那一个端口
      const snapped = state.toHandle;
      const drop =
        snapped?.id && snapped.nodeId
          ? dropOnPort(
              ctx,
              levelView(),
              ref,
              pending.side,
              { node: snapped.nodeId, port: snapped.id },
              snapped.type === 'source' ? 'output' : 'input',
            )
          : resolveDropOnNode(
              ctx,
              levelView(),
              ref,
              pending.side,
              point,
              wrapper.current?.ownerDocument ?? document,
            );
      if (drop.kind === 'connect') {
        const verdict = drop.replaces
          ? replaceInto(drop.replaces, drop.from, drop.to)
          : useGraphStore.getState().connect(drop.from, drop.to);
        if (verdict.ok) ui.clearAutoHint();
        else ui.showToast(verdict.reason, 'warn');
        return;
      }
      if (drop.kind === 'reject') ui.showToast(drop.reason, 'warn');
      if (drop.kind !== 'none') return;
      ui.openSearch({
        screen: point,
        flow: screenToFlowPosition(point),
        pendingFrom: ref,
        pendingSide: pending.side,
      });
    },
    [ctx, screenToFlowPosition],
  );

  const onReconnectStart = useCallback(() => {
    reconnected.current = false;
    reconnecting.current = true;
  }, []);

  /** 拖离输入端后落到别的端口上（交互清单 P1 #19）。 */
  const onReconnect = useCallback(
    (oldEdge: Edge, c: Connection) => {
      if (!c.target || !c.targetHandle) return;
      const graph = useGraphStore.getState();
      const to = { node: c.target, port: c.targetHandle };
      // 改接到一个已接着线的输入上：顶掉那条，与改接一起一条撤销
      const from = levelView().edges.find((e) => e.id === oldEdge.id)?.from;
      const replacing = from ? canConnectReplacing(ctx, levelView(), from, to) : null;
      const occupant = replacing?.ok ? replacing.replaces : null;
      const verdict = occupant
        ? graph.batch('改接连线', (cancel) => {
            graph.disconnect([occupant]);
            const v = graph.reconnectEdge(oldEdge.id, to);
            if (!v.ok) cancel();
            return v;
          })
        : graph.reconnectEdge(oldEdge.id, to);
      if (verdict.ok) reconnected.current = true;
      else useUiStore.getState().showToast(verdict.reason, 'warn');
    },
    [ctx],
  );

  /** 拖离之后落在空白处：断开并弹搜索面板，复用 #18 的通路。 */
  const onReconnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, edge: Edge) => {
      reconnecting.current = false;
      if (reconnected.current) {
        reconnected.current = false;
        return;
      }
      const graph = useGraphStore.getState();
      const from = levelView().edges.find((e) => e.id === edge.id)?.from;
      // 松在一个节点身上：改接到它唯一能接的那个端口（断开与接上一条撤销）；接不上、松回原处就不动原来那条
      if (from && 'clientX' in event) {
        const at = { x: event.clientX, y: event.clientY };
        const drop = resolveDropOnNode(
          ctx,
          levelView(),
          from,
          'output',
          at,
          wrapper.current?.ownerDocument ?? document,
        );
        if (drop.kind === 'connect') {
          graph.batch('改接连线', () => {
            // 松在已接着线的输入上：那条也顶掉（换来源）
            graph.disconnect(drop.replaces ? [edge.id, drop.replaces] : [edge.id]);
            graph.connect(drop.from, drop.to);
          });
          return;
        }
        if (drop.kind === 'reject') useUiStore.getState().showToast(drop.reason, 'warn');
        if (drop.kind !== 'none') return;
      }
      graph.disconnect([edge.id]);
      if (!from || !('clientX' in event)) return;
      const point = { x: event.clientX, y: event.clientY };
      useUiStore.getState().openSearch({
        screen: point,
        flow: screenToFlowPosition(point),
        pendingFrom: from,
        pendingSide: 'output',
      });
    },
    [ctx, screenToFlowPosition],
  );

  /** 拖线过程中实时判定能不能落。这是「手感」那一层，
   *  权威校验仍然在 C++ 侧（docs/architecture.md）。 */
  const isValidConnection = useCallback(
    (c: Connection | Edge) => {
      const source = 'source' in c ? c.source : null;
      const target = 'target' in c ? c.target : null;
      const sourceHandle = 'sourceHandle' in c ? c.sourceHandle : null;
      const targetHandle = 'targetHandle' in c ? c.targetHandle : null;
      if (!source || !target || !sourceHandle || !targetHandle) return false;
      // 已接着线的输入也算能落：松上去是换来源（onConnect 顶掉原来那条）
      return canConnectReplacing(
        ctx,
        levelView(),
        { node: source, port: sourceHandle },
        { node: target, port: targetHandle },
      ).ok;
    },
    [ctx],
  );

  // -- hover（docs/motion-plan.md H2 / H3）。纯 UI 状态，进 ui store 不进 doc -------
  const onNodeMouseEnter = useCallback((_e: React.MouseEvent, node: { id: string }) => {
    useUiStore.getState().setHoverNode(node.id);
  }, []);
  const onNodeMouseLeave = useCallback(() => {
    useUiStore.getState().setHoverNode(null);
  }, []);
  const onEdgeMouseEnter = useCallback((_e: React.MouseEvent, edge: Edge) => {
    if (!edge.sourceHandle || !edge.targetHandle) return;
    useUiStore.getState().setHoverEdge({
      id: edge.id,
      from: { node: edge.source, port: edge.sourceHandle },
      to: { node: edge.target, port: edge.targetHandle },
    });
  }, []);
  const onEdgeMouseLeave = useCallback(() => {
    useUiStore.getState().setHoverEdge(null);
  }, []);
  // 节点 hover 时淡化不相关的边（H2）：画布上挂一个 data-node-hover，CSS 用 stroke-opacity 统一淡化，
  // 只有相关的那几条边自己重渲染（FlowEdge）。不经 React state：这只是一个视觉开关，
  // 开关一次 GraphCanvas 整个重渲染不值得；状态没变时也不碰 DOM（每次写属性都会让样式重算）
  useEffect(() => {
    let on = false;
    const apply = (s: {
      hoverNodeId: string | null;
      pendingFrom: unknown;
      hoverPaused: boolean;
    }) => {
      const next = s.hoverNodeId != null && !s.pendingFrom && !s.hoverPaused;
      if (next === on) return;
      on = next;
      const el = wrapper.current;
      if (!el) return;
      if (on) el.setAttribute('data-node-hover', '');
      else el.removeAttribute('data-node-hover');
    };
    apply(useUiStore.getState());
    return useUiStore.subscribe(apply);
  }, []);

  // 框选期间不淡化（H2）：拖出来的框会扫过一大片节点
  const onSelectionStart = useCallback(() => {
    setSelecting(true);
    useUiStore.getState().setHoverPaused(true);
  }, []);
  const onSelectionEnd = useCallback(() => {
    setSelecting(false);
    useUiStore.getState().setHoverPaused(false);
    // 追加框选完：React Flow 框选时把框外节点的内部状态直接改成未选中（getSelectionChanges 带 mutate），
    // 留下来的那几个我们没取消选中、节点对象没变，它不重建 —— 内部一直当它们没选中：选区框不含它们，拖选区也不带它们。
    // 从映射缓存里拿掉，下一轮换成新对象，React Flow 照 selected: true 重建
    const kept = keepSelected.current;
    if (kept && kept.nodes.size > 0) {
      for (const id of kept.nodes) mapping.current.nodes.delete(id);
      setResyncTick((t) => t + 1);
    }
  }, [keepSelected]);

  // -- 双击：空白处开搜索面板，连线中点插一个 reroute，子图节点进去 ----------
  const onDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.classList.contains('react-flow__pane')) return;
      if (useGraphStore.getState().topologyLocked) return;
      useUiStore.getState().openSearch({
        screen: { x: e.clientX, y: e.clientY },
        flow: screenToFlowPosition({ x: e.clientX, y: e.clientY }),
      });
    },
    [screenToFlowPosition],
  );

  const enterSubgraph = useCallback(
    (nodeId: string) => {
      const current = levelView();
      const node = current.nodes.find((n) => n.id === nodeId);
      const subgraphId = node ? subgraphIdOf(node.op) : null;
      if (!subgraphId) return false;
      useUiStore.getState().enterSubgraph({ nodeId, subgraphId });
      setTimeout(
        () => void fitView({ duration: viewportMs(motionOn), maxZoom: 1, padding: 0.22 }),
        60,
      );
      return true;
      // fitView 的引用是稳定的（useReactFlow 返回的都是），列进依赖只是为了 lint
    },
    [fitView, motionOn],
  );

  // 诊断、子图节点上的错误文字点进来（ui.revealNode）：等这一层画出来，把那个节点移进视野。
  // 不放大过 1:1 —— 只框一个节点的话 fitView 会把它放得满屏
  const revealRequest = useUiStore((s) => s.revealRequest);
  // 键盘沿连线走时那次平移的终点（动画还没走完时下一步按它算）
  const followTarget = useRef<{ x: number; y: number; zoom: number } | null>(null);
  useEffect(() => {
    if (!revealRequest) return;
    if (revealRequest.follow) {
      // 键盘沿连线走（ui.followNode）：只挪最少的一点把它移进视野（不缩放，走长链时画面不来回跳），移到了再把焦点给它 ——
      // 只渲染视野里的节点时它这时才挂上；先给焦点的话 React Flow 自己的「聚焦即平移」会把我们的动画打断
      const id = revealRequest.nodeId;
      const host = wrapper.current;
      const box = host?.getBoundingClientRect();
      // 画布收起来了（参数面板 / 预览最大化）：只换选中，不挪、不抢焦点（不然方向键会在看不见的地方挪节点）
      if (!host || !box || box.width < 1 || box.height < 1) return;
      const doc = host.ownerDocument;
      const focusedBefore = doc.activeElement;
      const pane = { width: box.width, height: box.height };
      const rect = rectOf(levelView(), id, measured.current);
      // 上一次的平移还在动画里：按它的终点算，不按半路上的那一帧（不然算出来不用挪，等它停下新节点反倒出了视野）
      const view = followTarget.current ?? getViewport();
      const inset = {
        top: 40 + (useUiStore.getState().path.length > 0 ? 32 : 0),
        right: 40,
        bottom: 40,
        left: 40,
      };
      let center = revealShift(view, pane, rect, inset);
      // 右下角的小地图不透明：挪完压在它底下就再往上让一让
      const mm = host.querySelector('.react-flow__minimap')?.getBoundingClientRect();
      if (mm && mm.width > 0) {
        const final = center
          ? { x: pane.width / 2 - center.x * view.zoom, y: pane.height / 2 - center.y * view.zoom }
          : view;
        const sx = rect.x * view.zoom + final.x;
        const sy = rect.y * view.zoom + final.y;
        const hit =
          sx < mm.right - box.left &&
          sx + rect.w * view.zoom > mm.left - box.left &&
          sy < mm.bottom - box.top &&
          sy + rect.h * view.zoom > mm.top - box.top;
        if (hit)
          center = revealShift(view, pane, rect, {
            ...inset,
            bottom: Math.max(inset.bottom, box.bottom - mm.top + 8),
          });
      }
      let cancelled = false;
      void (async () => {
        if (center) {
          const target = {
            x: pane.width / 2 - center.x * view.zoom,
            y: pane.height / 2 - center.y * view.zoom,
            zoom: view.zoom,
          };
          followTarget.current = target;
          await setCenter(center.x, center.y, { zoom: view.zoom, duration: viewportMs(motionOn) });
          if (followTarget.current === target) followTarget.current = null;
        }
        for (let i = 0; i < 30 && !cancelled; i += 1) {
          // 这期间焦点被别的接走了（开了搜索、查找节点、改名框）：不抢回来。落回编辑器根元素（画布的祖先）的不算 ——
          // 搜索弹层选完一关，焦点先掉回 body、再被根元素收回去
          const active = doc.activeElement;
          if (
            active !== focusedBefore &&
            active !== doc.body &&
            !(active && (host.contains(active) || active.contains(host)))
          )
            return;
          const el = host.querySelector<HTMLElement>(
            `.react-flow__node[data-id="${CSS.escape(id)}"]`,
          );
          if (el) {
            el.focus({ preventScroll: true });
            // 刚加的节点量出大小之前是 visibility: hidden，focus 不生效：下一帧再试
            if (doc.activeElement === el) return;
          }
          await new Promise((r) => requestAnimationFrame(r));
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(() => {
      void fitView({
        nodes: [{ id: revealRequest.nodeId }],
        duration: viewportMs(motionOn),
        maxZoom: 1,
        padding: 0.6,
      });
    }, 60);
    return () => clearTimeout(timer);
  }, [revealRequest, fitView, motionOn, getViewport, setCenter]);

  const onNodeDoubleClick = useCallback(
    (e: React.MouseEvent, node: { id: string }) => {
      // 双击标题改名的事件先冒泡到这里，标题那一片已经 stopPropagation 过了
      if (enterSubgraph(node.id)) e.stopPropagation();
    },
    [enterSubgraph],
  );

  const insertReroute = useCallback(
    (edgeId: string, screen: { x: number; y: number }) => {
      const graph = useGraphStore.getState();
      const at = screenToFlowPosition(screen);
      // 加节点与插进连线一条撤销（以前两条：Ctrl+Z 一次，连线回来了、reroute 还孤零零地留着）
      const id = graph.batch('插入 Reroute', (cancel) => {
        const added = graph.addNode(REROUTE_OP, { x: at.x - 40, y: at.y - 20 });
        if (added && !graph.insertOnEdge(edgeId, added, 'in', 'out')) {
          cancel();
          return null;
        }
        return added;
      });
      if (id) useUiStore.getState().setSelection([id], []);
    },
    [screenToFlowPosition],
  );

  const openPeek = useCallback((edgeId: string, screen: { x: number; y: number }) => {
    const ui = useUiStore.getState();
    const edge = levelView().edges.find((e) => e.id === edgeId);
    if (!edge) return;
    const peek = usePeekStore.getState();
    const existing = findWindowForEdge(peek.windows, edgeId, ui.path);
    if (existing) {
      peek.focus(existing.id);
      flashPeek(wrapper.current, existing.id);
      return;
    }
    const rect = wrapper.current?.getBoundingClientRect();
    const at = { x: screen.x + 12, y: screen.y + 12 };
    const doc = useGraphStore.getState().doc;
    peek.open({
      edgeId,
      path: ui.path,
      from: edge.from,
      screen: rect ? clampPeekScreen(rect, at, PEEK_DEFAULT_SIZE) : at,
      view: defaultViewFor(peekSourceOf(doc, ui.path, edge.from).type),
    });
  }, []);

  const onEdgeDoubleClick = useCallback(
    (e: React.MouseEvent, edge: Edge) => {
      e.stopPropagation();
      openPeek(edge.id, { x: e.clientX, y: e.clientY });
    },
    [openPeek],
  );

  // -- 右键菜单（交互清单 P1 #24 #25 #27 + P2 #31）--------------------------
  const onNodeContextMenu = useCallback((e: React.MouseEvent, node: { id: string }) => {
    e.preventDefault();
    // 右键的节点如果不在选区里，就先把它选上 —— 否则菜单里的动作作用于谁很含糊
    const ui = useUiStore.getState();
    let before: ContextMenuState['before'] = null;
    if (!ui.selectedNodes.has(node.id)) {
      before = { nodes: [...ui.selectedNodes], edges: [...ui.selectedEdges] };
      ui.setSelection([node.id], []);
    }
    setEdgeMenu(null);
    setPaneMenu(null);
    setMenu({ nodeId: node.id, x: e.clientX, y: e.clientY, before });
  }, []);

  const onEdgeContextMenu = useCallback((e: React.MouseEvent, edge: Edge) => {
    e.preventDefault();
    setMenu(null);
    setPaneMenu(null);
    setEdgeMenu({ edgeId: edge.id, x: e.clientX, y: e.clientY });
  }, []);

  const onCanvasContextMenu = useCallback((e: React.MouseEvent) => {
    if (!(e.target instanceof Element) || !e.target.classList.contains('react-flow__pane')) return;
    e.preventDefault();
    setMenu(null);
    setEdgeMenu(null);
    setPaneMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const closeMenu = useCallback(() => {
    setMenu(null);
    setEdgeMenu(null);
    setPaneMenu(null);
  }, []);
  // 预览最大化之后画布看不见：右键菜单是 fixed 定位的，会浮在预览上面
  const viewerMax = useUiStore((s) => s.viewerMaximized);
  useEffect(() => {
    if (viewerMax) closeMenu();
  }, [viewerMax, closeMenu]);

  const onPaneClick = useCallback(() => {
    closeMenu();
    useUiStore.getState().clearAutoHint();
  }, [closeMenu]);

  // 右键菜单开着时：Esc 收起（并且只收起菜单 —— 以前 Esc 照样落到「退出子图」上，菜单还悬在那儿）；
  // 在菜单外面按下鼠标收起（以前只有点画布才收，点工具栏、检查器它留着）；滚轮缩放画布也收起（菜单是按屏幕坐标摆的，
  // 画布一动它就对不上节点了）
  const menuOpen = menu !== null || edgeMenu !== null || paneMenu !== null;
  useEffect(() => {
    if (!menuOpen) return;
    const owner = wrapper.current?.ownerDocument ?? document;
    const outside = (target: EventTarget | null) =>
      !(target instanceof Element && target.closest('.ctxmenu'));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    };
    const onPointer = (e: PointerEvent) => {
      if (outside(e.target)) closeMenu();
    };
    const onWheel = (e: WheelEvent) => {
      if (outside(e.target)) closeMenu();
    };
    owner.addEventListener('keydown', onKey, true);
    owner.addEventListener('pointerdown', onPointer, true);
    owner.addEventListener('wheel', onWheel, true);
    return () => {
      owner.removeEventListener('keydown', onKey, true);
      owner.removeEventListener('pointerdown', onPointer, true);
      owner.removeEventListener('wheel', onWheel, true);
    };
  }, [menuOpen, closeMenu]);

  // -- 从面板拖算子 / 片段进来 ------------------------------------------------
  const onDragOver = useCallback((e: React.DragEvent) => {
    const types = e.dataTransfer.types;
    if (!types.includes(OPERATOR_DND_MIME) && !types.includes(SNIPPET_DND_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (rejectIfTopologyLocked()) return;
      const position = screenToFlowPosition({ x: e.clientX, y: e.clientY });
      const snippetId = e.dataTransfer.getData(SNIPPET_DND_MIME);
      if (snippetId) {
        e.preventDefault();
        insertSnippetById(snippetId, position);
        return;
      }
      const opId = e.dataTransfer.getData(OPERATOR_DND_MIME);
      if (!opId) return;
      e.preventDefault();
      // 松在一条连线上：插到它中间（加节点与插入一条撤销）。以前照样按类型自动连线 —— 新节点接到上游，
      // 下游还连着原来那条线；接上了的节点再拖到线上也插不进（已有连线的不参与），只能自己断线重接
      const edgeId = edgeAt(wrapper.current, { x: e.clientX, y: e.clientY });
      // 插不进（没有唯一的一对端口）就照旧加节点、自动连线
      if (edgeId && insertIntoEdge(opId, edgeId, position)) {
        useUiStore.getState().showToast('已插入到连线中间');
        return;
      }
      addNodeWithAutoConnect(opId, position);
    },
    [screenToFlowPosition],
  );

  return (
    <div
      className="canvas"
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
        <div className="canvas__gesture-hint" data-testid="canvas-gesture-hint">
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
          <div className="canvas__guides" data-testid="align-guides" data-count={guides.length}>
            {guides.map((g, i) => (
              <div
                key={`${g.axis}${i}`}
                className={`canvas__guide canvas__guide--${g.axis}`}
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
          <div className="canvas__ghosts" ref={ghostLayer} />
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
