import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { subscribeDocChanges } from '../src/lib/flowSession.ts';
import { settleModal, useModalStore } from '../src/lib/modal.ts';
import { registerViewportHandle } from '../src/lib/viewportHandle.ts';
import { listGraphNodes, searchGraphNodes } from '../src/lib/findNodes.ts';
import { verdictTally, worstTone } from '../src/lib/outputs.ts';
import type { RecipeEntry, RecipeSet } from '../src/lib/recipes.ts';
import { runReadingsOf, type RunRecord } from '../src/lib/runHistory.ts';
import { useGraphStore } from '../src/store/graph.ts';
import { resetRecipes, selectRecipe, useRecipeStore } from '../src/store/recipe.ts';
import { loadRecipesFor, invalidateRecipeLoad } from '../src/store/recipeFiles.ts';
import {
  executionBusy,
  invalidateExecutionRequests,
  judgedNodesOf,
  startRun,
  useExecutionStore,
  type NodeExecution,
} from '../src/store/execution.ts';
import { invalidatePlanRequests, requestPlan, useCacheStore } from '../src/store/cache.ts';
import {
  invalidateValidationRequests,
  requestValidate,
  useValidationStore,
} from '../src/store/validation.ts';
import { useRunHistoryStore } from '../src/store/runHistory.ts';
import { useUiStore } from '../src/store/ui.ts';
import {
  closeTab,
  findFlowByPath,
  flowsDirty,
  getFlowSnapshots,
  isRestoringFlow,
  prepareNewTab,
  resolveAllUnsaved,
  restoreFlowDocuments,
  startFlowTabs,
  switchTab,
  useFlowTabsStore,
  withFlowOperation,
} from '../src/store/flowTabs.ts';
import type { RecipeDirListing, Transport } from '../src/transport/types.ts';
import type { ExecutionEvent, GraphDiagnostic, PlanNode } from '../src/types/execution.ts';
import type { GraphDoc } from '../src/types/graph.ts';
import { asRules, deferred, installTransport } from './helpers.ts';

type FlowDocs = Parameters<typeof restoreFlowDocuments>[0]['tabs'];

const g = () => useGraphStore.getState();
const doc = (id: string, name = id): GraphDoc => ({
  schemaVersion: 1,
  id,
  name,
  nodes: [{ id: 'n', op: 'gen.synthetic', params: {} }],
  edges: [],
});
const planNode = (nodeId: string) => ({ nodeId }) as PlanNode;

function fresh(
  tabs: FlowDocs = [{ id: 'a', doc: doc('a'), filePath: 'C:/flows/A.lyflow.json', dirty: false }],
  activeId = tabs[0]!.id,
) {
  installTransport({ kind: 'static' } satisfies Partial<Transport>);
  invalidatePlanRequests();
  invalidateValidationRequests();
  invalidateRecipeLoad();
  invalidateExecutionRequests();
  useExecutionStore.getState().reset();
  useUiStore.setState({ previewing: false, path: [], autoRun: false });
  settleModal(null);
  assert.equal(restoreFlowDocuments({ tabs, activeId }), true);
  return startFlowTabs();
}

function addBlank(options?: Parameters<typeof prepareNewTab>[0]) {
  const transaction = prepareNewTab(options);
  assert.ok(transaction);
  assert.equal(isRestoringFlow(), true);
  assert.equal(
    useRecipeStore.getState().set.recipes.length,
    0,
    '新图迁移/布局的撤销历史不能混入旧图配方',
  );
  g().newDoc();
  resetRecipes(null, 'none');
  transaction.commit();
  assert.equal(isRestoringFlow(), false);
  return useFlowTabsStore.getState().activeId;
}

test('工作流会话快照：引用身份、正式判定、撤销/配方/视口与全局偏好，路径去重及备份保存基线', async () => {
  {
    const stop = fresh();
    let viewport = { x: 13, y: 24, zoom: 0.8 };
    registerViewportHandle({
      get: () => viewport,
      set: (next) => {
        viewport = next;
      },
    });
    try {
      resetRecipes('C:/flows/A.recipes', 'ready');
      assert.equal(g().createRecipe('测试配方'), true);
      selectRecipe('测试配方', 'auto');
      g().setName('A1');
      g().setName('A2');
      g().undo();
      const before = {
        doc: g().doc,
        saved: g().savedDoc,
        past: g().past,
        future: g().future,
        recipes: useRecipeStore.getState(),
      };
      useUiStore.setState({
        selectedNodes: new Set(['n']),
        pinnedNode: 'n',
        viewerPortPick: new Map([['n', 'cloud']]),
        roiFrame: { n: 'roi1' },
      });
      const nodes = new Map<string, NodeExecution>([['n', { state: 'done', errors: [] }]]);
      useExecutionStore.setState({ runId: 'R1', resultRunId: 'R1', runStatus: 'ok', nodes });
      const records = [{ runId: 'R1', status: 'ok' }] as RunRecord[];
      useRunHistoryStore.setState({ records, seq: 1, baseline: 'R1' });
      const b = addBlank();
      viewport = { x: 99, y: 88, zoom: 0.4 };
      const clipboard = { nodes: [], edges: [] };
      useUiStore.setState({
        autoRun: true,
        clipboard,
        paramPanel: { open: true, maximized: false, tab: 'matrix', viewerOpen: false },
      });
      assert.equal(await switchTab('a'), true);
      const identities: [string, unknown, unknown][] = [
        ['文档', g().doc, before.doc],
        ['保存点', g().savedDoc, before.saved],
        ['撤销栈', g().past, before.past],
        ['重做栈', g().future, before.future],
        ['配方集合', useRecipeStore.getState().set, before.recipes.set],
        ['配方保存点', useRecipeStore.getState().saved, before.recipes.saved],
        ['配方文件映射', useRecipeStore.getState().savedFiles, before.recipes.savedFiles],
        ['当前配方', useRecipeStore.getState().currentId, before.recipes.currentId],
        ['完成节点表', useExecutionStore.getState().nodes, nodes],
        ['结果运行ID', useExecutionStore.getState().resultRunId, 'R1'],
        ['调参记录', useRunHistoryStore.getState().records, records],
        ['全局剪贴板', useUiStore.getState().clipboard, clipboard],
      ];
      for (const [name, actual, expected] of identities)
        assert.equal(actual, expected, `切回工作流保持${name}身份`);
      assert.deepEqual(
        {
          viewport,
          selection: [...useUiStore.getState().selectedNodes],
          roi: useUiStore.getState().roiFrame.n,
          autoRun: useUiStore.getState().autoRun,
          panel: useUiStore.getState().paramPanel.tab,
        },
        {
          viewport: { x: 13, y: 24, zoom: 0.8 },
          selection: ['n'],
          roi: 'roi1',
          autoRun: true,
          panel: 'matrix',
        },
        '文档视角/选中/ROI独立，全局偏好不随文档回退',
      );
      assert.equal(flowsDirty(), true);
      g().redo();
      assert.equal(g().doc.name, 'A2');
      g().undo();
      assert.equal(g().doc, before.doc);
      assert.equal(await switchTab(b), true);
      assert.equal(useExecutionStore.getState().runId, null);
      assert.equal(useRecipeStore.getState().set.recipes.length, 0);
    } finally {
      stop();
      registerViewportHandle(null);
    }
  }
  {
    const a = doc('a');
    a.nodes.push({ id: 'm', op: 'gen.synthetic', params: {} });
    const stop = fresh([
      { id: 'a', doc: a, filePath: 'C:/flows/A.lyflow.json', dirty: false },
      { id: 'b', doc: doc('b'), filePath: 'C:/flows/B.lyflow.json', dirty: false },
    ]);
    const finish = (runId: string, verdicts: Record<string, string>, preview = false) => {
      const execution = useExecutionStore.getState();
      execution.beginRun(runId, [], preview);
      let seq = 0;
      const emit = (event: Record<string, unknown>) =>
        execution.apply({
          schemaVersion: 1,
          runId,
          at: '',
          seq: seq++,
          ...event,
        } as ExecutionEvent);
      emit({
        kind: 'run_started',
        mode: preview ? 'preview' : 'full',
        plan: Object.keys(verdicts),
      });
      for (const [nodeId, verdict] of Object.entries(verdicts)) {
        emit({
          kind: 'node_state',
          nodeId,
          state: 'done',
          stats: {
            outputs: [
              {
                port: 'value',
                type: 'Measurement',
                value: { kind: 'Measurement', value: 1, unit: 'mm', verdict },
              },
            ],
          },
        });
      }
      emit({ kind: 'run_finished', status: 'ok', durationMs: 1 });
      return useExecutionStore.getState().nodes;
    };
    const seen: ReadonlyMap<string, NodeExecution>[] = [];
    const off = useExecutionStore.subscribe((state) => seen.push(judgedNodesOf(state)));
    try {
      finish('formal-a', { n: 'high', m: 'margin' });
      const formalA = useExecutionStore.getState().nodes;
      off();
      const previewA = finish('preview-a', { n: 'ok', m: 'ok' }, true);
      assert.equal(
        judgedNodesOf(useExecutionStore.getState()),
        formalA,
        '预览即使没有渲染订阅也保留正式结果',
      );
      const observe = useExecutionStore.subscribe((state) => seen.push(judgedNodesOf(state)));
      try {
        assert.equal(await switchTab('b'), true);
        assert.equal(
          judgedNodesOf(useExecutionStore.getState()).size,
          0,
          '从文档恢复的新tab没有旧判定',
        );
        const formalB = finish('formal-b', { n: 'ok' });
        assert.equal(judgedNodesOf(useExecutionStore.getState()), formalB);
        assert.equal(await switchTab('a'), true);
        assert.equal(useExecutionStore.getState().nodes, previewA);
        assert.equal(useExecutionStore.getState().preview, true);
        assert.equal(seen.at(-1), formalA, 'store订阅在恢复预览快照时立即收到该tab的正式判定');
        const restored = judgedNodesOf(useExecutionStore.getState());
        assert.equal(restored, formalA);
        assert.deepEqual(verdictTally(runReadingsOf(restored)), {
          ng: 1,
          margin: 1,
          ok: 0,
          unmeasured: 0,
        });
        const entries = listGraphNodes(g().doc, new Map());
        const ids = (query: string) =>
          searchGraphNodes(entries, query, undefined, (id) =>
            worstTone(restored.get(id)?.stats?.outputs),
          ).map((hit) => hit.entry.id);
        assert.deepEqual(ids('is:ng'), ['n']);
        assert.deepEqual(ids('is:margin'), ['m']);
        useExecutionStore.getState().apply({
          schemaVersion: 1,
          runId: 'formal-b',
          at: '',
          seq: 50,
          kind: 'log',
          level: 'info',
          message: 'late',
        });
        assert.equal(
          judgedNodesOf(useExecutionStore.getState()),
          formalA,
          '其他tab迟到事件不覆盖判定',
        );
        const blank = addBlank();
        assert.equal(judgedNodesOf(useExecutionStore.getState()).size, 0, '新建tab清空正式判定');
        assert.equal(await switchTab('b'), true);
        assert.equal(judgedNodesOf(useExecutionStore.getState()), formalB, 'B保留自己的正式判定');
        assert.equal(await switchTab('a'), true);
        assert.equal(judgedNodesOf(useExecutionStore.getState()), formalA);
        assert.equal(
          getFlowSnapshots().tabs.find((tab) => tab.id === 'a')!.snapshot.judgedNodes,
          formalA,
        );
        assert.equal(await switchTab(blank), true);
        assert.equal(judgedNodesOf(useExecutionStore.getState()).size, 0);
        useExecutionStore.getState().reset();
        assert.equal(judgedNodesOf(useExecutionStore.getState()).size, 0);
      } finally {
        observe();
      }
    } finally {
      off();
      stop();
    }
  }
  {
    const recipe: RecipeEntry = {
      id: 'recipe-a',
      name: '白班',
      values: { threshold: 7 },
      graph: null,
      updatedAt: null,
    };
    const set: RecipeSet = { recipes: [recipe], defaultName: '白班' };
    const stop = fresh([
      {
        id: 'a',
        doc: doc('a'),
        filePath: 'C:/Flows/A.lyflow.json',
        dirty: false,
        recipeDirty: false,
        recipe: {
          set,
          saved: structuredClone(set),
          current: '白班',
          currentId: recipe.id,
          dir: 'C:/Flows/A.recipes',
        },
      },
      { id: 'b', doc: doc('b'), filePath: 'flows/B.lyflow.json', dirty: false },
      { id: 'c', doc: doc('c'), filePath: '\\\\server\\Share\\C.lyflow.json', dirty: false },
    ]);
    try {
      const pathCases: [string, string | null][] = [
        ['c:\\flows\\a.lyflow.json', 'a'],
        ['flows/B.lyflow.json', 'b'],
        ['flows/b.lyflow.json', null],
        ['//SERVER/share/c.lyflow.json', 'c'],
      ];
      for (const [path, expected] of pathCases)
        assert.equal(findFlowByPath(path), expected, `路径去重：${path}`);
      assert.equal(g().doc, g().savedDoc);
      assert.equal(useRecipeStore.getState().set, useRecipeStore.getState().saved);
      assert.equal(useRecipeStore.getState().overrides, recipe.values);
      assert.equal(useRecipeStore.getState().switchedBy, 'auto');
      assert.equal(flowsDirty(), false);
      g().begin();
      g().setName('拖动中的标题');
      const pending = g().pendingSnapshot;
      const history = g().past;
      const workspace = getFlowSnapshots();
      assert.equal(g().pendingSnapshot, pending, '备份只读，不提交用户正在进行的事务');
      assert.equal(g().past, history);
      g().abort();
      assert.equal(workspace.tabs.length, 3);
      assert.equal(workspace.tabs[0]!.snapshot.recipe.currentId, recipe.id);
    } finally {
      stop();
    }
  }
  {
    const original = doc('a');
    original.nodes.push({ id: 'm', op: 'gen.synthetic', params: {} });
    const stop = fresh([
      { id: 'a', doc: original, filePath: 'C:/flows/A.lyflow.json', dirty: false },
      { id: 'b', doc: doc('b'), filePath: 'C:/flows/B.lyflow.json', dirty: false },
    ]);
    try {
      g().deleteNodes(['n']);
      g().deleteNodes(['m']);
      g().undo();
      assert.ok(g().past.length > 0 && g().future.length > 0);
      const before = g().doc;
      assert.equal(await switchTab('b'), true);
      g().setTopologyLocked(true);
      assert.equal(await switchTab('a'), true);
      assert.deepEqual(
        [g().topologyLocked, g().canUndo(), g().canRedo()],
        [true, false, false],
        '后台文档锁前的结构撤销与重做不能在切回后绕过全局拓扑锁',
      );
      g().undo();
      g().redo();
      assert.equal(g().doc, before);
      assert.deepEqual(g().deleteNodes(['m']), []);
      assert.equal(g().lastRejection, '拓扑已锁定');

      g().begin();
      g().moveNodes([{ id: 'm', position: { x: 12, y: 34 } }]);
      g().commit();
      const moved = g().doc;
      const past = g().past;
      assert.equal(await switchTab('b'), true);
      assert.equal(await switchTab('a'), true);
      assert.equal(g().topologyLocked, true);
      assert.equal(g().past, past, '锁定后合法编辑的撤销记录仍独立保留');
      g().undo();
      assert.equal(g().doc, before);
      g().redo();
      assert.equal(g().doc, moved);
    } finally {
      g().setTopologyLocked(false);
      stop();
    }
  }
});

test('工作流事务：复用与取消通知，运行和保存期间的切换限制，迟到回复隔离，关闭时逐一确认未保存改动', async () => {
  {
    const stop = fresh();
    try {
      const before = g().doc;
      const transaction = prepareNewTab()!;
      g().newDoc();
      transaction.cancel();
      assert.equal(g().doc, before);
      assert.equal(useFlowTabsStore.getState().tabs.length, 1);
      const b = addBlank();
      const events: { doc: GraphDoc; dirty: boolean }[] = [];
      const unsubscribe = subscribeDocChanges((doc, dirty) => events.push({ doc, dirty }));
      try {
        const reuse = prepareNewTab({ reuseEmpty: true })!;
        const opened = doc('opened');
        g().loadDoc(opened, 'C:/flows/Opened.lyflow.json');
        resetRecipes(null, 'none');
        assert.equal(events.length, 0);
        reuse.commit();
        assert.equal(useFlowTabsStore.getState().activeId, b);
        assert.equal(useFlowTabsStore.getState().tabs.length, 2);
        assert.equal(events.length, 1);
        assert.equal(events[0]!.doc, opened);
        assert.equal(events[0]!.dirty, false);
        const next = prepareNewTab()!;
        g().newDoc();
        assert.equal(events.length, 1);
        next.cancel();
        assert.equal(events.length, 1);
        useRecipeStore.setState({ set: { ...useRecipeStore.getState().set } });
        assert.equal(events.at(-1)!.dirty, true);
        useRecipeStore.setState({ saved: useRecipeStore.getState().set });
        assert.equal(events.at(-1)!.dirty, false);
      } finally {
        unsubscribe();
      }
      const count = events.length;
      useExecutionStore.setState({ runStatus: 'running' });
      assert.equal(await switchTab('a'), false);
      useExecutionStore.getState().reset();
      useRecipeStore.setState({ status: 'loading' });
      assert.equal(await switchTab('a'), false);
      useRecipeStore.setState({ status: 'none' });
      const gate = deferred<string>();
      const saving = withFlowOperation(() => gate.promise);
      assert.equal(useFlowTabsStore.getState().switching, true);
      assert.equal(await switchTab('a'), false);
      await assert.rejects(startRun(g().doc, g().filePath), /正在切换或保存工作流/);
      gate.resolve('saved');
      assert.equal(await saving, 'saved');
      assert.equal(useFlowTabsStore.getState().switching, false);
      assert.equal(await switchTab('a'), true);

      assert.equal(events.length, count, '退订后切换标签不通知宿主');
      const started = deferred<string>();
      installTransport({
        kind: 'http',
        runGraph: () => started.promise,
      } satisfies Partial<Transport>);
      const running = startRun(g().doc, g().filePath);
      assert.equal(executionBusy(), true);
      assert.equal(await switchTab(b), false);
      invalidateExecutionRequests();
      started.resolve('late');
      await running;
      assert.equal(useExecutionStore.getState().runId, null);

      const cancels: string[] = [];
      installTransport({
        kind: 'http',
        async cancelRun(id) {
          cancels.push(id);
        },
      } satisfies Partial<Transport>);
      useExecutionStore.setState({ runId: 'lost', runStatus: 'error', eventsLost: true });
      assert.equal(await switchTab(b), true);
      assert.equal(await switchTab('a'), true);
      const { runId, eventsLost } = useExecutionStore.getState();
      assert.deepEqual([runId, eventsLost, cancels], ['lost', true, []], '切走再回来还能取消');
      g().setName('工作流A');
      assert.equal(await switchTab(b), true);
      g().setName('工作流B');
      await closeEditedTabs(b, cancels);
    } finally {
      installTransport({ kind: 'static' } satisfies Partial<Transport>);
      stop();
    }
  }
  {
    const stop = fresh();
    const plan = deferred<PlanNode[]>();
    const validation = deferred<GraphDiagnostic[]>();
    const listing = deferred<RecipeDirListing>();
    installTransport({
      kind: 'tauri',
      planGraph: () => plan.promise,
      validateGraph: () => validation.promise,
      listRecipeDir: () => listing.promise,
      recipeRules: asRules(async () => 'C:/flows/A.recipes'),
    } satisfies Partial<Transport>);
    try {
      const plans = requestPlan(g().doc, g().filePath);
      const validations = requestValidate(g().doc, g().filePath);
      const recipes = loadRecipesFor(g().filePath);
      invalidatePlanRequests();
      invalidateValidationRequests();
      invalidateRecipeLoad();
      const kept = new Map<string, PlanNode>([['new', planNode('new')]]);
      useCacheStore.setState({ plan: kept });
      useValidationStore.getState().set([]);
      resetRecipes(null, 'none');
      plan.resolve([planNode('old')]);
      validation.resolve([{ nodeId: 'old', severity: 'error', code: 'late' } as GraphDiagnostic]);
      listing.resolve({ exists: false, files: [] });
      await Promise.all([plans, validations, recipes]);
      assert.equal(useCacheStore.getState().plan, kept);
      assert.equal(useValidationStore.getState().byNode.size, 0);
      assert.equal(useRecipeStore.getState().status, 'none');
    } finally {
      installTransport({ kind: 'static' } satisfies Partial<Transport>);
      stop();
    }
  }
});

async function closeEditedTabs(b: string, cancels: string[]) {
  let saves = 0;
  installTransport({
    kind: 'static',
    async saveGraph() {
      saves++;
      throw new Error('保存失败');
    },
    async cancelRun(id) {
      cancels.push(id);
    },
  } satisfies Partial<Transport>);
  for (const answer of ['cancel', 'save']) {
    const closing = closeTab('a');
    assert.equal(useFlowTabsStore.getState().activeId, 'a');
    settleModal(answer);
    assert.equal(await closing, false, answer);
    assert.equal(saves, answer === 'save' ? 1 : 0, answer);
    assert.equal(useFlowTabsStore.getState().activeId, b, answer);
    assert.equal(useFlowTabsStore.getState().tabs.length, 2, answer);
    assert.equal(flowsDirty(), true, answer);
    assert.deepEqual(cancels, [], '取消关闭或保存失败不取消后台运行');
  }
  const shutdown = resolveAllUnsaved();
  assert.match(useModalStore.getState().current!.message!, /工作流A/);
  settleModal('discard');
  await tick();
  assert.match(useModalStore.getState().current!.message!, /工作流B/);
  settleModal('cancel');
  assert.equal(await shutdown, false);
  assert.equal(useFlowTabsStore.getState().activeId, b);
  assert.equal(useFlowTabsStore.getState().tabs.length, 2);
  const discard = closeTab('a');
  settleModal('discard');
  assert.equal(await discard, true);
  assert.deepEqual(cancels, ['lost'], '关闭标签时先取消未结束的运行');
  assert.equal(useFlowTabsStore.getState().activeId, b);
  assert.equal(useFlowTabsStore.getState().tabs.length, 1);
  const last = closeTab(b);
  settleModal('discard');
  assert.equal(await last, true);
  assert.equal(useFlowTabsStore.getState().tabs.length, 1);
  assert.equal(g().doc.nodes.length, 0);
  assert.equal(flowsDirty(), false);
}
