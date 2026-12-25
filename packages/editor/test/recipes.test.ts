// param-recipe P3：配方在编辑器里的状态与调用 —— 稀疏写值、撤销（K7）、编辑语义（K4 / K6）、
// 失配报告的请求与落地、文件读写的归属。规则（文件格式、specDigest、四类失配与建议）只在 Rust，
// 测在 bridge/src/recipe.rs；这里的后端规则用替身，只让调用链跑通。
// 界面上的下拉框、管理页、Ctrl+S 落盘与外部修改检测在 scripts/e2e/params-recipes.mjs 里走真实 app。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withValue, type Mismatch, type RecipeGraphRef } from '../src/lib/recipes.ts';
import { useGraphStore } from '../src/store/graph.ts';
import { useManifestStore } from '../src/store/manifest.ts';
import {
  currentRecipeBlocker,
  recipesDirty,
  requestRecipeReports,
  resetRecipes,
  runParamsOf,
  selectRecipe,
  useRecipeStore,
} from '../src/store/recipe.ts';
import { useUiStore } from '../src/store/ui.ts';
import { setDialogs, browserDialogs } from '../src/lib/dialogs.ts';
import { settleModal, useModalStore } from '../src/lib/modal.ts';
import {
  exportRecipeInteractive,
  importRecipeInteractive,
} from '../src/components/recipeActions.ts';
import {
  commitRecipeSave,
  exportRecipeTo,
  followGraphPath,
  importRecipeFrom,
  invalidateRecipeLoad,
  loadRecipesFor,
  prepareRecipeSave,
} from '../src/store/recipeFiles.ts';
import { restoreFlowDocuments, startFlowTabs, switchTab } from '../src/store/flowTabs.ts';
import { useExecutionStore } from '../src/store/execution.ts';
import type {
  RecipeRulesEntry,
  RecipeRulesRequest,
  RecipeRulesResponse,
  Transport,
} from '../src/transport/types.ts';
import {
  asRules,
  deferred,
  installTransport,
  readExampleGraph,
  readManifest,
  type RulesAnswer,
} from './helpers.ts';

type ReportRequest = Extract<RecipeRulesRequest, { op: 'report' }>;
type Report = RecipeRulesResponse['report'][number];

type RecipeIndex = NonNullable<RecipeRulesResponse['parse']['index']>;

interface WrittenRecipe {
  graphId: string;
  values: Record<string, unknown>;
}

function verifyCases(cases: [string, () => void, boolean?][], arrange?: () => void) {
  for (const [name, verify, fresh = true] of cases) {
    if (fresh) arrange?.();
    try {
      verify();
    } catch (error) {
      if (error instanceof Error) error.message = `${name}：${error.message}`;
      throw error;
    }
  }
}

/** 后端配方规则的替身：parse 读回 JSON，serialize 记下是对着哪张图写的，report 交给 reportOf。 */
function fakeRules(
  reportOf: (e: RecipeRulesEntry) => Report = () => ({ items: [], blocking: 0 }),
  calls: RecipeRulesRequest[] = [],
) {
  return asRules(async (req) => {
    calls.push(req);
    switch (req.op) {
      case 'dir':
        return req.graphPath.replace(/\.lyflow\.json$/, '.recipes');
      case 'report':
        return req.recipes.map(reportOf);
      case 'parse':
        return {
          recipes: req.files.map((f) => {
            if (!f.text.startsWith('{')) return { error: '不是合法的 JSON' };
            const o = JSON.parse(f.text) as { name?: string; values?: Record<string, unknown> };
            return { name: o.name ?? f.name, values: o.values ?? {}, graph: null, updatedAt: null };
          }),
          index: req.index === undefined ? null : (JSON.parse(req.index) as RecipeIndex),
        };
      case 'serialize':
        return {
          recipes: req.recipes.map((e) =>
            JSON.stringify({ graphId: req.graph.id, values: e.values }),
          ),
          index: req.index ? JSON.stringify(req.index) : null,
        };
    }
  });
}

// ------------------------------------------------------------ store：编辑语义与撤销（K4、K6、K7）

const manifest = readManifest();
const example = readExampleGraph();
const g = () => useGraphStore.getState();
const r = () => useRecipeStore.getState();

/** 样例图 + 两个图参数（voxel 的 leafSize、planeTol）+ 一个配方目录（已经「存过盘」）。 */
function setup() {
  useManifestStore.getState().replaceBundle(structuredClone(manifest), 1);
  useUiStore.getState().setPath([]);
  g().loadDoc(structuredClone(example), 'g.lyflow.json');
  resetRecipes('g.recipes', 'ready');
  const name = g().promoteToGraphParam('n_voxel', 'leafSize');
  assert.equal(name, 'leafSize');
  // 从这里开始算：纳入配方那一步不算在下面的撤销里
  useGraphStore.setState({ past: [], future: [] });
}

test('配方编辑：创建/切换/覆盖/管理、基础与配方路由、拖动合并与改名，均可撤销', () => {
  verifyCases(
    [
      [
        '新建配方、写值、撤销重做：撤销栈同时还原配方集合（K7）；切换配方不进撤销栈',
        () => {
          assert.equal(g().createRecipe('A'), true);
          assert.equal(g().createRecipe('a'), false, '重名不分大小写');
          g().createRecipe('B');
          const pastAfterCreate = g().past.length;
          selectRecipe('A');
          assert.equal(g().past.length, pastAfterCreate, '切换配方不产生撤销记录');
          // K6 ①：选着配方改已纳入的参数 → 写进当前配方，default 不动
          g().setParam('n_voxel', 'leafSize', [0.03, 0.03, 0.03]);
          assert.deepEqual(g().doc.params!.leafSize!.default, [0.005, 0.005, 0.005]);
          assert.deepEqual(r().set.recipes[0]!.values, { leafSize: [0.03, 0.03, 0.03] });
          assert.deepEqual(runParamsOf(g().doc)!.leafSize, [0.03, 0.03, 0.03]);
          assert.equal(g().past.at(-1)!.label, '配方 A：修改 leafSize');
          assert.equal(recipesDirty(), true);

          g().undo();
          assert.deepEqual(r().set.recipes[0]!.values, {});
          assert.equal(r().current, 'A', '撤销不改当前配方');
          g().redo();
          assert.deepEqual(r().set.recipes[0]!.values, { leafSize: [0.03, 0.03, 0.03] });
          g().undo();
          g().undo();
          g().undo();
          assert.equal(r().set.recipes.length, 0);
          assert.equal(r().current, null, '配方被撤没了就回到基础');
          assert.equal(recipesDirty(), false, '撤销回到载入时的那一份：不脏');
        },
      ],
      [
        'K4：配方 A 覆盖 x、B 覆盖 y，A → B 之后 x 回到基础，不残留 A 的值',
        () => {
          g().createRecipe('A');
          g().createRecipe('B');
          g().setRecipeValue('A', 'leafSize', [0.04, 0.04, 0.04]);
          g().setRecipeValue('B', 'planeTol', 0.01);
          selectRecipe('A');
          assert.deepEqual(runParamsOf(g().doc), { planeTol: 0.006, leafSize: [0.04, 0.04, 0.04] });
          selectRecipe('B');
          assert.deepEqual(runParamsOf(g().doc), {
            planeTol: 0.01,
            leafSize: [0.005, 0.005, 0.005],
          });
        },
      ],
      [
        '管理动作：复制、改名（当前配方跟着走）、设默认、删除（默认一并取消），都能撤销',
        () => {
          g().createRecipe('A');
          g().setRecipeValue('A', 'planeTol', 0.02);
          g().createRecipe('A 副本', 'A');
          assert.equal(r().set.recipes[1]!.values.planeTol, 0.02);
          selectRecipe('A');
          g().renameRecipe('A', '车型A·左前门');
          assert.equal(r().current, '车型A·左前门');
          g().setDefaultRecipe('车型A·左前门');
          assert.equal(r().set.defaultName, '车型A·左前门');
          g().deleteRecipe('车型A·左前门');
          assert.deepEqual(
            r().set.recipes.map((e) => e.name),
            ['A 副本'],
          );
          assert.equal(r().set.defaultName, null);
          assert.equal(r().current, null);
          g().undo();
          assert.equal(r().set.defaultName, '车型A·左前门');
          g().undo();
          g().undo();
          assert.deepEqual(
            r().set.recipes.map((e) => e.name),
            ['A', 'A 副本'],
          );
          resetRecipes(null, 'none');
          assert.equal(g().createRecipe('X'), false, '没存过盘的图不能建配方');
        },
      ],
      [
        '稀疏写值：等于基础的值不存，同值不换对象',
        () => {
          const entry = { id: 'a', name: 'A', values: {}, graph: null, updatedAt: null };
          const set1 = withValue(entry, g().doc, 'planeTol', 0.02);
          assert.deepEqual(set1.values, { planeTol: 0.02 });
          assert.equal(withValue(set1, g().doc, 'planeTol', 0.02), set1, '同值不换对象');
          assert.deepEqual(withValue(set1, g().doc, 'planeTol', 0.006).values, {});
        },
      ],
      [
        '恢复基础与写回基础：各一步撤销；写回基础改 default、删覆盖，别的配方跟着新的基础',
        () => {
          g().createRecipe('A');
          g().createRecipe('B');
          g().setRecipeValue('A', 'planeTol', 0.02);
          g().clearRecipeValue('A', 'planeTol');
          assert.deepEqual(r().set.recipes[0]!.values, {});
          g().undo();
          assert.equal(r().set.recipes[0]!.values.planeTol, 0.02);
          g().writeRecipeValueToBase('A', 'planeTol');
          assert.equal(g().doc.params!.planeTol!.default, 0.02);
          assert.deepEqual(r().set.recipes[0]!.values, {});
          selectRecipe('B');
          assert.equal(runParamsOf(g().doc)!.planeTol, 0.02, 'B 沿用基础，看到的是新的 default');
          g().undo();
          assert.equal(g().doc.params!.planeTol!.default, 0.006);
          assert.equal(
            r().set.recipes[0]!.values.planeTol,
            0.02,
            '一次撤销同时还原 default 与配方',
          );
        },
      ],
      [
        'K6 ②：选着配方改没纳入的参数 → 改的是图并记一笔；「改为只在本配方生效」一步把它纳入、新值只进当前配方',
        () => {
          g().createRecipe('A');
          selectRecipe('A');
          g().setParam('n_voxel', 'minPointsPerVoxel', 5);
          assert.equal(
            g().doc.nodes.find((n) => n.id === 'n_voxel')!.params!.minPointsPerVoxel,
            5,
            '照常改图',
          );
          const edit = r().baseEdits['n_voxel.minPointsPerVoxel']!;
          assert.deepEqual(
            { before: edit.before, after: edit.after, recipe: edit.recipe },
            { before: 0, after: 5, recipe: 'A' },
          );
          const steps = g().past.length;
          const name = g().moveBaseEditToRecipe('n_voxel.minPointsPerVoxel');
          assert.equal(name, 'minPointsPerVoxel');
          assert.equal(g().past.length, steps + 1, '一步');
          assert.equal(
            g().doc.params!.minPointsPerVoxel!.default,
            0,
            'default = 改之前的值：别的配方行为不变',
          );
          assert.equal(
            g().doc.nodes.find((n) => n.id === 'n_voxel')!.params!.minPointsPerVoxel,
            undefined,
          );
          assert.equal(r().set.recipes[0]!.values.minPointsPerVoxel, 5);
          assert.equal(r().baseEdits['n_voxel.minPointsPerVoxel'], undefined);
          g().undo();
          assert.equal(g().doc.params!.minPointsPerVoxel, undefined);
          assert.equal(r().set.recipes[0]!.values.minPointsPerVoxel, undefined);
          assert.equal(g().doc.nodes.find((n) => n.id === 'n_voxel')!.params!.minPointsPerVoxel, 5);
        },
      ],
      [
        '拖滑块：begin/commit 里改配方值合成一条撤销；图参数改名同步改每个配方里的键',
        () => {
          g().createRecipe('A');
          selectRecipe('A');
          const steps = g().past.length;
          g().begin();
          for (const v of [0.007, 0.008, 0.009]) g().editGraphParamValue('planeTol', v);
          g().commit('拖动 planeTol');
          assert.equal(g().past.length, steps + 1);
          assert.equal(r().set.recipes[0]!.values.planeTol, 0.009);
          g().undo();
          assert.equal(r().set.recipes[0]!.values.planeTol, undefined);
          g().redo();
          g().renameGraphParam('planeTol', 'binTol');
          assert.deepEqual(Object.keys(r().set.recipes[0]!.values), ['binTol']);
          assert.equal(runParamsOf(g().doc)!.binTol, 0.009);
        },
      ],
    ],
    setup,
  );
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('失配报告：后端的报告阻止运行、按建议修复一步撤销；后发的请求赢，过期回包不落地', async () => {
  setup();
  const range: Mismatch = {
    kind: 'range',
    param: 'leafSize',
    message: '第 1 个分量不能大于 1',
    fix: { action: 'set', value: [1, 1, 1] },
    fixLabel: '夹到限位：[1,1,1]',
  };
  const blocked: Report = { items: [range], blocking: 1 };
  const clean: Report = { items: [], blocking: 0 };
  const calls: RecipeRulesRequest[] = [];
  installTransport({
    kind: 'tauri',
    recipeRules: fakeRules((e) => (Object.hasOwn(e.values, 'leafSize') ? blocked : clean), calls),
  });
  try {
    g().createRecipe('A');
    g().createRecipe('B');
    g().setRecipeValue('A', 'leafSize', [5, 5, 5]);
    assert.equal(currentRecipeBlocker(g().doc), null, '基础不用问后端');
    selectRecipe('A');
    const why = await currentRecipeBlocker(g().doc);
    assert.match(why!, /配方「A」有 1 处失配/);
    assert.match(why!, /leafSize（越界：第 1 个分量不能大于 1）/);
    assert.equal((calls.at(-1) as ReportRequest).recipes.length, 1, '报告没落地时只问当前配方');
    selectRecipe('B');
    assert.equal(await currentRecipeBlocker(g().doc), null);
    g().fixRecipe('A', blocked.items);
    assert.deepEqual(r().set.recipes[0]!.values.leafSize, [1, 1, 1]);
    assert.equal(
      (r().set.recipes[0]!.graph as Extract<RecipeGraphRef, { spec: unknown }>).spec,
      g().doc.params,
      '修过的配方记成当前图',
    );
    g().undo();
    assert.deepEqual(r().set.recipes[0]!.values.leafSize, [5, 5, 5]);

    const pending: { req: ReportRequest; d: ReturnType<typeof deferred<RulesAnswer>> }[] = [];
    installTransport({
      kind: 'tauri',
      recipeRules: asRules((req) => {
        const d = deferred<RulesAnswer>();
        pending.push({ req: req as ReportRequest, d });
        return d.promise;
      }),
    });
    const answer = (i: number, report: Report) =>
      pending[i]!.d.resolve(pending[i]!.req.recipes.map(() => report));
    requestRecipeReports(g().doc, r().set);
    g().setRecipeValue('B', 'planeTol', 0.02);
    requestRecipeReports(g().doc, r().set);
    assert.equal(pending.length, 1, '同一时刻只有一个请求在路上');
    answer(0, blocked);
    await tick();
    assert.equal(pending.length, 2, '路上时又变了：接着算最新的那份');
    assert.equal(pending[1]!.req.recipes[1]!.values.planeTol, 0.02);
    answer(1, clean);
    await tick();
    selectRecipe('A');
    assert.equal(await currentRecipeBlocker(g().doc), null, '落地的是后发的那份');
    assert.equal(pending.length, 2, '已经落地的报告直接用，不再问后端');

    g().setRecipeValue('B', 'planeTol', 0.03);
    selectRecipe('B');
    const judging = currentRecipeBlocker(g().doc);
    assert.deepEqual(
      pending[2]!.req.recipes.map((e) => e.name),
      ['B'],
    );
    selectRecipe('A');
    answer(2, blocked);
    assert.equal(
      await judging,
      null,
      '等 B 的报告时切到了 A：按 A（已落地、无失配）判定，与随后交给 core 的取值出自同一个配方',
    );
  } finally {
    installTransport({ kind: 'static' });
  }
});

test('配方文件所有权：延迟读取、选择路径和确认不污染其他标签，取消或失败后可继续', async () => {
  const text = JSON.stringify({ schemaVersion: 1, name: 'Imported', values: {} });
  const rules = fakeRules();
  function arrange(readRecipeFile: Transport['readRecipeFile']) {
    settleModal(null);
    setDialogs(undefined);
    installTransport({ kind: 'static', readRecipeFile, recipeRules: rules });
    invalidateRecipeLoad();
    useExecutionStore.getState().reset();
    useUiStore.setState({ previewing: false, path: [], autoRun: false });
    assert.equal(
      restoreFlowDocuments({
        activeId: 'a',
        tabs: [
          {
            id: 'a',
            doc: { ...structuredClone(example), id: 'a' },
            filePath: 'A.lyflow.json',
            dirty: false,
          },
          {
            id: 'b',
            doc: { ...structuredClone(example), id: 'b' },
            filePath: 'B.lyflow.json',
            dirty: false,
          },
        ],
      }),
      true,
    );
    resetRecipes('A.recipes', 'ready');
    return startFlowTabs();
  }
  {
    const gate = deferred<string>();
    const stop = arrange(() => gate.promise);
    try {
      const pending = importRecipeFrom('external.lyflow-recipe.json');
      await tick();
      assert.equal(await switchTab('b'), true);
      const untouched = r().set;
      gate.resolve(text);
      assert.equal(await pending, null);
      assert.equal(r().set, untouched);
      assert.equal(g().dirty, false);
      assert.equal(await switchTab('a'), true);
      assert.deepEqual(r().set.recipes, []);
      const returning = deferred<string>();
      installTransport({
        kind: 'static',
        readRecipeFile: () => returning.promise,
        recipeRules: rules,
      });
      const second = importRecipeFrom('external.lyflow-recipe.json');
      await tick();
      assert.equal(await switchTab('b'), true);
      assert.equal(await switchTab('a'), true);
      returning.resolve(text);
      assert.equal(await second, null, '切走再回原标签也使旧导入失效');
      assert.deepEqual(r().set.recipes, []);
      const changedHost = deferred<string>();
      installTransport({
        kind: 'static',
        readRecipeFile: () => changedHost.promise,
        recipeRules: rules,
      });
      const third = importRecipeFrom('external.lyflow-recipe.json');
      await tick();
      installTransport({ kind: 'static', readRecipeFile: async () => text, recipeRules: rules });
      changedHost.resolve(text);
      assert.equal(await third, null, '宿主改变时丢弃旧后端返回的配方');
      assert.deepEqual(r().set.recipes, []);
    } finally {
      stop();
    }
  }
  {
    const picker = deferred<string | null>();
    const stop = arrange(async () => text);
    setDialogs({ ...browserDialogs, pickRecipePath: () => picker.promise });
    try {
      const pending = importRecipeInteractive();
      assert.equal(await switchTab('b'), true);
      picker.reject(new Error('native picker failed'));
      await tick();
      assert.equal(useModalStore.getState().current, null, '切换后不在新标签弹出旧操作的输入框');
      assert.equal(await pending, null);
      assert.deepEqual(r().set.recipes, []);
    } finally {
      settleModal(null);
      stop();
      setDialogs(undefined);
    }
  }
  {
    let reads = 0;
    const picker = deferred<string | null>();
    const stop = arrange(async () => {
      reads += 1;
      return text;
    });
    setDialogs({ ...browserDialogs, pickRecipePath: () => picker.promise });
    try {
      const pending = importRecipeInteractive();
      assert.equal(await switchTab('b'), true);
      picker.resolve('external.lyflow-recipe.json');
      assert.equal(await pending, null);
      assert.equal(reads, 0, '文件选择等待期间已切标签，不再发起导入');
      assert.deepEqual(r().set.recipes, []);
      assert.equal(r().current, null);
    } finally {
      stop();
      setDialogs(undefined);
    }
  }
  {
    const stop = arrange(async () => text);
    try {
      assert.equal(g().createRecipe('Imported'), true);
      const pending = importRecipeFrom('external.lyflow-recipe.json');
      await tick();
      assert.equal(useModalStore.getState().current?.kind, 'text');
      settleModal({ value: 'Renamed', checked: false });
      const switched = switchTab('b');
      assert.equal(await pending, null);
      assert.equal(await switched, true);
      assert.deepEqual(r().set.recipes, []);
      assert.equal(await switchTab('a'), true);
      assert.deepEqual(
        r().set.recipes.map((entry) => entry.name),
        ['Imported'],
      );
    } finally {
      settleModal(null);
      stop();
    }
  }
  {
    const stop = arrange(async () => {
      throw new Error('read failed');
    });
    try {
      await assert.rejects(importRecipeFrom('broken.lyflow-recipe.json'), /read failed/);
      assert.equal(await switchTab('b'), true);
      assert.equal(await switchTab('a'), true);
      setDialogs({ ...browserDialogs, pickRecipePath: async () => null });
      assert.equal(await importRecipeInteractive(), null);
      installTransport({ kind: 'static', readRecipeFile: async () => text, recipeRules: rules });
      setDialogs({ ...browserDialogs, pickRecipePath: async () => 'external.lyflow-recipe.json' });
      assert.equal(await importRecipeInteractive(), 'Imported');
      assert.equal(r().current, 'Imported');
      assert.deepEqual(
        r().set.recipes.map((entry) => entry.name),
        ['Imported'],
      );
      assert.equal(recipesDirty(), true);
      assert.equal(await switchTab('b'), true);
      assert.deepEqual(r().set.recipes, []);
      assert.equal(r().current, null);
      assert.equal(g().dirty, false);
    } finally {
      stop();
      setDialogs(undefined);
      installTransport({ kind: 'static' });
    }
  }
  {
    const writes: [string, string][] = [];
    const stop = arrange(async () => text);
    const addShared = (origin: string) =>
      assert.equal(
        g().addImportedRecipe({
          id: `shared-${origin}`,
          name: 'Shared',
          values: { origin },
          graph: null,
          updatedAt: null,
        }),
        true,
      );
    try {
      addShared('A');
      assert.equal(await switchTab('b'), true);
      resetRecipes('B.recipes', 'ready');
      addShared('B');
      assert.equal(await switchTab('a'), true);
      installTransport({
        kind: 'static',
        recipeRules: rules,
        writeRecipeFile: async (path, value) => {
          writes.push([path, value]);
        },
      });
      for (const result of ['resolve', 'reject']) {
        const picker = deferred<string | null>();
        setDialogs({ ...browserDialogs, pickRecipePath: () => picker.promise });
        const pending = exportRecipeInteractive('Shared');
        assert.equal(await switchTab('b'), true);
        const untouched = r().set;
        if (result === 'resolve') picker.resolve('A-output.lyflow-recipe.json');
        else picker.reject(new Error('native picker failed'));
        await tick();
        assert.equal(useModalStore.getState().current, null, '过期导出不在新标签弹路径输入框');
        assert.equal(await pending, false);
        assert.deepEqual(writes, [], '不能把新标签的同名配方写进旧标签选择的文件');
        assert.equal(r().set, untouched);
        assert.equal(await switchTab('a'), true);
      }
      const replacementPicker = deferred<string | null>();
      setDialogs({ ...browserDialogs, pickRecipePath: () => replacementPicker.promise });
      const replaced = exportRecipeInteractive('Shared');
      g().loadDoc(structuredClone(g().doc), g().filePath);
      resetRecipes('A.recipes', 'ready');
      addShared('Reloaded');
      replacementPicker.resolve('before-reload.lyflow-recipe.json');
      assert.equal(await replaced, false, '同ID同路径重新加载文档也使旧导出失效');
      assert.deepEqual(writes, []);
      setDialogs(browserDialogs);
      const pending = exportRecipeInteractive('Shared');
      assert.equal(useModalStore.getState().current?.kind, 'text');
      settleModal({ value: 'manual-output.lyflow-recipe.json', checked: false });
      const switched = switchTab('b');
      assert.equal(await pending, false);
      assert.equal(await switched, true);
      assert.deepEqual(writes, []);
    } finally {
      settleModal(null);
      stop();
      setDialogs(undefined);
      installTransport({ kind: 'static' });
    }
  }
  {
    const writes: [string, WrittenRecipe][] = [];
    let gate = deferred();
    const stop = arrange(async () => text);
    try {
      assert.equal(
        g().addImportedRecipe({
          id: 'shared-a',
          name: 'Shared',
          values: { origin: 'A' },
          graph: null,
          updatedAt: null,
        }),
        true,
      );
      installTransport({
        kind: 'static',
        recipeRules: rules,
        writeRecipeFile: async (path, value) => {
          writes.push([path, JSON.parse(value) as WrittenRecipe]);
          await gate.promise;
        },
      });
      const direct = exportRecipeTo('Shared', 'direct-output.lyflow-recipe.json');
      await tick();
      assert.equal(writes.length, 1);
      assert.equal(await switchTab('b'), true);
      resetRecipes('B.recipes', 'ready');
      assert.equal(
        g().addImportedRecipe({
          id: 'shared-b',
          name: 'Shared',
          values: { origin: 'B' },
          graph: null,
          updatedAt: null,
        }),
        true,
      );
      gate.resolve();
      await direct;
      assert.deepEqual(writes[0]![1].values, { origin: 'A' });
      assert.equal(writes[0]![1].graphId, 'a', '直接导出在等待写入前已捕获原图和原配方');
      assert.equal(await switchTab('a'), true);
      setDialogs({
        ...browserDialogs,
        pickRecipePath: async () => 'pending-output.lyflow-recipe.json',
      });
      gate = deferred();
      const pending = exportRecipeInteractive('Shared');
      await tick();
      assert.equal(writes.length, 2);
      assert.equal(await switchTab('b'), true);
      useUiStore.setState({ toast: null });
      gate.reject(new Error('write failed'));
      assert.equal(await pending, false);
      assert.equal(useUiStore.getState().toast, null, '不把旧标签的写入错误提示到新标签');
      assert.deepEqual(writes[1]![1].values, { origin: 'A' });
      assert.equal(await switchTab('a'), true);
      const before = { doc: g().doc, set: r().set, saved: r().saved, current: r().current };
      installTransport({
        kind: 'static',
        recipeRules: rules,
        writeRecipeFile: async (path, value) => {
          writes.push([path, JSON.parse(value) as WrittenRecipe]);
        },
      });
      assert.equal(await exportRecipeInteractive('Shared'), true);
      assert.deepEqual(writes[2]![1].values, { origin: 'A' });
      assert.equal(writes[2]![1].graphId, 'a');
      assert.equal(g().doc, before.doc);
      assert.equal(r().set, before.set);
      assert.equal(r().saved, before.saved);
      assert.equal(r().current, before.current);
      setDialogs({ ...browserDialogs, pickRecipePath: async () => null });
      assert.equal(await exportRecipeInteractive('Shared'), false);
      assert.equal(writes.length, 3);
      assert.equal(await switchTab('b'), true);
    } finally {
      stop();
      setDialogs(undefined);
      installTransport({ kind: 'static' });
    }
  }
});

test('新图第一次存盘时问不到配方目录：不停在 loading（否则一直挡住切换工作流），配方照样能建', async () => {
  setup();
  const path = 'C:/flows/new.lyflow.json';
  installTransport({
    kind: 'tauri',
    recipeRules: asRules(async (req) => {
      if (req.op === 'dir') throw new Error('后端断开');
      return fakeRules()(req);
    }),
  });
  try {
    resetRecipes(null, 'none');
    useGraphStore.setState({ filePath: path });
    followGraphPath(path);
    assert.equal(r().status, 'loading');
    await tick();
    assert.equal(r().status, 'error');
    assert.deepEqual(r().problems, [{ file: 'new.lyflow.json', message: '后端断开' }]);
    g().createRecipe('A');
    assert.equal(r().set.recipes.length, 1, '配方照样能建，目录等存盘时再算');
  } finally {
    installTransport({ kind: 'static' });
  }
});

test('配方存盘：盖掉没读进来的同名文件前先问；撞上外部改动时，覆盖只留编辑器里的，重新载入把列出的都读进来、默认配方不丢；改名中途失败改回原名', async () => {
  const path = 'C:/flows/g.lyflow.json';
  const ext = '.lyflow-recipe.json';
  const broken = '<<<<<<< HEAD';
  const recipe = (leafSize: number) => JSON.stringify({ values: { leafSize } });
  const taken = (name: string) => `${name}${ext}：目录里已经有同名文件（不是这个编辑器写的）`;
  const modified = (name: string) => `${name}${ext}：在编辑器外被修改过`;
  const deleted = (name: string) => `${name}${ext}：在编辑器外被删除了`;
  const indexFile = 'index.json';
  const isIndex = (name: string) => name.toLowerCase() === indexFile;
  const index = (defaultName: string | null, order: string[]) =>
    JSON.stringify({ defaultName, order } satisfies RecipeIndex);
  /** 盘上的文件：配方名（或 index.json）→ 原文。 */
  let disk: Record<string, string> = {};
  /** 像 Windows 那样不分大小写：只差大小写的名字指的是同一个文件。 */
  let ignoreCase = false;
  let renamesLeft = Infinity;
  const nameOf = (file: string) => file.slice(file.lastIndexOf('/') + 1).replace(ext, '');
  const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const find = (file: string) =>
    Object.keys(disk).find((k) => (ignoreCase ? sameName(k, nameOf(file)) : k === nameOf(file)));
  const remove = (file: string) => {
    const at = find(file);
    if (at !== undefined) delete disk[at];
  };
  const put = (file: string, text: string) => {
    remove(file);
    disk[nameOf(file)] = text;
  };
  const setLeafSize = (name: string, leafSize: number) => {
    selectRecipe(name);
    g().setParam('n_voxel', 'leafSize', leafSize);
  };
  const create = (name: string, leafSize: number) => {
    g().createRecipe(name);
    setLeafSize(name, leafSize);
  };
  const createA = () => {
    create('A', 1);
    g().setDefaultRecipe('A');
  };
  const renameAToDefaultB = () => {
    g().renameRecipe('A', 'B');
    g().setDefaultRecipe('B');
  };

  /** 存一次：返回问到的文件；没给答案就按取消。 */
  async function save(answer: string | null = null) {
    const pending = prepareRecipeSave(g().doc, path);
    await tick();
    const modal = useModalStore.getState().current;
    const asked = modal?.kind === 'choice' ? modal.items : [];
    settleModal(answer);
    const plan = await pending;
    if (plan && plan !== 'cancelled') await commitRecipeSave(plan);
    return asked;
  }
  /** 盘上每个配方的 leafSize；读不懂的给原文。 */
  const onDisk = () =>
    Object.fromEntries(
      Object.entries(disk)
        .filter(([name]) => !isIndex(name))
        .map(([name, text]) => [
          name,
          text === broken ? text : (JSON.parse(text) as WrittenRecipe).values.leafSize,
        ]),
    );

  const cases: {
    name: string;
    before: Record<string, string>;
    edit: () => void;
    outside?: () => void;
    answer: string;
    asked: string[];
    after: Record<string, unknown>;
    /** 存完内存里的配方，不写就和盘上一样。 */
    loaded?: Record<string, unknown>;
    /** 默认配方换成了哪个，不写就还是存盘前那个。 */
    defaultName?: string;
    /** 盘上同时有只差大小写的两个文件，不分大小写的目录里摆不出来。 */
    caseSensitive?: boolean;
  }[] = [
    {
      name: '同名的坏文件：问了，取消就不动它',
      before: { A: broken },
      edit: () => g().createRecipe('A'),
      answer: 'cancel',
      asked: [taken('A')],
      after: { A: broken },
    },
    {
      name: '只差大小写的坏文件：照样问，报的是盘上的文件名',
      before: { a: broken },
      edit: () => g().createRecipe('A'),
      answer: 'cancel',
      asked: [taken('a')],
      after: { a: broken },
    },
    {
      name: '外面冒出只差大小写的文件，重新载入：读进来的是盘上那个',
      before: {},
      edit: createA,
      outside: () => (disk.a = recipe(9)),
      answer: 'reload',
      asked: [taken('a')],
      after: { a: 9 },
    },
    {
      name: '外面冒出只差大小写的文件，覆盖：只留编辑器里的那个',
      before: {},
      edit: createA,
      outside: () => (disk.a = recipe(9)),
      answer: 'overwrite',
      asked: [taken('a')],
      after: { A: 1 },
    },
    {
      name: '自己的文件在外面只改了大小写，重新载入：读进来的是盘上那个',
      before: { A: recipe(1) },
      edit: () => setLeafSize('A', 2),
      outside: () => (disk = { a: recipe(9) }),
      answer: 'reload',
      asked: [modified('a')],
      after: { a: 9 },
    },
    {
      name: '自己的文件在外面只改了大小写，覆盖：只留编辑器里的那个',
      before: { A: recipe(1) },
      edit: () => setLeafSize('A', 2),
      outside: () => (disk = { a: recipe(9) }),
      answer: 'overwrite',
      asked: [modified('a')],
      after: { A: 2 },
    },
    {
      name: '自己的文件在外面只改了大小写，编辑器里删掉重建了一个，覆盖：只留重建的那个',
      before: { A: recipe(7) },
      edit: () => {
        g().deleteRecipe('A');
        createA();
      },
      outside: () => (disk = { a: recipe(9) }),
      answer: 'overwrite',
      asked: [modified('a')],
      after: { A: 1 },
    },
    {
      name: '自己的文件在外面只改了大小写，编辑器里改了名又新建了一个，覆盖：编辑器里的两个都在',
      before: { A: recipe(7) },
      edit: () => {
        renameAToDefaultB();
        create('A', 1);
      },
      outside: () => (disk = { a: recipe(9) }),
      answer: 'overwrite',
      asked: [modified('a')],
      after: { A: 1, B: 7 },
    },
    {
      name: '自己的文件还在，外面又多出只差大小写的，覆盖：只留编辑器里的那个',
      before: { A: recipe(1) },
      edit: () => setLeafSize('A', 2),
      outside: () => (disk.a = recipe(9)),
      answer: 'overwrite',
      asked: [taken('a')],
      after: { A: 2 },
      caseSensitive: true,
    },
    {
      name: '外面冒出两个只差大小写的，重新载入：只收一个',
      before: {},
      edit: createA,
      outside: () => (disk = { A: recipe(8), a: recipe(9) }),
      answer: 'reload',
      asked: [taken('A'), taken('a')],
      after: { A: 8, a: 9 },
      loaded: { A: 8 },
      caseSensitive: true,
    },
    {
      name: '外面冒出两个只差大小写的，覆盖：只留编辑器里的那个',
      before: {},
      edit: createA,
      outside: () => (disk = { A: recipe(8), a: recipe(9) }),
      answer: 'overwrite',
      asked: [taken('A'), taken('a')],
      after: { A: 1 },
      caseSensitive: true,
    },
    {
      name: '改名的源在外面被删了：直接写新文件',
      before: { A: recipe(1) },
      edit: () => g().renameRecipe('A', 'B'),
      outside: () => delete disk.A,
      answer: 'overwrite',
      asked: [deleted('A')],
      after: { B: 1 },
    },
    {
      name: '改名的目标在外面冒出来了：换成编辑器里的版本',
      before: { A: recipe(1) },
      edit: () => g().renameRecipe('A', 'B'),
      outside: () => (disk.B = recipe(9)),
      answer: 'overwrite',
      asked: [taken('B')],
      after: { B: 1 },
    },
    {
      name: '改名的目标在外面冒出只差大小写的：只留编辑器里的那个',
      before: { A: recipe(1) },
      edit: () => g().renameRecipe('A', 'B'),
      outside: () => (disk.b = recipe(9)),
      answer: 'overwrite',
      asked: [taken('b')],
      after: { B: 1 },
    },
    {
      name: '改名的源被删了，目标又冒出只差大小写的：只留编辑器里的那个',
      before: { A: recipe(1) },
      edit: () => g().renameRecipe('A', 'B'),
      outside: () => (disk = { b: recipe(9) }),
      answer: 'overwrite',
      asked: [deleted('A'), taken('b')],
      after: { B: 1 },
    },
    {
      name: '改名的源在外面被改了，重新载入：改名作罢，默认配方还是它',
      before: { A: recipe(1) },
      edit: renameAToDefaultB,
      outside: () => (disk.A = recipe(5)),
      answer: 'reload',
      asked: [modified('A')],
      after: { A: 5 },
    },
    {
      name: '改名的源在外面被改坏了，重新载入：改了名的照常存',
      before: { A: recipe(1) },
      edit: renameAToDefaultB,
      outside: () => (disk.A = broken),
      answer: 'reload',
      asked: [modified('A')],
      after: { A: broken, B: 1 },
      loaded: { B: 1 },
    },
    {
      name: '改名的目标在外面冒出来了，重新载入：旧文件也读回来',
      before: { A: recipe(1) },
      edit: renameAToDefaultB,
      outside: () => (disk.B = recipe(9)),
      answer: 'reload',
      asked: [taken('B')],
      after: { A: 1, B: 9 },
    },
    {
      name: '改名的源被改了、目标也冒出来了，重新载入：两个都读进来',
      before: { A: recipe(1) },
      edit: renameAToDefaultB,
      outside: () => (disk = { A: recipe(5), B: recipe(9) }),
      answer: 'reload',
      asked: [modified('A'), taken('B')],
      after: { A: 5, B: 9 },
    },
    {
      name: '改名的源被改了、目标冒出只差大小写的，重新载入：两个都读进来',
      before: { A: recipe(1) },
      edit: renameAToDefaultB,
      outside: () => (disk = { A: recipe(5), b: recipe(9) }),
      answer: 'reload',
      asked: [modified('A'), taken('b')],
      after: { A: 5, b: 9 },
    },
    {
      name: '改名后又新建了原名的，原文件在外面被改了，重新载入：只换掉新建的那个',
      before: { A: recipe(1) },
      edit: () => {
        renameAToDefaultB();
        create('A', 2);
      },
      outside: () => (disk.A = recipe(5)),
      answer: 'reload',
      asked: [modified('A')],
      after: { A: 5, B: 1 },
    },
    {
      name: '改名后又新建了原名的，改名的目标在外面冒出来了，重新载入：没列出的新建那个照常存',
      before: { A: recipe(1) },
      edit: () => {
        renameAToDefaultB();
        create('A', 2);
      },
      outside: () => (disk.B = recipe(9)),
      answer: 'reload',
      asked: [taken('B')],
      after: { A: 2, B: 9 },
      defaultName: 'B',
    },
    {
      name: '对换名字的一个在外面被改了，重新载入：另一个照编辑器里的存',
      before: { A: recipe(1), B: recipe(2) },
      edit: () => {
        g().renameRecipe('A', 'C');
        g().renameRecipe('B', 'A');
        g().renameRecipe('C', 'B');
        setLeafSize('B', 7);
      },
      outside: () => (disk.A = recipe(5)),
      answer: 'reload',
      asked: [modified('A')],
      after: { A: 5, B: 7 },
    },
    {
      name: '接连改名，最后一个的目标在外面冒出来了，重新载入：前一个照编辑器里的存',
      before: { A: recipe(1), B: recipe(2) },
      edit: () => {
        g().renameRecipe('B', 'C');
        renameAToDefaultB();
        setLeafSize('B', 8);
      },
      outside: () => (disk.C = recipe(9)),
      answer: 'reload',
      asked: [taken('C')],
      after: { B: 8, C: 9 },
    },
    {
      name: '改了名还没存，索引在外面换了顺序，重新载入：默认配方还是它',
      before: { A: recipe(1), [indexFile]: index('A', ['A']) },
      edit: () => g().renameRecipe('A', 'B'),
      outside: () => (disk[indexFile] = index('A', ['C', 'A'])),
      answer: 'reload',
      asked: [`${indexFile}：在编辑器外被修改过`],
      after: { B: 1 },
    },
    {
      name: '改了名还没存，索引在外面把默认换成了它，重新载入：跟着换',
      before: { A: recipe(1), D: recipe(4), [indexFile]: index('D', ['A', 'D']) },
      edit: () => g().renameRecipe('A', 'B'),
      outside: () => (disk[indexFile] = index('A', ['A', 'D'])),
      answer: 'reload',
      asked: [`${indexFile}：在编辑器外被修改过`],
      after: { B: 1, D: 4 },
      defaultName: 'B',
    },
    {
      name: '索引在外面把默认换成编辑器没读进来的配方，重新载入：默认配方不变',
      before: { A: recipe(1), [indexFile]: index('A', ['A']) },
      edit: () => create('D', 4),
      outside: () => (disk = { ...disk, C: recipe(3), [indexFile]: index('C', ['A', 'C']) }),
      answer: 'reload',
      asked: [`${indexFile}：在编辑器外被修改过`],
      after: { A: 1, C: 3, D: 4 },
      loaded: { A: 1, D: 4 },
    },
    {
      name: '索引（文件名大小写不拘）在外面换了默认配方，重新载入：跟着换',
      before: { A: recipe(1), B: recipe(2), 'Index.json': index('A', ['A', 'B']) },
      edit: () => create('D', 4),
      outside: () => (disk['Index.json'] = index('B', ['A', 'B'])),
      answer: 'reload',
      asked: ['Index.json：在编辑器外被修改过'],
      after: { A: 1, B: 2, D: 4 },
      defaultName: 'B',
    },
    {
      name: '只改大小写：碰到的是自己的旧文件，不问',
      before: { A: recipe(1) },
      edit: () => g().renameRecipe('A', 'a'),
      answer: 'overwrite',
      asked: [],
      after: { a: 1 },
    },
    {
      name: '只改大小写撞上另一个坏文件',
      before: { A: recipe(1), a: broken },
      edit: () => g().renameRecipe('A', 'a'),
      answer: 'overwrite',
      asked: [taken('a')],
      after: { a: 1 },
      caseSensitive: true,
    },
    {
      name: '删掉旧的再建只差大小写的，撞上另一个坏文件，重新载入：只问一次，旧的照常删',
      before: { A: recipe(1), a: broken, B: recipe(2) },
      edit: () => {
        g().deleteRecipe('A');
        g().createRecipe('a');
      },
      answer: 'reload',
      asked: [taken('a')],
      after: { a: broken, B: 2 },
      loaded: { B: 2 },
      caseSensitive: true,
    },
  ];
  installTransport({
    kind: 'tauri',
    recipeRules: fakeRules(),
    listRecipeDir: async () => ({
      exists: true,
      files: Object.keys(disk)
        .sort()
        .map((name) => ({ name: isIndex(name) ? name : name + ext, modified: null })),
    }),
    readRecipeFile: async (file) => {
      const at = find(file);
      if (at === undefined) throw new Error('没有这个文件');
      return disk[at]!;
    },
    writeRecipeFile: async (file, text) => put(file, text),
    deleteRecipeFile: async (file) => remove(file),
    renameRecipeFile: async (from, to) => {
      const at = find(from);
      const blocked = find(to) !== undefined && !sameName(nameOf(from), nameOf(to));
      if (at === undefined || blocked) throw new Error('改不了名');
      renamesLeft -= 1;
      if (renamesLeft === 0) throw new Error('文件被占用');
      const text = disk[at]!;
      delete disk[at];
      put(to, text);
    },
  });
  try {
    for (ignoreCase of [false, true]) {
      for (const c of cases) {
        if (ignoreCase && c.caseSensitive) continue;
        const label = `${ignoreCase ? '不分' : '分'}大小写的目录，${c.name}`;
        setup();
        disk = { ...c.before };
        await loadRecipesFor(path);
        c.edit();
        c.outside?.();
        const defaultId = r().set.recipes.find((e) => e.name === r().set.defaultName)?.id;
        assert.deepEqual(await save(c.answer), c.asked, label);
        assert.deepEqual(onDisk(), c.after, label);
        if (c.answer === 'cancel') continue;
        assert.equal(recipesDirty(), false, label);
        const loaded = c.loaded ?? c.after;
        const { recipes, defaultName } = r().set;
        assert.deepEqual(
          Object.fromEntries(recipes.map((e) => [e.name, e.values.leafSize])),
          loaded,
          `${label}：内存里的配方`,
        );
        if (c.defaultName) assert.equal(defaultName, c.defaultName, label);
        else
          assert.equal(
            recipes.find((e) => e.name === defaultName)?.id,
            defaultId,
            `${label}：默认配方还是它`,
          );
        assert.equal(
          (JSON.parse(disk[indexFile]!) as RecipeIndex).defaultName,
          defaultName,
          `${label}：index.json 记的默认配方`,
        );
        assert.deepEqual(
          new Set(r().diskText.keys()),
          new Set([...Object.keys(loaded).map((name) => name + ext), indexFile]),
          `${label}：不再记着旧文件`,
        );
      }
    }

    // 两个配方对换名字，第二段改到一半失败：一个已经到位、一个还停在临时名上，都改回去；原因没了再存就成
    setup();
    disk = { A: recipe(1), B: recipe(2) };
    await loadRecipesFor(path);
    g().renameRecipe('A', 'C');
    g().renameRecipe('B', 'A');
    g().renameRecipe('C', 'B');
    renamesLeft = 4;
    await assert.rejects(save(), /文件被占用/);
    assert.deepEqual(onDisk(), { A: 1, B: 2 });
    assert.deepEqual(await save(), [], '改回去之后不当成外部修改');
    assert.deepEqual(onDisk(), { A: 2, B: 1 });
  } finally {
    settleModal(null);
    installTransport({ kind: 'static' });
  }
});
