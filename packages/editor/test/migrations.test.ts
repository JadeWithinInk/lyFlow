// 旧图原样打开：编辑器不改写旧节点，迁移诊断与其他校验诊断一样挂到节点上，由用户手动修改。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { useGraphStore } from '../src/store/graph.ts';
import { useManifestStore } from '../src/store/manifest.ts';
import { errorsOf, useValidationStore } from '../src/store/validation.ts';
import { useUiStore } from '../src/store/ui.ts';
import { followLibrary, useLibraryStore } from '../src/store/library.ts';
import { usePythonStore } from '../src/store/python.ts';
import {
  defaultPythonConfig,
  normalizePythonConfig,
  pythonConfigProblem,
  unsupportedPythonSettings,
} from '../src/lib/pythonConfig.ts';
import { HttpTransport, TauriTransport, StaticTransport } from '../src/transport/index.ts';
import type {
  LibraryStatus,
  PythonRefresh,
  PythonRuntimeConfig,
  PythonRuntimeStatus,
  PythonSettings,
  RenderRequest,
  Transport,
} from '../src/transport/types.ts';
import type { GraphDiagnostic } from '../src/types/execution.ts';
import type { GraphDoc } from '../src/types/graph.ts';
import type { OperatorDesc, OperatorManifestBundle } from '../src/types/manifest.ts';
import { deferred, installTransport } from './helpers.ts';

const plainDoc = () => JSON.parse(JSON.stringify(useGraphStore.getState().doc)) as GraphDoc;

test('旧图原样打开：不改写、不标脏；迁移诊断是 error，挂到节点上标红，notes 原样保留', () => {
  const before: GraphDoc = {
    schemaVersion: 1,
    id: '01J8XQZ4K7N3M2R5V8W1YB6TCF',
    nodes: [
      { id: 'g', op: 'gen.synthetic', ui: { position: { x: 0, y: 0 } } },
      {
        id: 's',
        op: 'filter.random_sample',
        opVersion: '1.0.0',
        params: { count: 250 },
        ui: { position: { x: 300, y: 0 } },
      },
    ],
    edges: [{ id: 'e', from: { node: 'g', port: 'cloud' }, to: { node: 's', port: 'cloud' } }],
    meta: { contractUpgradeHistory: [{ schemaVersion: 1, appliedSources: [] }] },
    contractUpgrade: { schemaVersion: 1, rules: [{ kind: 'planeCalib.v1' }] },
  };
  useGraphStore.getState().loadDoc(structuredClone(before), 'g.lyflow.json');
  const migration: GraphDiagnostic = {
    kind: 'migration',
    nodeId: 's',
    severity: 'error',
    phase: 'validate',
    code: 'migration',
    message:
      '节点存于 filter.random_sample v1.0.0，当前是 v2.0.0：按迁移说明手动修改本节点后才能运行',
    notes: ['参数 count：已改名为 keepCount，取值与含义不变'],
  };
  try {
    useValidationStore.getState().set([migration]);
    assert.deepEqual(errorsOf(useValidationStore.getState().byNode.get('s') ?? []), [migration]);
    const g = useGraphStore.getState();
    assert.deepEqual([plainDoc(), g.dirty, g.past.length], [before, false, 0]);
  } finally {
    useValidationStore.getState().reset();
  }
});

test('库状态：启动后补齐库算子和 Python 节点；问题变了才提示，只有不支持的宿主静默', async () => {
  const op = (id: string): OperatorDesc => ({
    id,
    label: id,
    version: '1.0.0',
    category: 'Test',
    inputs: [],
    outputs: [],
    params: [],
  });
  const bundle = (...ids: string[]): OperatorManifestBundle => ({
    schemaVersion: 1,
    types: [],
    operators: ids.map(op),
  });
  const broken = 'D:/libs/broken.lyflow-op.json 不是合法 JSON';
  const copied = '库算子 id 重复: lib.clean（D:/libs/copy.lyflow-op.json）';
  const denied = '创建 D:/libs 失败：拒绝访问';
  const originalFetch = globalThis.fetch;
  const answers: (() => Promise<LibraryStatus>)[] = [];
  let fetched = 0;
  let validated = 0;
  let catalog = bundle('native.keep', 'lib.clean');
  installTransport({
    kind: 'tauri',
    getCoreInfo: async () => ({ version: 'test', operatorCount: 1, typeCount: 0 }),
    getLibraryStatus: () => answers.shift()!(),
    getManifest: async () => {
      fetched++;
      return catalog;
    },
    planGraph: async () => [],
    validateGraph: async () => {
      validated++;
      return [];
    },
  });
  const answer = (count: number, ...problems: string[]) =>
    answers.push(async () => ({ dirs: ['D:/libs'], count, problems }));
  const settle = () => new Promise((done) => setTimeout(done, 0));
  const toast = () => useUiStore.getState().toast?.text ?? null;
  const manifests = useManifestStore.getState();
  useUiStore.getState().hideToast();
  const stop = followLibrary();
  try {
    const scan = deferred<LibraryStatus>();
    answers.push(() => scan.promise);
    manifests.replaceBundle(bundle('native.keep'), 3);
    await settle();
    assert.deepEqual([useLibraryStore.getState().status, toast()], [null, null], '还没扫完');

    answer(1, broken, copied);
    scan.resolve({ dirs: ['D:/libs'], count: 1, problems: [broken, copied] });
    await settle();
    assert.ok(useManifestStore.getState().operatorsById.has('lib.clean'), '补上扫出来的库算子');
    assert.deepEqual(useLibraryStore.getState().status?.problems, [broken, copied]);
    assert.ok(toast()?.includes(broken), '提示带文件名和原因');
    await new Promise((done) => setTimeout(done, 250));
    assert.equal(validated, 1, '标成「算子缺失」的节点重新校验');

    const cases: [string, () => void, boolean][] = [
      ['问题没变', () => answer(1, broken, copied), false],
      ['问题变了', () => answer(1, copied), true],
      ['问题没了', () => answer(1), false],
      ['个数一直对不上的后端', () => answer(5), false],
      ['目录不可用', () => answers.push(() => Promise.reject(new Error(denied))), true],
    ];
    for (const [name, prepare, warned] of cases) {
      useUiStore.getState().hideToast();
      prepare();
      manifests.replaceBundle(bundle('native.keep', 'lib.clean'), 3);
      await settle();
      assert.equal(toast() !== null, warned, name);
      assert.equal(answers.length, 0, name);
    }
    assert.ok(toast()?.includes(denied));
    assert.ok(useLibraryStore.getState().status?.problems[0]?.includes(denied));
    assert.equal(fetched, 2, '个数对得上就不重取 manifest，对不上也只重取一次');

    catalog = bundle('native.keep');
    const loading = manifests.load();
    catalog = bundle('native.keep', 'py.test.ready');
    answer(0);
    answer(0);
    await loading;
    await settle();
    assert.ok(
      useManifestStore.getState().operatorsById.has('py.test.ready'),
      '库为空也补齐 Python 节点',
    );
    assert.equal(fetched, 4, '初始清单晚于更新通知到达时只补取一次');

    const late = deferred<LibraryStatus>();
    answers.push(() => late.promise);
    manifests.replaceBundle(bundle('native.keep'), 3);
    answer(0);
    manifests.replaceBundle(bundle('native.keep'), 3);
    late.reject(new Error(denied));
    await settle();
    assert.deepEqual(useLibraryStore.getState().status?.problems, [], '迟到的失败不覆盖新结果');

    installTransport(new HttpTransport('http://localhost:9000'));
    for (const status of [500, 501]) {
      useUiStore.getState().hideToast();
      globalThis.fetch = async () => new Response(JSON.stringify({ error: denied }), { status });
      manifests.replaceBundle(bundle('native.keep'), 3);
      await settle();
      assert.equal(toast()?.includes(denied) ?? false, status === 500, `HTTP ${status}`);
    }
    assert.deepEqual(useLibraryStore.getState().status, { dirs: [], count: 0, problems: [] });
  } finally {
    globalThis.fetch = originalFetch;
    stop();
    useUiStore.getState().hideToast();
  }
});

test('Python 节点管理：可选/只读宿主、异步刷新与缺依赖保护、迟到隔离及传输契约', async () => {
  const originalFetch = globalThis.fetch;
  const host = globalThis as unknown as { window?: unknown };
  const originalWindow = host.window;
  const config: PythonRuntimeConfig = {
    executable: 'C:/Python/python.exe',
    packagePaths: ['C:/nodes/package.py'],
    timeoutMs: 60_000,
  };
  const status: PythonRuntimeStatus = {
    ...config,
    configured: true,
    ready: true,
    operatorCount: 1,
    pythonVersion: '3.12.0',
    numpyVersion: '2.1.0',
    problems: [],
  };
  const settings: PythonSettings = { supported: true, editable: true, config, status };
  const native: OperatorDesc = {
    id: 'native.keep',
    label: '原生算子',
    version: '1.0.0',
    category: 'Test',
    inputs: [],
    outputs: [{ name: 'cloud', type: 'PointCloud' }],
    params: [],
  };
  const python: OperatorDesc = {
    ...native,
    id: 'py.pkg.node',
    inputs: [{ name: 'cloud', type: 'PointCloud' }],
    outputs: [{ name: 'value', type: 'Record' }],
    params: [{ name: 'gain', type: 'float', default: 2 }],
  };
  const bundle: OperatorManifestBundle = {
    schemaVersion: 1,
    types: ['PointCloud', 'Image', 'Measurement', 'Record'].map((name) => ({
      name,
      color: '#123456',
    })),
    operators: [native, python],
  };
  const refresh: PythonRefresh = { status, manifest: bundle };
  const state = () => usePythonStore.getState();
  try {
    assert.deepEqual(defaultPythonConfig(), {
      executable: '',
      packagePaths: [],
      timeoutMs: 60_000,
    });
    assert.deepEqual(
      normalizePythonConfig({
        executable: ' "C:/Python/python.exe" ',
        packagePaths: [' "C:/nodes/package.py" ', '', 'C:/nodes/package.py'],
        timeoutMs: 60_000,
      }),
      config,
      '路径清理并去重，超时保持毫秒',
    );
    const configCases: [string, PythonRuntimeConfig, boolean][] = [
      ['缺解释器', { ...config, executable: '' }, false],
      ['负超时', { ...config, timeoutMs: -1 }, false],
      ['超过一天', { ...config, timeoutMs: 86_400_001 }, false],
      ['最小毫秒边界', { ...config, timeoutMs: 1 }, true],
      ['一天边界', { ...config, timeoutMs: 86_400_000 }, true],
      ['小数毫秒', { ...config, timeoutMs: 1.5 }, false],
      ['无效数字', { ...config, timeoutMs: Number.NaN }, false],
      ['有效设置', config, true],
    ];
    for (const [name, candidate, valid] of configCases)
      assert.equal(pythonConfigProblem(candidate) === null, valid, name);
    installTransport({ kind: 'static' } satisfies Partial<Transport>);
    await state().load();
    assert.equal(state().settings!.supported, false, '旧宿主没有可选方法时仍能继续');
    assert.deepEqual(await new StaticTransport().getPythonSettings(), unsupportedPythonSettings());
    let writes = 0;
    installTransport({
      kind: 'http',
      getPythonSettings: async () => ({ ...settings, editable: false }),
      setPythonSettings: async () => {
        writes++;
        return refresh;
      },
    } satisfies Partial<Transport>);
    await state().load();
    state().edit({ executable: 'changed' });
    assert.deepEqual(
      [state().draft, await state().save(), await state().refresh(), writes],
      [config, false, false, 0],
      '只读宿主不改草稿且不写入',
    );
    const gate = deferred<PythonRefresh>();
    const received: PythonRuntimeConfig[] = [];
    let fail = false;
    installTransport({
      kind: 'tauri',
      getPythonSettings: async () => settings,
      setPythonSettings: async (next) => {
        received.push(next);
        return gate.promise;
      },
      refreshPythonNodes: async () => {
        if (fail) throw new Error('Python 服务不可用');
        return refresh;
      },
      planGraph: async () => [],
      validateGraph: async () => [],
    } satisfies Partial<Transport>);
    await state().load();
    useManifestStore
      .getState()
      .replaceBundle(
        { ...bundle, operators: [...bundle.operators, { ...python, id: 'py.removed' }] },
        0,
      );
    useGraphStore.getState().loadDoc(
      {
        schemaVersion: 1,
        id: 'python-test',
        nodes: [
          { id: 'n', op: native.id },
          { id: 'p', op: python.id, params: { gain: 4 } },
        ],
        edges: [{ id: 'np', from: { node: 'n', port: 'cloud' }, to: { node: 'p', port: 'cloud' } }],
      },
      null,
    );
    const graph = useGraphStore.getState().doc;
    useUiStore.setState({ inspectedOperator: 'py.removed', selectedNodes: new Set(['p']) });
    state().edit({
      executable: ' "C:/Python/python.exe" ',
      packagePaths: ['C:/nodes/package.py', 'C:/nodes/package.py'],
    });
    const saving = state().save();
    assert.equal(state().busy, true, '等待后端期间保持忙态');
    state().edit({ executable: 'ignored' });
    assert.equal(await state().refresh(), false, '忙态不重复刷新');
    const problems = [
      { path: config.executable, message: 'NumPy 未安装', traceback: 'ImportError: numpy' },
    ];
    gate.resolve({
      status: { ...status, ready: false, operatorCount: 0, problems },
      manifest: { ...bundle, operators: [native] },
    });
    assert.equal(await saving, true);
    assert.deepEqual(received, [config]);
    assert.deepEqual(
      {
        ready: state().settings!.status.ready,
        problems: state().settings!.status.problems,
        inspected: useUiStore.getState().inspectedOperator,
        selection: [...useUiStore.getState().selectedNodes],
        operators: [...useManifestStore.getState().operatorsById.keys()],
      },
      { ready: false, problems, inspected: null, selection: ['p'], operators: ['native.keep'] },
      '缺依赖不影响原生算子，不丢未知节点选择',
    );
    assert.equal(useGraphStore.getState().doc, graph, '刷新保留节点参数与连线的文档身份');
    assert.equal(await state().refresh(), true);
    assert.deepEqual(
      useManifestStore.getState().operatorsById.get(python.id)!.params,
      python.params,
      '现有表单直接消费Python参数描述',
    );
    const kept = useManifestStore.getState().bundle;
    fail = true;
    assert.deepEqual(
      [await state().refresh(), state().error, state().busy],
      [false, 'Python 服务不可用', false],
    );
    assert.equal(useManifestStore.getState().bundle, kept, '失败保留有效manifest');
    const late = deferred<PythonSettings>();
    installTransport({
      kind: 'http',
      getPythonSettings: () => late.promise,
    } satisfies Partial<Transport>);
    const pending = state().load();
    installTransport({ kind: 'static' } satisfies Partial<Transport>);
    await state().load();
    late.resolve(settings);
    await pending;
    assert.equal(state().settings!.supported, false, '旧宿主迟到回复不能覆盖新宿主');
    const calls: unknown[][] = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push([
        url,
        init.method ?? 'GET',
        init.body ? (JSON.parse(init.body as string) as unknown) : null,
      ]);
      return new Response(JSON.stringify(init.method ? refresh : settings));
    };
    const http = new HttpTransport('http://localhost:9000');
    assert.deepEqual(
      [
        await http.getPythonSettings(),
        await http.setPythonSettings(config),
        await http.refreshPythonNodes(),
      ],
      [settings, refresh, refresh],
    );
    assert.deepEqual(
      calls,
      [
        ['http://localhost:9000/lyflow/python/settings', 'GET', null],
        ['http://localhost:9000/lyflow/python/settings', 'PUT', config],
        ['http://localhost:9000/lyflow/python/refresh', 'POST', null],
      ],
      'HTTP路径、动词和正文',
    );
    const renderRequest: RenderRequest = {
      op: 'overlay',
      scene: {
        schemaVersion: 1,
        frame: { id: 'cam', unit: 'px', axes: ['u', 'v'], yDirection: 'down' },
        layers: [],
      },
      width: 4,
      height: 3,
    };
    let rendered: unknown[] = [];
    globalThis.fetch = async (url, init = {}) => {
      rendered = [url, init.method, JSON.parse(init.body as string)];
      return new Response(JSON.stringify({ svg: '<svg/>' }));
    };
    assert.equal(await http.renderSvg(renderRequest), '<svg/>', 'HTTP渲染取回包里的svg');
    assert.deepEqual(
      rendered,
      ['http://localhost:9000/lyflow/render', 'POST', renderRequest],
      'HTTP渲染的路径与正文',
    );
    const reply = (status: number, body: unknown) => async () =>
      new Response(JSON.stringify(body), { status });
    globalThis.fetch = reply(404, { error: '没有这个路由' });
    assert.deepEqual(
      await http.getRuntimeCapabilities(),
      { schemaVersion: 1 },
      '可选路由 404：没有运行时能力',
    );
    const failures: [number, string][] = [
      [401, '鉴权失败'],
      [500, '后端内部错误'],
    ];
    for (const [status, message] of failures) {
      globalThis.fetch = reply(status, { error: message });
      await assert.rejects(http.getRuntimeCapabilities(), { message }, `${status} 原样报错`);
    }
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    await assert.rejects(http.getRuntimeCapabilities(), TypeError, '网络错误原样报错');
    const invocations: unknown[][] = [];
    host.window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: unknown) => {
          invocations.push([command, args]);
          if (command === 'render_svg') return '<svg/>';
          return command === 'get_python_settings' ? settings : refresh;
        },
      },
    };
    const tauri = new TauriTransport();
    assert.deepEqual(
      [
        await tauri.getPythonSettings(),
        await tauri.setPythonSettings(config),
        await tauri.refreshPythonNodes(),
        await tauri.renderSvg(renderRequest),
      ],
      [settings, refresh, refresh, '<svg/>'],
    );
    assert.deepEqual(
      invocations,
      [
        ['get_python_settings', {}],
        ['set_python_settings', { config }],
        ['refresh_python_nodes', {}],
        ['render_svg', { request: renderRequest }],
      ],
      'Tauri命令与参数',
    );
    host.window = {
      __TAURI_INTERNALS__: {
        invoke: (command: string) =>
          // Tauri 的 command 返回 Err 时 reject 的就是字符串
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          Promise.reject(command === 'get_python_settings' ? '后端拒绝' : new TypeError('坏了')),
      },
    };
    await assert.rejects(
      tauri.getPythonSettings(),
      (e: unknown) => e instanceof Error && e.message === '后端拒绝',
      'command 的字符串 reject 包成 Error',
    );
    await assert.rejects(tauri.refreshPythonNodes(), TypeError, '本来就是 Error 的原样抛出');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete host.window;
    else host.window = originalWindow;
    installTransport({
      kind: 'static',
      planGraph: async () => [],
      validateGraph: async () => [],
    } satisfies Partial<Transport>);
    useUiStore.setState({ inspectedOperator: null, selectedNodes: new Set() });
    useGraphStore.getState().setTopologyLocked(false);
  }
});
