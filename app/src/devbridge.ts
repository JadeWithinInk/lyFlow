// 验收用的窗口桥：把 store 挂到 window.__lyflow，让 CDP 脚本既能点按钮也能读状态。
// 三条自律（只读转发、应用代码不许 import、正式构建里也在）见 app/README.md。

import {
  levelOf,
  onNodeTransition,
  pathPrefix,
  peekSourceOf,
  requestPlan,
  startRun,
  useCacheStore,
  useExecutionStore,
  useGraphStore,
  useManifestStore,
  usePeekStore,
  useCompareStore,
  useRecipeStore,
  useUiStore,
  useValidationStore,
  useFlowTabsStore,
  backupWorkspace,
  readWorkspaceBackups,
  restoreWorkspaceBackup,
  resolveAllUnsaved,
  requestValidate,
  runParamsOf,
  recipesLoaded,
  importRecipeFrom,
  exportRecipeTo,
  serializeRecipes,
  writeRecipeAutosave,
  restoreRecipeAutosave,
  autosaveTick,
  viewportHandle,
  untitledBackupPath,
  findUntitledBackup,
  restoreUntitled,
  discardUntitledBackup,
  type RunRequest,
  type StateTransition,
  type Transport,
} from '@lyflow/editor';

import { closeGuard, shouldClose } from './closeGuard';
import { overridePickPath } from './dialogs';

interface DevBridge {
  version: string;
  transport: Transport;
  stores: {
    graph: typeof useGraphStore;
    ui: typeof useUiStore;
    manifest: typeof useManifestStore;
    execution: typeof useExecutionStore;
    cache: typeof useCacheStore;
    peek: typeof usePeekStore;
    /** 两节点输出对比（交互清单 #35）：B 槽与冻结快照。 */
    compare: typeof useCompareStore;
    validation: typeof useValidationStore;
    /** 配方（param-recipe P3）：配方集合、当前配方、存盘簿记。改配方走 graph store 的动作（K7）。 */
    recipe: typeof useRecipeStore;
    flowTabs: typeof useFlowTabsStore;
  };
  /** 配方的文件操作（只读转发）：等配方目录读完、导入 / 导出（界面上这两个要弹文件对话框，脚本直接给路径）。 */
  recipes: {
    loaded(): Promise<void>;
    importFrom(path: string, name?: string): Promise<string | null>;
    exportTo(name: string, path: string): Promise<void>;
    /** 当前图的规格摘要（后端算）。 */
    specDigest(): Promise<string>;
    /** 立刻写一次 30 s 自动备份里的那份配方集合 / 从它恢复（界面上恢复要经宿主的确认对话框）。 */
    autosave(): Promise<void>;
    restoreAutosave(): Promise<boolean>;
  };
  /** 定时备份（lib/autosave.ts）：立刻走一拍；没存过盘的图的那份备份 —— 找、换上、删（开 app 时那一问的
   *  几步；界面上换上之前要经宿主的确认对话框，脚本直接调）。 */
  autosave: {
    tick(): Promise<void>;
    untitledPath(): Promise<string | null>;
    findUntitled(): Promise<{ path: string; nodes: number; savedAt: number | null } | null>;
    restoreUntitled(): Promise<boolean>;
    discardUntitled(): Promise<void>;
  };
  /** 壳自己的东西。关窗口前那一问（closeGuard.ts）：装上了没有；不点 × 直接走一遍「要不要关」——
   *  弹的是编辑器里的「保存 / 不保存 / 取消」，脚本自己去点，等这个 Promise 拿结果。 */
  shell: {
    closeGuardInstalled(): boolean;
    shouldClose(): Promise<{ asked: boolean; close: boolean }>;
    /** 文件对话框（参数的「浏览…」、导出 PNG、库目录）换成脚本给的答案：原生对话框会挡住自动化。null 还原。 */
    stubPickPath(
      fn:
        | ((request: {
            mode: string;
            filters?: unknown;
            defaultPath?: string;
          }) => Promise<string | null>)
        | null,
    ): void;
  };
  /** 立刻编译一次，不等 debounce。验收脚本不想为 150ms 睡一觉。 */
  plan(): Promise<void>;
  /** 立刻校验一次（m8-plan L16 的实时校验走 debounce）。 */
  validate(): Promise<void>;
  /** 发起一次运行。走的是界面用的那条 startRun —— 直接调 transport 的话
   *  execution store 认不出 runId，事件会全进 orphans。 */
  run(request?: RunRequest): Promise<void>;
  /** 节点状态变迁的流水账，用来断言「节点依次变色」。
   *  来自**事件**而不是 store 快照 —— 16 ms 的合并窗口会把中间态吃掉。 */
  transitions: StateTransition[];
  clearTransitions(): void;
  /** 画布视口（React Flow 的 x / y / zoom）：读，或者定死 —— 上一组留下的缩放别落到下一组头上。画布没挂载时是 null / 不动。 */
  viewport(): { x: number; y: number; zoom: number } | null;
  setViewport(v: { x: number; y: number; zoom: number }): void;
  /** 每次运行结束的时刻，live preview 的「跟手」断言靠它算延迟。 */
  runMarks: { runId: string; status: string; at: number }[];
  /** 图级命名输出（ADR-0017）。只读转发，不碰 store。 */
  runOutputs(runId: string): Promise<unknown>;
  /** 把 Map 拍平成可以 JSON 化的对象 —— CDP 的 evaluate 只认 JSON。 */
  snapshot(): unknown;
  workspaceBackup: {
    write: typeof backupWorkspace;
    read: typeof readWorkspaceBackups;
    restore: typeof restoreWorkspaceBackup;
  };
}

declare global {
  interface Window {
    __lyflow?: DevBridge;
  }
}

export function installDevBridge(transport: Transport): void {
  if (typeof window === 'undefined' || window.__lyflow) return;

  const transitions: StateTransition[] = [];
  onNodeTransition((t) => transitions.push(t));

  const runMarks: { runId: string; status: string; at: number }[] = [];
  let lastStatus = 'idle';
  useExecutionStore.subscribe((state) => {
    if (state.runStatus === lastStatus) return;
    lastStatus = state.runStatus;
    if (state.runStatus === 'running' || state.runStatus === 'idle') return;
    runMarks.push({
      runId: state.runId ?? '',
      status: state.runStatus,
      at: performance.now(),
    });
    if (runMarks.length > 50) runMarks.shift();
  });

  window.__lyflow = {
    version: 'm4',
    transport,
    stores: {
      graph: useGraphStore,
      ui: useUiStore,
      manifest: useManifestStore,
      execution: useExecutionStore,
      cache: useCacheStore,
      peek: usePeekStore,
      compare: useCompareStore,
      validation: useValidationStore,
      recipe: useRecipeStore,
      flowTabs: useFlowTabsStore,
    },
    recipes: {
      loaded: () => recipesLoaded(),
      importFrom: (path, name) => importRecipeFrom(path, name),
      exportTo: (name, path) => exportRecipeTo(name, path),
      async specDigest() {
        const doc = useGraphStore.getState().doc;
        const blank = { id: '', name: '', values: {}, graph: null, updatedAt: null };
        const { recipes } = await serializeRecipes(doc, [blank]);
        return (JSON.parse(recipes[0]!) as { graph: { specDigest: string } }).graph.specDigest;
      },
      autosave: () => writeRecipeAutosave(),
      restoreAutosave: () => restoreRecipeAutosave(),
    },
    autosave: {
      tick: () => autosaveTick(),
      untitledPath: () => untitledBackupPath(),
      async findUntitled() {
        const b = await findUntitledBackup();
        return b ? { path: b.path, nodes: b.loaded.doc.nodes.length, savedAt: b.savedAt } : null;
      },
      async restoreUntitled() {
        const b = await findUntitledBackup();
        if (!b) return false;
        restoreUntitled(b);
        return true;
      },
      discardUntitled: () => discardUntitledBackup(),
    },
    shell: {
      closeGuardInstalled: () => closeGuard.installed,
      stubPickPath: (fn) => overridePickPath(fn),
      async shouldClose() {
        let asked = false;
        const close = await shouldClose(() => {
          asked = true;
          return resolveAllUnsaved('关闭窗口');
        });
        return { asked, close };
      },
    },
    workspaceBackup: {
      write: backupWorkspace,
      read: readWorkspaceBackups,
      restore: restoreWorkspaceBackup,
    },
    async plan() {
      const g = useGraphStore.getState();
      await requestPlan(g.doc, g.filePath);
    },
    async validate() {
      const g = useGraphStore.getState();
      await requestValidate(g.doc, g.filePath);
    },
    async run(request) {
      const g = useGraphStore.getState();
      await startRun(g.doc, g.filePath, request ?? {});
    },
    transitions,
    clearTransitions() {
      transitions.length = 0;
      runMarks.length = 0;
    },
    viewport() {
      return viewportHandle()?.get() ?? null;
    },
    setViewport(v) {
      viewportHandle()?.set(v);
    },
    runMarks,
    async runOutputs(runId) {
      return transport.getRunOutputs(runId);
    },
    snapshot() {
      const g = useGraphStore.getState();
      const e = useExecutionStore.getState();
      const u = useUiStore.getState();
      const m = useManifestStore.getState();
      const c = useCacheStore.getState();
      const p = usePeekStore.getState();
      const level = levelOf(g.doc, u.path);
      return {
        transport: m.transportKind,
        manifestStatus: m.status,
        operatorCount: m.bundle?.operators.length ?? 0,
        generation: m.coreInfo?.generation ?? 0,
        doc: g.doc,
        filePath: g.filePath,
        dirty: g.dirty,
        undoLabel: g.past[g.past.length - 1]?.label ?? null,
        selected: [...u.selectedNodes],
        drawer: u.drawer,
        helpOpen: u.helpOpen,
        // 当前层级（F2）。验收脚本据此断言「进了子图看见的是哪几个节点」。
        path: u.path.map((p) => ({ ...p })),
        pathPrefix: pathPrefix(u.path),
        level: {
          nodes: level.nodes.map((n) => n.id),
          edges: level.edges.map((edge) => edge.id),
        },
        subgraphs: Object.fromEntries(
          Object.entries(g.doc.subgraphs ?? {}).map(([id, def]) => [
            id,
            {
              name: def.name ?? null,
              nodes: def.nodes.map((n) => n.id),
              edges: def.edges.length,
              inputs: (def.inputs ?? []).map((i) => i.name),
              outputs: (def.outputs ?? []).map((o) => o.name),
              params: (def.params ?? []).map((p) => ({ name: p.name, binds: p.binds })),
            },
          ]),
        ),
        peek: p.windows.map((w) => {
          const src = peekSourceOf(g.doc, w.path, w.from, w.field);
          return {
            id: w.id,
            edgeId: w.edgeId,
            view: w.view,
            locked: !!w.locked,
            node: w.from.node,
            port: w.from.port,
            field: src.field,
            type: src.type,
            status: src.status,
          };
        }),
        // 自动连线没能唯一确定的端口（m8-plan L13）与编辑期校验（L16）
        autoHint: u.autoHint
          ? { targets: [...u.autoHint.targets], candidates: [...u.autoHint.candidates] }
          : null,
        validation: Object.fromEntries(useValidationStore.getState().byNode),
        // 不属于任何节点的校验诊断（图参数的取值不合规格，param-recipe P1.2）
        validationGraph: [...useValidationStore.getState().graphLevel],
        // 当前配方与这次会交给 core 的图参数取值（K3）
        recipe: { current: useRecipeStore.getState().current, params: runParamsOf(g.doc) ?? null },
        // 配方集合（名字、值、默认）、配方目录与配方自己的脏标记（param-recipe P3；与图的合并显示见 K6 ③）
        recipes: (() => {
          const r = useRecipeStore.getState();
          return {
            dir: r.dir,
            status: r.status,
            dirty: r.set !== r.saved,
            defaultName: r.set.defaultName,
            recipes: r.set.recipes.map((e) => ({ name: e.name, values: e.values, graph: e.graph })),
            problems: r.problems,
          };
        })(),
        preview: {
          active: u.previewing,
          autoRun: u.autoRun,
          maxPoints: u.previewMaxPoints,
          lastRunWasPreview: e.preview,
        },
        cache: {
          stats: c.stats,
          plan: Object.fromEntries([...c.plan].map(([id, n]) => [id, n])),
          ranWith: Object.fromEntries(c.ranWith),
          stale: [...c.plan]
            .filter(([id, n]) => {
              const previous = c.ranWith.get(id);
              return previous !== undefined && n.cacheKey !== previous && !n.cached;
            })
            .map(([id]) => id),
        },
        run: {
          runId: e.runId,
          status: e.runStatus,
          durationMs: e.durationMs,
          stale: e.stale,
          preview: e.preview,
          targets: e.targets,
          outputs: e.outputs,
          error: e.error,
          nodes: Object.fromEntries(
            [...e.nodes].map(([id, n]) => [
              id,
              {
                state: n.state,
                durationMs: n.durationMs ?? null,
                elementCount: n.stats?.elementCount ?? null,
                cached: n.stats?.cached === true,
                bypassed: n.stats?.bypassed === true,
                provided: n.stats?.provided === true,
                // 事件里没带就是 null，不替它猜：skipped 节点靠它区分「已缓存」与「未被需要」
                outputsAvailable: n.stats?.outputsAvailable ?? null,
                reason: n.stats?.reason ?? null,
                errors: n.errors,
              },
            ]),
          ),
          logs: e.logs.slice(-40),
        },
      };
    },
  };
}
