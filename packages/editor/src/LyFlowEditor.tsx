import { ReactFlowProvider, useReactFlow } from '@lyflow/react-flow';
import { MotionConfig } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { BottomDrawer } from './components/BottomDrawer';
import { GraphCanvas } from './components/GraphCanvas';
import { Inspector } from './components/Inspector';
import { NodePalette } from './components/NodePalette';
import { Modal } from './components/Modal';
import { NodeFinder } from './components/NodeFinder';
import { NodeSearch } from './components/NodeSearch';
import { ParamPanel } from './components/ParamPanel';
import { ShortcutPanel } from './components/ShortcutPanel';
import { StatusBar } from './components/StatusBar';
import { Toast } from './components/Toast';
import { Toolbar } from './components/Toolbar';
import { Viewer3D } from './components/Viewer3D';
import { FlowTabs, type FlowWindowChrome } from './components/FlowTabs';
import { NavigationRail, type NavigationPanel } from './components/NavigationRail';
import { WorkspaceLibrary } from './components/WorkspaceLibrary';
import { usePaneLayout } from './hooks/usePaneLayout';
import { useShortcuts } from './hooks/useShortcuts';
import { useHostGraph } from './hooks/useHostGraph';
import { useRootFocus } from './hooks/useRootFocus';
import { useWorkspaceBackup } from './hooks/useWorkspaceBackup';
import { useWorkspaceSync } from './hooks/useWorkspaceSync';
import { openSourceFor } from './lib/autosave';
import { restorePeekLayout } from './lib/peekLayout';
import { saveCurrent } from './lib/saveFlow';
import { askChoice, askText } from './lib/modal';
import { resumeWorkspaceBackups } from './lib/workspaceRecovery';
import {
  startFlowTabs,
  useFlowTabsStore,
  prepareNewTab,
  switchTab,
  closeTab,
  findFlowByPath,
  withFlowOperation,
} from './store/flowTabs';
import { copyExample, loadDocFrom, pickOpenPath, readBackup, rememberFile } from './lib/files';
import { initialLayout, layoutGraph, NODE_FALLBACK_SIZE, needsInitialLayout } from './lib/layout';
import {
  MotionEnabledContext,
  useMotionEnabled,
  usePrefersReducedMotion,
  viewportMs,
  withLayoutTransition,
} from './lib/motion';
import { fullId, levelOf } from './lib/subgraph';
import { useCacheStore } from './store/cache';
import { cancelCurrentRun, restartRun, setRunSceneId, startRun } from './store/execution';
import { useGraphStore } from './store/graph';
import { useManifestStore } from './store/manifest';
import { loadRecipesFor, restoreRecipeAutosave } from './store/recipeFiles';
import { useUiStore } from './store/ui';
import { keyHint } from './lib/keymap';
import { setTransport, type ExampleInfo, type Transport } from './transport';
import { setDialogs, type EditorDialogs } from './lib/dialogs';
import { hasRelativePathParam } from './lib/params';
import { branchSlot } from './lib/placement';
import { FIT_SELECTION_OPTIONS, FIT_VIEW_OPTIONS } from './lib/viewportHandle';
import type { GraphDoc } from './types/graph';
import { errorMessage } from './lib/errors';
import { ROOT_CLASS } from './lib/root';

import './styles.css';
import './styles.editor.css';
import './styles.peek.css';
import './styles.blocks.css';
import './styles.toolbar.css';
import './styles.workspace.css';

function qingTheme(theme: Record<string, string> | undefined): React.CSSProperties | undefined {
  if (!theme) return undefined;
  const roles: Record<string, string> = {
    '--lyflow-bg-0': '--surface',
    '--lyflow-bg-1': '--surface-low',
    '--lyflow-bg-2': '--surface-mid',
    '--lyflow-bg-3': '--surface-high',
    '--lyflow-fg-0': '--on-surface',
    '--lyflow-fg-1': '--on-surface-variant',
    '--lyflow-border': '--outline-variant',
    '--lyflow-border-strong': '--outline',
    '--lyflow-accent': '--primary',
    '--lyflow-accent-dim': '--primary-container',
    '--lyflow-ok': '--ok',
    '--lyflow-warn': '--warn',
    '--lyflow-danger': '--ng',
    '--lyflow-recipe': '--tertiary',
    '--lyflow-radius': '--r-md',
    '--lyflow-mono': '--font-mono',
  };
  const mapped = Object.fromEntries(
    Object.entries(theme)
      .filter(([key]) => key in roles)
      .map(([key, value]): [string, string] => [roles[key]!, value]),
  );
  return { ...mapped, ...theme };
}

function Workspace({
  graphPath,
  onDocChange,
  className,
  theme,
  windowChrome,
  topologyLocked: lockProp,
}: WorkspaceProps) {
  const { screenToFlowPosition, flowToScreenPosition, fitView, getNodes } = useReactFlow();
  const root = useRef<HTMLDivElement>(null);
  // 关动效时视口也一步到位（A4）：适配视图、整理之后的 fitView 都不带过渡
  const motionOn = useMotionEnabled();
  const fitMs = viewportMs(motionOn);
  const panel = useUiStore((s) => s.paramPanel);
  const viewerMax = useUiStore((s) => s.viewerMaximized);
  const drawer = useUiStore((s) => s.drawer);
  const [navigation, setNavigation] = useState<NavigationPanel>('nodes');
  const flowTabs = useFlowTabsStore((s) => s.tabs);
  const activeFlow = useFlowTabsStore((s) => s.activeId);
  const flowBusy = useFlowTabsStore((s) => s.switching);
  const paletteWanted = navigation !== null && lockProp !== true;
  const { rightCol, viewerBox, ...layout } = usePaneLayout(root, panel, paletteWanted);
  // 窗口太窄、侧栏自动收起：导航栏按收起显示，用户选的面板与记住的宽度不动，加宽窗口后照原样回来
  const paletteSqueezed = paletteWanted && layout.paletteWidth === null;

  useEffect(() => {
    resumeWorkspaceBackups();
    return startFlowTabs();
  }, []);

  // 拓扑锁写进 graph store（各个改结构的动作在那里拒）。layout effect：画出来之前就锁上（面板不闪一下），
  // 也排在下面「打开宿主给的图」之前 —— 打开时的迁移要按锁判
  const lockWanted = lockProp === true;
  useLayoutEffect(() => {
    useGraphStore.getState().setTopologyLocked(lockWanted);
    if (lockWanted) useUiStore.getState().closeSearch();
  }, [lockWanted]);
  const topologyLocked = useGraphStore((s) => s.topologyLocked);

  // 粘贴和搜索面板要知道往哪儿放。跟着鼠标走比总是放在画布中心自然得多。
  const cursor = useRef({ x: 0, y: 0 });
  const onMouseMove = useCallback((e: React.MouseEvent) => {
    cursor.current = { x: e.clientX, y: e.clientY };
  }, []);
  /** 粘贴、Tab 搜索落在哪：鼠标在画布上就跟着鼠标；不在（停在检查器、工具栏上，或者还没动过）就落在画布中间。
   *  以前一律照鼠标的位置算 —— 在检查器上按 Ctrl+V，节点粘到了检查器底下，画布上看不见。 */
  const canvasPoint = useCallback(() => {
    const c = cursor.current;
    const pane = root.current?.querySelector('.react-flow')?.getBoundingClientRect();
    if (!pane || pane.width === 0) return c;
    const inside = c.x >= pane.left && c.x <= pane.right && c.y >= pane.top && c.y <= pane.bottom;
    return inside
      ? c
      : { x: Math.round(pane.left + pane.width / 2), y: Math.round(pane.top + pane.height / 2) };
  }, []);

  const loadManifest = useManifestStore((s) => s.load);
  const manifestStatus = useManifestStore((s) => s.status);
  const manifestError = useManifestStore((s) => s.error);

  useEffect(() => {
    void loadManifest();
  }, [loadManifest]);

  useWorkspaceSync();
  useWorkspaceBackup({ manifestStatus, activeFlow, flowBusy, fitView, fitMs });

  // -- 打开文件的公共尾巴：缺坐标就布局、记最近文件 ------------------------------
  // 旧图原样打开（AGENTS.md「分层与旧图处理」）：需要迁移的节点由实时校验标红，用户手动修改
  const afterOpen = useCallback(
    async (doc: GraphDoc, path: string) => {
      const graph = useGraphStore.getState();
      const ui = useUiStore.getState();
      graph.loadDoc(doc, path);
      ui.clearSelection();
      ui.setPath([]);
      restorePeekLayout(path);

      // 脚本生成的图必须能打开（graph-doc.md 的承诺）。只排缺坐标的，永远不覆盖用户摆好的位置（E8）。
      // 不记撤销、不算改动（2026-10-04 拍板）
      const loaded = useGraphStore.getState().doc;
      if (needsInitialLayout(loaded)) {
        useGraphStore.getState().layoutLoaded(initialLayout(loaded));
        setTimeout(() => void fitView({ ...FIT_VIEW_OPTIONS, duration: fitMs }), 50);
      }
      await rememberFile(path);
      ui.showToast(`已打开 ${doc.nodes.length} 个节点`);
    },
    [fitView, fitMs],
  );

  const openPath = useCallback(
    async (path: string) => {
      const ui = useUiStore.getState();
      const existing = findFlowByPath(path);
      if (existing) {
        await switchTab(existing);
        return;
      }
      try {
        const source = await withFlowOperation(async () => {
          const from = await openSourceFor(path);
          if (from === null) return null;
          const loaded = from === 'backup' ? await readBackup(path) : await loadDocFrom(path);
          return { loaded, restored: from === 'backup' };
        });
        if (!source) return;
        const change = prepareNewTab({ reuseEmpty: true });
        if (!change) return;
        try {
          await afterOpen(source.loaded.doc, path);
          await loadRecipesFor(path);
          if (source.restored) {
            useGraphStore.getState().markUnsaved();
            await restoreRecipeAutosave();
          }
          change.commit();
          if (source.restored) ui.showToast('已从自动备份恢复，记得保存');
        } catch (error) {
          change.cancel();
          throw error;
        }
      } catch (e) {
        ui.showToast(errorMessage(e), 'warn');
      }
    },
    [afterOpen],
  );

  const doSave = useCallback(async (forcePicker: boolean) => {
    await withFlowOperation(() => saveCurrent(forcePicker));
  }, []);

  const doRename = useCallback(async (id: string) => {
    if (!(await switchTab(id))) return;
    const finished = await withFlowOperation(async () => {
      const graph = useGraphStore.getState();
      const answer = await askText({
        title: '重命名工作流',
        value: graph.doc.name ?? '',
        placeholder: '输入工作流名称',
        okLabel: '重命名',
        validate: (value) => (value.trim() ? null : '请输入工作流名称'),
      });
      if (
        answer &&
        useFlowTabsStore.getState().activeId === id &&
        useGraphStore.getState().epoch === graph.epoch
      )
        useGraphStore.getState().setName(answer.value.trim());
      return true;
    });
    if (finished && useFlowTabsStore.getState().activeId === id)
      root.current
        ?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true });
  }, []);

  const doOpen = useCallback(async () => {
    try {
      const path = await withFlowOperation(() => pickOpenPath());
      if (path) await openPath(path);
    } catch (e) {
      useUiStore.getState().showToast(errorMessage(e), 'warn');
    }
  }, [openPath]);

  const doOpenRecent = useCallback((path: string) => openPath(path), [openPath]);

  const doOpenExample = useCallback(
    async (example: ExampleInfo, reset: boolean) => {
      const ui = useUiStore.getState();
      try {
        if (reset) {
          if (findFlowByPath(example.path)) {
            ui.showToast(`「${example.title}」正开着，先关掉它的标签页再恢复原样`, 'warn');
            return;
          }
          const choice = await askChoice({
            title: '恢复示例原样',
            message: `用附带的原件覆盖「${example.title}」的副本，副本里保存过的改动会丢失。`,
            items: [example.path],
            choices: [
              { id: 'reset', label: '恢复原样', tone: 'danger' },
              { id: 'cancel', label: '取消' },
            ],
          });
          if (choice !== 'reset') return;
        }
        await openPath(await copyExample(example.id, reset));
      } catch (e) {
        ui.showToast(errorMessage(e), 'warn');
      }
    },
    [openPath],
  );

  const doNew = useCallback(async () => {
    const change = prepareNewTab();
    if (!change) return;
    try {
      useGraphStore.getState().newDoc();
      useUiStore.getState().clearSelection();
      useCacheStore.getState().reset();
      await loadRecipesFor(null);
      change.commit();
    } catch (error) {
      change.cancel();
      useUiStore.getState().showToast(errorMessage(error), 'warn');
    }
  }, []);

  // -- 运行 -----------------------------------------------------------------
  const doRun = useCallback(async (targets?: string[], exactTargets = false) => {
    const graph = useGraphStore.getState();
    const ui = useUiStore.getState();
    if (graph.doc.nodes.length === 0) {
      ui.showToast('图是空的，先加几个节点', 'warn');
      return;
    }
    // 相对路径参数是相对图文件所在目录解析的，没保存过就没有那个目录。
    // 在这里挡下来，比让 core 报「文件不存在: samples/bin.pcd」清楚得多。
    if (
      !graph.filePath &&
      hasRelativePathParam(graph.doc, useManifestStore.getState().operatorsById)
    ) {
      ui.showToast('图里有相对路径参数，请先保存图（相对路径以图文件所在目录为基准）', 'warn');
      return;
    }
    try {
      // 目标是**展开后**的路径 id：在子图里点「运行到此节点」也要说得清是哪一个（F2）
      const path = useUiStore.getState().path;
      const full = targets?.map((t) => fullId(path, t));
      await startRun(graph.doc, graph.filePath, { targets: full, exactTargets });
    } catch (e) {
      ui.showToast(errorMessage(e), 'warn');
    }
  }, []);

  const doCancel = useCallback(async () => {
    try {
      await cancelCurrentRun();
    } catch (e) {
      useUiStore.getState().showToast(errorMessage(e), 'warn');
    }
  }, []);

  const doLayout = useCallback(() => {
    const graph = useGraphStore.getState();
    const ui = useUiStore.getState();
    // 整理是给画布看的：预览最大化着就先还原
    ui.setViewerMaximized(false);
    const level = levelOf(graph.doc, ui.path);
    const view = { ...graph.doc, nodes: level.nodes, edges: level.edges };
    const moves = layoutGraph(view, ui.selectedNodes.size > 1 ? { only: ui.selectedNodes } : {});
    // 用户触发的整理才过渡（docs/motion-plan.md N4）；打开文件时的初始布局照旧一步到位
    withLayoutTransition(() => graph.applyLayout(moves));
    setTimeout(() => void fitView({ ...FIT_VIEW_OPTIONS, duration: fitMs }), 50);
  }, [fitView, fitMs]);

  const handlers = useMemo(
    () => ({
      onSave: () => void doSave(false),
      onSaveAs: () => void doSave(true),
      onOpen: () => void doOpen(),
      onNew: () => void doNew(),
      onRun: () => void doRun(),
      onRerun: () => {
        const graph = useGraphStore.getState();
        // 与 F5 同一道关：没存过盘的图里有相对路径参数，先说清楚，不让 core 报「文件不存在」
        if (
          !graph.filePath &&
          hasRelativePathParam(graph.doc, useManifestStore.getState().operatorsById)
        ) {
          useUiStore
            .getState()
            .showToast('图里有相对路径参数，请先保存图（相对路径以图文件所在目录为基准）', 'warn');
          return;
        }
        void restartRun(graph.doc, graph.filePath).catch((e: unknown) => {
          useUiStore.getState().showToast(errorMessage(e), 'warn');
        });
      },
      onCancel: () => void doCancel(),
      onRunToNode: (nodeId: string) => void doRun([nodeId]),
      onRunToSelected: () => {
        const ids = [...useUiStore.getState().selectedNodes];
        if (ids.length === 0) {
          useUiStore.getState().showToast('先按住 Ctrl 拖动框选节点，再运行选中', 'warn');
          return;
        }
        void doRun(ids, true);
      },
      onLayout: doLayout,
      onFitView: () => void fitView({ ...FIT_VIEW_OPTIONS, duration: fitMs }),
      onFitSelection: () => {
        const ids = [...useUiStore.getState().selectedNodes];
        if (ids.length === 0) {
          useUiStore.getState().showToast('先选中节点再按 F', 'warn');
          return;
        }
        // 只选了一个时别放大到糊满屏幕：maxZoom 与「打开到出错的节点」同一档
        void fitView({
          ...FIT_SELECTION_OPTIONS,
          nodes: ids.map((id) => ({ id })),
          duration: fitMs,
        });
      },
      cursorFlowPosition: () => screenToFlowPosition(canvasPoint()),
      cursorScreenPosition: canvasPoint,
      branchSlot: (nodeId: string, size?: { h: number }) => {
        // 量过的大小优先；只渲染视野里的节点时视野外的没量过，按默认的估
        const rect = (n: {
          position: { x: number; y: number };
          measured?: { width?: number; height?: number };
        }) => ({
          x: n.position.x,
          y: n.position.y,
          w: n.measured?.width ?? NODE_FALLBACK_SIZE.width,
          h: n.measured?.height ?? NODE_FALLBACK_SIZE.height,
        });
        const nodes = getNodes();
        const anchor = nodes.find((n) => n.id === nodeId);
        if (!anchor) return null;
        const flow = branchSlot(
          rect(anchor),
          nodes.filter((n) => n.id !== nodeId).map(rect),
          undefined,
          size,
        );
        return { flow, screen: flowToScreenPosition(flow) };
      },
    }),
    [
      doSave,
      doOpen,
      doNew,
      doRun,
      doCancel,
      doLayout,
      fitView,
      fitMs,
      screenToFlowPosition,
      flowToScreenPosition,
      getNodes,
      canvasPoint,
    ],
  );

  useShortcuts(handlers, root);

  useRootFocus(root);
  useHostGraph(graphPath, openPath, onDocChange);

  // 关动效时 CSS 那一半靠根上的 lyflow-motion-off（系统设置另有 @media 兜底，见 styles.motion.css）
  const rootClass = [
    ROOT_CLASS,
    'qs-scheme-dark',
    motionOn ? '' : 'lyflow-motion-off',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rootClass}
      ref={root}
      tabIndex={-1}
      data-motion={motionOn ? 'on' : 'off'}
      data-flow-busy={flowBusy ? '1' : undefined}
      style={qingTheme(theme)}
      onMouseMove={onMouseMove}
    >
      <FlowTabs
        windowChrome={windowChrome}
        tabs={flowTabs.map((tab) => ({
          id: tab.id,
          title: tab.title,
          dirty: tab.dirty,
          path: tab.filePath ?? undefined,
        }))}
        activeId={activeFlow}
        disabled={flowBusy}
        onNew={handlers.onNew}
        onSelect={(id) => void switchTab(id)}
        onClose={(id) => void closeTab(id)}
        onRename={(id) => void doRename(id)}
      />
      <Toolbar
        onSave={handlers.onSave}
        onSaveAs={handlers.onSaveAs}
        onRename={() => void doRename(activeFlow)}
        onRun={handlers.onRun}
        onRerun={handlers.onRerun}
        onCancel={handlers.onCancel}
      />

      <main
        className={`lyflow__body${viewerMax ? ' lyflow-is-viewer-max' : panel.open && panel.maximized ? ' lyflow-is-panel-max' : ''}`}
        data-viewer-max={viewerMax ? '1' : undefined}
      >
        <NavigationRail
          workspaceVisible={!topologyLocked}
          active={paletteSqueezed ? null : navigation}
          onSelect={(next) => {
            if (next !== null) {
              useUiStore.getState().setViewerMaximized(false);
              if (panel.maximized) useUiStore.getState().setParamPanelMaximized(false);
            }
            setNavigation(next);
            // 窄窗口里点开侧栏：仍收着（不挤参数面板），记下要开哪个，加宽后展开。
            // 按此刻的宽度判断，不看 paletteSqueezed：侧栏原先关着时它还是 false
            if (next !== null && lockProp !== true && !layout.paletteFits()) {
              useUiStore
                .getState()
                .showToast(
                  next === 'nodes'
                    ? `窗口太窄，节点面板放不下，加宽窗口后自动展开；按 ${keyHint('search')} 搜索添加算子`
                    : '窗口太窄，工作流面板放不下，加宽窗口后自动展开',
                  'warn',
                );
            }
          }}
          parametersOpen={panel.open}
          logsOpen={drawer !== null}
          onParameters={() => useUiStore.getState().toggleParamPanel()}
          onLogs={() => useUiStore.getState().toggleDrawer()}
          onHelp={() => useUiStore.getState().setHelpOpen(true)}
        />
        <aside
          className="lyflow__sidebar qs-panel"
          style={{
            width: layout.paletteWidth ?? undefined,
            display: layout.paletteWidth === null || topologyLocked ? 'none' : undefined,
          }}
        >
          <div
            className="lyflow__sidebar-content"
            style={{ display: navigation === 'nodes' ? undefined : 'none' }}
          >
            {manifestStatus === 'loading' && <p className="lyflow__hint">正在读取算子描述…</p>}
            {manifestStatus === 'error' && (
              <div className="lyflow__error">
                <strong>读不到算子描述</strong>
                <p>{manifestError}</p>
                <button type="button" onClick={() => void loadManifest()}>
                  重试
                </button>
              </div>
            )}
            {manifestStatus === 'ready' && <NodePalette onClose={() => setNavigation(null)} />}
          </div>
          {navigation === 'flows' && (
            <WorkspaceLibrary
              tabs={flowTabs.map((tab) => ({
                id: tab.id,
                title: tab.title,
                dirty: tab.dirty,
                path: tab.filePath ?? undefined,
              }))}
              activeId={activeFlow}
              onSelect={(id) => void switchTab(id)}
              onOpen={handlers.onOpen}
              onNew={handlers.onNew}
              onOpenRecent={(path) => void doOpenRecent(path)}
              onOpenExample={doOpenExample}
              onClose={() => setNavigation(null)}
            />
          )}
        </aside>

        {layout.paletteWidth !== null && !topologyLocked && (
          <div
            className="lyflow__splitter lyflow__splitter--left"
            onPointerDown={layout.onPaletteSplitterDown}
            role="separator"
            aria-orientation="vertical"
            title="拖动调整算子面板宽度"
            data-testid="left-splitter"
          />
        )}

        <section className="lyflow__canvas">
          <GraphCanvas
            onRunToNode={handlers.onRunToNode}
            onRunToSelected={handlers.onRunToSelected}
            onOpenRecent={(p) => void doOpenRecent(p)}
            onLayout={handlers.onLayout}
          />
        </section>

        <div
          className="lyflow__splitter"
          onPointerDown={layout.onRightSplitterDown}
          role="separator"
          aria-orientation="vertical"
          data-testid="right-splitter"
        />

        <aside
          className={`lyflow__right qs-panel${panel.open ? ' lyflow__right--panel' : ''}`}
          style={{ width: layout.rightWidth }}
          data-testid="right-pane"
          ref={rightCol}
        >
          {/* 3D 视图在上、参数在下：视觉项目的核心闭环是「改参数 → 看结果」，
              两者离得越近越好（交互清单 P1 #30）。参数面板开着时视图收成一条标题栏
              （面板要竖向的地方），ROI 行「拖框」会把它展开。Viewer3D 始终是同一个实例，
              切换时不重建 WebGL 场景。 */}
          {panel.open && (
            <button
              type="button"
              className="lyflow__viewer-toggle"
              data-testid="pp-viewer-toggle"
              aria-expanded={panel.viewerOpen}
              onClick={() => useUiStore.getState().setPanelViewerOpen(!panel.viewerOpen)}
            >
              {panel.viewerOpen ? '▾' : '▸'} 预览
            </button>
          )}
          <div
            className={`lyflow__viewer${layout.viewer.shown || viewerMax ? '' : ' lyflow-is-collapsed'}`}
            ref={viewerBox}
            style={
              layout.viewer.fraction !== null && !viewerMax
                ? { flexBasis: `${layout.viewer.fraction * 100}%` }
                : undefined
            }
          >
            <Viewer3D onRunToNode={handlers.onRunToNode} />
          </div>
          {layout.viewer.shown && !viewerMax && (
            <div
              className="lyflow__hsplit"
              onPointerDown={layout.viewer.onPointerDown}
              onDoubleClick={layout.viewer.reset}
              role="separator"
              aria-orientation="horizontal"
              title="拖动调整预览高度，双击恢复默认"
              data-testid="viewer-splitter"
            />
          )}
          {panel.open ? (
            <ParamPanel />
          ) : (
            <div className="lyflow__inspector">
              <Inspector />
            </div>
          )}
        </aside>
      </main>

      <BottomDrawer />
      <StatusBar />
      {!topologyLocked && <NodeSearch />}
      <NodeFinder />
      <ShortcutPanel />
      <Modal />
      <Toast />
    </div>
  );
}

interface WorkspaceProps {
  /** 挂载后自动打开这张图。 */
  graphPath?: string | undefined;
  /** 文档或 dirty 状态变化时回调，给宿主做自己的标题栏/保存提示。 */
  onDocChange?: ((doc: GraphDoc, dirty: boolean) => void) | undefined;
  className?: string | undefined;
  /** Qing Steel token 或兼容的 `--lyflow-*` 变量覆盖值，写在编辑器根元素上。 */
  theme?: Record<string, string> | undefined;
  windowChrome?: FlowWindowChrome | undefined;
  topologyLocked?: boolean | undefined;
}

export interface LyFlowEditorProps extends WorkspaceProps {
  /** 必填。宿主自己 new 一个 TauriTransport / HttpTransport / StaticTransport。 */
  transport: Transport;
  /** 打开/另存/确认对话框。不给就退回 window.confirm，且没有文件选择器。 */
  dialogs?: EditorDialogs | undefined;
  /**
   * 宿主已经加载好的点云会话 id。给了它，「运行」就用那对云跑，而不是让图自己按参数读盘 ——
   * 宿主页面上已经有云的时候（交互测量、数据库页读过点云之后），这是唯一不用改图就能试跑
   * 的办法。不给就是老行为。
   */
  sceneId?: string | null | undefined;
  /** 画布动效（docs/motion-plan.md）。默认开；false 时进出场、闪光、生长、布局过渡全部
   *  跳到终态，CSS 的循环与过渡一并停掉。系统设了「减少动态效果」时等同于 false。
   *  流动的边关了动画仍以静态高亮表示「正在流」。 */
  animations?: boolean | undefined;
}

/** 当前挂着几个 LyFlowEditor。store 与 transport 都是模块级单例（ADR-0018），第二个会和第一个共用
 *  一份文档、后挂的 transport 顶掉先挂的 —— 静默串台比报错难查得多，所以直接报（docs/multi-instance-research.md）。 */
let mountedEditors = 0;

export function LyFlowEditor({
  transport: t,
  dialogs: d,
  sceneId,
  animations,
  ...rest
}: LyFlowEditorProps) {
  useEffect(() => {
    mountedEditors += 1;
    if (mountedEditors > 1) {
      console.error(
        `[lyflow] 同一页面挂了 ${mountedEditors} 个 <LyFlowEditor>：editor 包目前只支持一页一个（ADR-0018），` +
          '它们会共用同一份文档与 store，后挂载的 transport 会顶掉先挂的。见 docs/embedding.md「一页一个编辑器」',
      );
    }
    return () => {
      mountedEditors -= 1;
    };
  }, []);

  // 装在 render 里而不是 effect 里：子树的 store 一挂载就会去调传输层。
  setTransport(t);
  setDialogs(d);
  setRunSceneId(sceneId ?? null);

  // 动效开关（A4）：宿主关掉，或系统要求减少动效。算好经 context 往下传给节点、连线、画布；
  // motion 自己的组件经 MotionConfig 跳到终态（命令式的 animate 不看它，各处自己查开关）。
  const reducedMotion = usePrefersReducedMotion();
  const motionOn = animations !== false && !reducedMotion;

  // GraphCanvas 和快捷键都要用 useReactFlow（screenToFlowPosition），
  // 所以 Provider 必须包在整个工作区外面，不能只包画布。
  return (
    <MotionEnabledContext.Provider value={motionOn}>
      <MotionConfig reducedMotion={motionOn ? 'never' : 'always'}>
        <ReactFlowProvider>
          <Workspace {...rest} />
        </ReactFlowProvider>
      </MotionConfig>
    </MotionEnabledContext.Provider>
  );
}
