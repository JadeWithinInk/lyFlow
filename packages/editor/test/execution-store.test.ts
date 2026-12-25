// 执行 store 的「节点表反映哪一次运行」（store/execution 的 resultRunId，ADR-0027）：带 targets 的运行可能在桥接层排队，
// 开跑（run_started）之前视图照旧按上一次取；排队的那次没开跑就收场时，被抢占的那次留下的半截状态落成「已取消」。
// 真排队、真抢占由 bridge/src/execution.rs 的单测与 e2e noderun.mjs 的抢占组走；这里只钉 store 怎么接事件。
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

import { matchShortcut } from '../src/lib/keymap.ts';
import { resultBindingsChanged } from '../src/lib/resultBindings.ts';
import {
  docNodeKey,
  listGraphNodes,
  parseFinderQuery,
  searchGraphNodes,
} from '../src/lib/findNodes.ts';
import {
  culpritOf,
  errorNodeIds,
  failedUpstream,
  revealError,
  revealNodeError,
} from '../src/lib/revealError.ts';
import { describeEventNode, locateEventNode } from '../src/lib/subgraph.ts';
import { useGraphStore } from '../src/store/graph.ts';
import { useManifestStore } from '../src/store/manifest.ts';
import { prepareNewTab, switchTab, useFlowTabsStore } from '../src/store/flowTabs.ts';
import { useRunHistoryStore } from '../src/store/runHistory.ts';
import {
  aggregatedNodes,
  cancelCurrentRun,
  executionBusy,
  judgedNodesOf,
  onNodeTransition,
  restartRun,
  runControlsOf,
  startRun,
  subscribeExecutionEvents,
  useExecutionStore,
  type NodeExecution,
  type RunPhase,
} from '../src/store/execution.ts';
import { useUiStore } from '../src/store/ui.ts';
import { followTransport, HttpTransport, StaticTransport } from '../src/transport/index.ts';
import type { RunOptions, Transport } from '../src/transport/types.ts';
import type { Diagnostic, ExecutionEvent, NodeState } from '../src/types/execution.ts';
import type { GraphDoc, GraphNode } from '../src/types/graph.ts';
import type { OperatorDesc } from '../src/types/manifest.ts';
import { deferred, installTransport, readManifest } from './helpers.ts';

/** 不挂 React 也能装上真正的按键处理：这个 hook 只用 useEffect，换成当场执行的。 */
async function importShortcuts() {
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'react' && context.parentURL?.endsWith('/useShortcuts.ts')
        ? {
            url: 'data:text/javascript,export const useEffect = (run) => run()',
            shortCircuit: true,
          }
        : next(specifier, context),
  });
  try {
    return (await import('../src/hooks/useShortcuts.ts')).useShortcuts;
  } finally {
    hooks.deregister();
  }
}

type BeginArgs = Parameters<ReturnType<typeof useExecutionStore.getState>['beginRun']>;
type RunControlsInput = Parameters<typeof runControlsOf>[0];

let seqs = new Map<string, number>();
const ev = (runId: string, kind: ExecutionEvent['kind'], rest: Record<string, unknown> = {}) => {
  const seq = seqs.get(runId) ?? 0;
  seqs.set(runId, seq + 1);
  return { schemaVersion: 1, runId, seq, kind, ...rest } as ExecutionEvent;
};
const apply = (e: ExecutionEvent) => useExecutionStore.getState().apply(e);
const stateOf = (id: string) => useExecutionStore.getState().nodes.get(id)?.state ?? null;

/** 一次跑到一半的全图运行 A：n1 算完、n2 正在算 —— 接着发起的运行会抢占它，它后面的事件都认不到新 runId 上。
 *  preview = true：收场时不去刷缓存统计（那是一次 IPC）。node_state 按 16 ms 合并落库（BATCH_MS），
 *  等过这一窗才算「界面上已经是这样」—— beginRun 会扔掉还没落库的那批。 */
async function halfwayRun() {
  useExecutionStore.getState().reset();
  seqs = new Map();
  useExecutionStore.getState().beginRun('A', [], true);
  apply(ev('A', 'run_started', { plan: ['n1', 'n2'], targets: [], nodes: [] }));
  apply(ev('A', 'node_state', { nodeId: 'n1', state: 'done' }));
  apply(ev('A', 'node_state', { nodeId: 'n2', state: 'running' }));
  await new Promise((resolve) => setTimeout(resolve, 40));
}

test('运行结果生命周期：全图/targets/isolate归属、排队取消/失败与正式判定节点表，回复前到的事件不被别人的挤掉', async () => {
  const cases: [string, BeginArgs, string][] = [
    // [说明, beginRun 的参数, 发起后、开跑前的 resultRunId]
    ['预览（targets）', ['B', ['n2'], true], 'A'],
    ['单节点运行（isolate）', ['B', [], false, ['n2']], 'A'],
    ['全图运行', ['B', [], true], 'B'],
  ];
  for (const [name, args, beforeStart] of cases) {
    await halfwayRun();
    useExecutionStore.getState().beginRun(...args);
    assert.equal(useExecutionStore.getState().runId, 'B', name);
    assert.equal(useExecutionStore.getState().resultRunId, beforeStart, `${name}：开跑前`);
    apply(
      ev('B', 'run_started', { plan: ['n2'], targets: args[1], isolate: args[3] ?? [], nodes: [] }),
    );
    assert.equal(useExecutionStore.getState().resultRunId, 'B', `${name}：run_started 之后`);
  }

  const seen: string[] = [];
  const off = onNodeTransition((t) => seen.push(`${t.nodeId}:${t.state}`));
  try {
    for (const status of ['cancelled', 'error'] as const) {
      await halfwayRun();
      seen.length = 0;
      useExecutionStore.getState().beginRun('B', ['n2'], true);
      // 桥接层替从没开跑的请求补的那一条（ADR-0027）：seq 0、没有 attached
      apply({ schemaVersion: 1, runId: 'B', seq: 0, kind: 'run_finished', status });
      const s = useExecutionStore.getState();
      assert.deepEqual(
        [s.runStatus, s.resultRunId, stateOf('n1'), stateOf('n2')],
        [status, 'A', 'done', 'cancelled'],
        `合成的 run_finished（${status}）`,
      );
      assert.deepEqual(seen, ['n2:cancelled'], `${status}：流水账里记了这一下`);
    }

    // 对照：开跑过的部分运行收场时不替 core 改状态（它自己的 node_state 说了算）
    await halfwayRun();
    useExecutionStore.getState().beginRun('B', ['n2'], true);
    apply(ev('B', 'run_started', { plan: ['n2'], targets: ['n2'], nodes: [] }));
    apply(ev('B', 'node_state', { nodeId: 'n2', state: 'running' }));
    apply(ev('B', 'run_finished', { status: 'cancelled', attached: [], attachedStale: [] }));
    assert.deepEqual(
      [useExecutionStore.getState().resultRunId, stateOf('n2')],
      ['B', 'running'],
      '开跑过的',
    );
  } finally {
    off();
  }

  const formal = new Map<string, NodeExecution>([['j', { state: 'done', errors: [] }]]);
  const later = new Map<string, NodeExecution>();
  const base: Parameters<typeof judgedNodesOf>[0] = {
    nodes: formal,
    preview: false,
    runId: 'r1',
    resultRunId: 'r1',
    runStatus: 'ok',
    request: null,
  };
  assert.equal(judgedNodesOf(base), formal, '正式运行跑完：就是它');
  const judgedCases: [string, Parameters<typeof judgedNodesOf>[0]][] = [
    ['预览', { ...base, nodes: later, preview: true }],
    ['带 targets 的运行还没开跑（节点表还是上一次的）', { ...base, nodes: later, runId: 'r2' }],
    [
      '松手自动补的那一次在跑',
      {
        ...base,
        nodes: later,
        runId: 'r2',
        resultRunId: 'r2',
        runStatus: 'running',
        request: { auto: true },
      },
    ],
  ];
  for (const [name, s] of judgedCases) assert.equal(judgedNodesOf(s), formal, name);
  assert.equal(
    judgedNodesOf({
      ...base,
      nodes: later,
      runId: 'r3',
      resultRunId: 'r3',
      runStatus: 'running',
      request: {},
    }),
    later,
    '手按的运行在跑：看这一次的',
  );
  useExecutionStore.getState().reset();
  seqs = new Map();
  const refreshes: RunPhase[] = [];
  const stop = useExecutionStore.subscribe((current, previous) => {
    if (resultBindingsChanged('bindings-live', current, previous))
      refreshes.push(current.runStatus);
  });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 40));
  try {
    useExecutionStore.getState().beginRun('bindings-live', [], true);
    apply(ev('bindings-live', 'run_started', { plan: ['source', 'late'], nodes: [] }));
    const initial = refreshes.length;
    apply(ev('bindings-live', 'node_state', { nodeId: 'late', state: 'running' }));
    for (let index = 0; index < 10; index++) {
      apply(ev('bindings-live', 'node_progress', { nodeId: 'late', progress: index / 10 }));
      apply(ev('bindings-live', 'log', { level: 'info', message: 'no new outputs' }));
    }
    await flush();
    assert.equal(refreshes.length, initial, '进度和日志不触发结果轮询');
    const stats = { outputs: [{ port: 'groups', type: 'Record', elementCount: 1 }] };
    apply(ev('bindings-live', 'node_state', { nodeId: 'late', state: 'done', stats }));
    await flush();
    assert.equal(refreshes.length, initial + 1, '同run后完成节点刷新初次为空的结果绑定');
    apply(ev('bindings-live', 'node_progress', { nodeId: 'late', progress: 1 }));
    apply(ev('bindings-live', 'node_state', { nodeId: 'late', state: 'done', stats }));
    await flush();
    assert.equal(refreshes.length, initial + 1, '同一有效输出快照不重复查询');
    apply(
      ev('bindings-live', 'node_state', { nodeId: 'late', state: 'done', stats: { ...stats } }),
    );
    await flush();
    assert.equal(refreshes.length, initial + 2, '同run输出快照更新继续刷新');
    apply(
      ev('bindings-live', 'node_state', {
        nodeId: 'source',
        state: 'skipped',
        stats: { cached: true },
      }),
    );
    await flush();
    assert.equal(refreshes.length, initial + 3, '可用缓存输出同样刷新');
    apply(ev('bindings-live', 'run_finished', { status: 'ok' }));
    assert.equal(refreshes.length, initial + 4, '运行完成后刷新挂接的结果');
    useExecutionStore.getState().beginRun('bindings-next', ['late'], true);
    assert.equal(refreshes.length, initial + 4, '下一run排队时不重取旧run');
    apply(ev('bindings-next', 'run_started', { plan: ['late'], nodes: [] }));
    apply(
      ev('bindings-live', 'node_state', { nodeId: 'late', state: 'done', stats: { ...stats } }),
    );
    await flush();
    assert.equal(refreshes.length, initial + 4, '新run和迟到旧事件均不串入旧查询');
  } finally {
    stop();
    useExecutionStore.getState().reset();
  }

  // 共用一个 HTTP 服务时每个客户端都收得到别人的事件：空闲时、等回复时都会来
  const others = () => {
    for (let i = 0; i < 2100; i++) apply(ev('OTHER', 'node_progress', { nodeId: 'x' }));
  };
  const reply = deferred<string>();
  installTransport({ kind: 'http', runGraph: () => reply.promise } satisfies Partial<Transport>);
  others();
  const starting = startRun(sgDoc, null, { preview: true });
  apply(ev('MINE', 'run_started', { plan: ['top'], nodes: [] }));
  others();
  apply(ev('MINE', 'run_finished', { status: 'ok' }));
  reply.resolve('MINE');
  await starting;
  const mine = useExecutionStore.getState();
  assert.deepEqual(
    [mine.runId, mine.runStatus, [...mine.nodes.keys()]],
    ['MINE', 'ok', ['top']],
    '回复之前到的开始和结束事件都在',
  );
  mine.reset();
});

// 子图内部节点的错误（事件 id 是路径，ADR-0010）：顶层原来只看得到「这个子图红了」，要自己进去找
const sgDoc = {
  schemaVersion: 1,
  id: 'doc',
  nodes: [
    { id: 'top', op: 'filter.voxel_grid' },
    { id: 'a', op: 'sub:s1', ui: { title: '预处理' } },
    { id: 'lib1', op: 'lib.denoise' },
  ],
  edges: [],
  subgraphs: {
    s1: {
      name: 'S1',
      nodes: [
        { id: 'v', op: 'filter.voxel_grid' },
        { id: 'n', op: 'sub:s2' },
      ],
      edges: [],
      inputs: [],
      outputs: [],
      params: [],
    },
    s2: {
      name: '去噪',
      nodes: [{ id: 'x', op: 'filter.statistical_outlier', ui: { title: '离群点' } }],
      edges: [],
      inputs: [],
      outputs: [],
      params: [],
    },
  },
} satisfies GraphDoc;
const named = (label: string) => ({ label }) as OperatorDesc;
const sgOps = new Map<string, OperatorDesc>([
  ['filter.voxel_grid', named('体素降采样')],
  ['filter.statistical_outlier', named('统计离群点剔除')],
  ['lib.denoise', named('库去噪')],
]);

test('事件订阅跟着传输走：退订早于订阅就绪也不漏监听；同一个传输不重订，换了就退旧订新，停掉后不再跟', async () => {
  const log: string[] = [];
  const host = (name: string, ready = Promise.resolve()) =>
    ({
      kind: 'http',
      onExecutionEvent() {
        log.push(`sub ${name}`);
        return ready.then(() => () => log.push(`unsub ${name}`));
      },
    }) satisfies Partial<Transport>;
  const listen = () => followTransport((h) => h.onExecutionEvent(() => {}));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  let open!: () => void;
  installTransport(host('slow', new Promise<void>((resolve) => (open = resolve))));
  listen()();
  open();
  await tick();
  assert.deepEqual(log, ['sub slow', 'unsub slow'], '卸载早于订阅就绪：就绪时当场退掉');

  log.length = 0;
  const a = host('a');
  installTransport(a);
  const stop = listen();
  await tick();
  installTransport(a);
  installTransport(host('b'));
  await tick();
  stop();
  installTransport(a);
  await tick();
  assert.deepEqual(log, ['sub a', 'unsub a', 'sub b', 'unsub b']);
});

test('错误定位与导航：子图事件路径与名称、错误来源聚合、重复定位推进请求；F8 往返、先提交正在打的字、最近上游根因与跨子图追溯', async () => {
  const cases: [string, string[], string, string[], boolean][] = [
    // [事件 id, 路径（子图节点 id）, 选中, 名字, 落到的就是它本身]
    ['top', [], 'top', ['体素降采样'], true],
    ['a/v', ['a'], 'v', ['预处理', '体素降采样'], true],
    ['a/n/x', ['a', 'n'], 'x', ['预处理', '去噪', '离群点'], true],
    // 库算子的内部进不去：停在库算子身上，参数红框不标
    ['lib1/inner', [], 'lib1', ['库去噪'], false],
  ];
  for (const [id, path, local, names, exact] of cases) {
    const d = describeEventNode(sgDoc, sgOps, id);
    assert.deepEqual(
      [d.reveal?.path.map((seg) => seg.nodeId), d.reveal?.localId, d.names, d.reveal?.exact],
      [path, local, names, exact],
      id,
    );
  }
  assert.equal(locateEventNode(sgDoc, 'gone/x'), null, '节点被删了');
  assert.deepEqual(locateEventNode(sgDoc, 'a/n/x')!.path, [
    { nodeId: 'a', subgraphId: 's1' },
    { nodeId: 'n', subgraphId: 's2' },
  ]);

  const err: Diagnostic = {
    phase: 'execute',
    code: 'bad_param',
    message: 'Leaf size 太小',
    paramPath: 'leafSize',
  };
  const nodes = new Map<string, NodeExecution>([
    ['top', { state: 'done', errors: [] }],
    ['a/v', { state: 'done', errors: [] }],
    ['a/n/x', { state: 'error', errors: [err] }],
    ['b/only', { state: 'error', errors: [err] }],
    ['c/p', { state: 'error', errors: [err] }],
    ['c/q', { state: 'error', errors: [err, err] }],
    ['d/hit', { state: 'skipped', errors: [], stats: { cached: true, outputsAvailable: true } }],
    ['d/mute', { state: 'skipped', errors: [], stats: { bypassed: true, outputsAvailable: true } }],
    [
      'e/lazy',
      { state: 'skipped', errors: [], stats: { reason: 'not_demanded', outputsAvailable: false } },
    ],
  ]);
  const top = aggregatedNodes([], nodes);
  // 子图里全是 skipped：聚合出读数，而不是缺 stats（缺了节点上会误标成「未被需要」）
  assert.deepEqual(top.get('d')!.stats, { outputsAvailable: true });
  assert.deepEqual(top.get('e')!.stats, { outputsAvailable: false, reason: 'not_demanded' });
  assert.equal(top.get('a')!.stats, undefined, '没全 skipped 不聚合读数');
  assert.equal(top.get('top'), nodes.get('top'), '叶子节点原样复用');
  assert.deepEqual(
    [top.get('a')!.state, top.get('a')!.errorSource, top.get('a')!.children],
    ['error', 'a/n/x', { total: 2, finished: 1 }],
  );
  assert.deepEqual(
    [top.get('b')!.errorSource, top.get('b')!.children],
    ['b/only', { total: 1, finished: 0 }],
  );
  // 每一条错误都记着来源（检查器里逐条写明）：与 errors 一一对应
  assert.deepEqual(top.get('a')!.errorSources, ['a/n/x']);
  assert.deepEqual(
    [top.get('c')!.errors.length, top.get('c')!.errorSources],
    [3, ['c/p', 'c/q', 'c/q']],
  );
  // 进到 a 这一层：n 是它的子图节点，来源还是那个完整 id
  assert.equal(
    aggregatedNodes([{ nodeId: 'a', subgraphId: 's1' }], nodes).get('n')!.errorSource,
    'a/n/x',
  );

  useUiStore.setState({
    path: [],
    selectedNodes: new Set(),
    focusedDiagnostic: null,
    revealRequest: null,
  });
  const path = [{ nodeId: 'a', subgraphId: 's1' }];
  useUiStore.getState().revealNode(path, 'v', 'leafSize');
  let s = useUiStore.getState();
  assert.deepEqual(
    [s.path, [...s.selectedNodes], s.focusedDiagnostic, s.revealRequest?.nodeId],
    [path, ['v'], { nodeId: 'v', paramPath: 'leafSize' }, 'v'],
  );
  const seq = s.revealRequest!.seq;
  const samePath = s.path;
  useUiStore.getState().revealNode(path, 'v');
  s = useUiStore.getState();
  assert.equal(s.revealRequest!.seq, seq + 1);
  assert.equal(s.path, samePath, '同一层不换路径对象');

  const errAt = (paramPath: string): Diagnostic => ({
    phase: 'execute',
    code: 'bad_param',
    message: '坏了',
    paramPath,
  });
  useGraphStore.setState({ doc: sgDoc });
  useManifestStore.setState({ operatorsById: sgOps });
  useExecutionStore.setState({
    nodes: new Map<string, NodeExecution>([
      ['a/v', { state: 'error', errors: [errAt('leafSize')] }],
      [
        'a/n/x',
        {
          state: 'cancelled',
          errors: [{ phase: 'execute', code: 'upstream_failed', message: '上游失败' }],
        },
      ],
      ['top', { state: 'error', errors: [errAt('leafSize')] }],
    ]),
  });
  useUiStore.setState({
    path: [],
    selectedNodes: new Set(),
    focusedDiagnostic: null,
    revealRequest: null,
  });
  assert.deepEqual(errorNodeIds(), ['a/v', 'top']);

  const at = () => {
    const s = useUiStore.getState();
    return [
      s.path.map((p) => p.nodeId).join('/'),
      [...s.selectedNodes][0],
      s.focusedDiagnostic?.paramPath,
    ];
  };
  assert.equal(revealError(0), true);
  assert.deepEqual(at(), ['a', 'v', 'leafSize'], '第一个：打开到子图里');
  revealError(1);
  assert.deepEqual(at(), ['', 'top', 'leafSize'], '往后：回到顶层的那个');
  revealError(1);
  assert.deepEqual(at(), ['a', 'v', 'leafSize'], '到头绕回');
  revealError(-1);
  assert.deepEqual(at(), ['', 'top', 'leafSize'], '往前');
  // 预览区空态的「定位到出错的地方」：子图节点打开到里面出错的那个
  assert.equal(revealNodeError([], 'a'), true);
  assert.deepEqual(at(), ['a', 'v', 'leafSize'], '子图节点的错误：打开到里面那个');

  // 被连带没执行的节点是因为谁：沿入边往上找最近的出错节点（l → m → n，旁支 j → k → n）
  const chain = {
    edges: [
      { id: 'e1', from: { node: 'l', port: 'o' }, to: { node: 'm', port: 'i' } },
      { id: 'e2', from: { node: 'm', port: 'o' }, to: { node: 'n', port: 'i' } },
      { id: 'e3', from: { node: 'k', port: 'o' }, to: { node: 'n', port: 'j' } },
      { id: 'e4', from: { node: 'j', port: 'o' }, to: { node: 'k', port: 'i' } },
    ],
  };
  const upstreamCases: [Partial<Record<string, NodeState>>, string | null, string][] = [
    [{ l: 'error', m: 'cancelled' }, 'l', '隔一层的根因'],
    [{ l: 'error', m: 'error' }, 'm', '两个都错：取最近的'],
    [{ l: 'done', m: 'cancelled', k: 'error' }, 'k', '旁支上的'],
    [{ l: 'done', m: 'cancelled' }, null, '这一层里找不到（根因在外面）'],
    // m 跑完了（flow.fallback 接住了 l 的错）：l 不是 n 没执行的原因，真正的在旁支上
    [{ l: 'error', m: 'done', k: 'cancelled', j: 'error' }, 'j', '不穿过跑完了的节点'],
  ];
  for (const [states, want, why] of upstreamCases) {
    assert.equal(
      failedUpstream(chain, 'n', (id) => states[id]),
      want,
      why,
    );
  }

  useExecutionStore.setState({ nodes: new Map() });
  assert.equal(revealError(1), false, '没有出错的节点：什么都不做');

  const key = (k: string, shiftKey: boolean) => ({
    key: k,
    ctrlKey: false,
    metaKey: false,
    shiftKey,
    altKey: false,
  });
  assert.deepEqual(
    [matchShortcut(key('F8', false))?.id, matchShortcut(key('F8', true))?.id],
    ['nextError', 'prevError'],
  );

  // 顶层 z（不相干的错，节点表里排第一）、p → S；S 里面 x 接的是 S 的入口（不是边），被 p 连带取消
  const doc: GraphDoc = {
    schemaVersion: 1,
    id: 'd',
    nodes: [
      { id: 'z', op: 't' },
      { id: 'p', op: 't' },
      { id: 'S', op: 'sub:s9' },
    ],
    edges: [{ id: 'e1', from: { node: 'p', port: 'o' }, to: { node: 'S', port: 'in' } }],
    subgraphs: {
      s9: {
        name: 'S',
        nodes: [{ id: 'x', op: 't' }],
        edges: [],
        params: [],
        outputs: [],
        inputs: [{ name: 'in', type: 'PointCloud', to: [{ node: 'x', port: 'cloud' }] }],
      },
    },
  };
  const upstream: Diagnostic = {
    phase: 'execute',
    code: 'upstream_failed',
    message: '上游节点 p 失败，未执行',
  };
  const upNodes = new Map<string, NodeExecution>([
    ['z', { state: 'error', errors: [{ phase: 'execute', code: 'bad_param', message: '坏了' }] }],
    ['p', { state: 'error', errors: [{ phase: 'execute', code: 'bad_param', message: '坏了' }] }],
    ['S/x', { state: 'cancelled', errors: [upstream] }],
  ]);
  const inner = [{ nodeId: 'S', subgraphId: 's9' }];
  const c = culpritOf(doc, inner, 'x', upNodes);
  assert.deepEqual([c?.path.length, c?.id], [0, 'p']);
  assert.equal(
    culpritOf(
      doc,
      [],
      'z',
      new Map<string, NodeExecution>([['z', { state: 'cancelled', errors: [upstream] }]]),
    ),
    null,
    '哪一层都没有',
  );

  // 参数框里打了字没提交就按 F8 / Shift+F8：字归原来那个节点，跳过去之后再失焦也不写给别人
  useManifestStore.getState().replaceBundle(readManifest(), 1);
  let typed: number | null = null;
  class Field extends EventTarget {
    tagName = 'INPUT';
    type = 'text';
    ownerDocument = new EventTarget();
    closest() {
      return null;
    }
    focus() {}
    blur() {
      const [id] = useUiStore.getState().selectedNodes;
      if (typed !== null) useGraphStore.getState().setParam(id!, 'distanceThreshold', typed);
      typed = null;
    }
  }
  const dom = { Element: Field, HTMLElement: Field };
  Object.assign(globalThis, dom);
  try {
    const field = new Field();
    const mount = await importShortcuts();
    mount({} as Parameters<typeof mount>[0], {
      current: field as unknown as HTMLElement,
    });
    for (const shiftKey of [false, true]) {
      const plane = (id: string, distanceThreshold: number): GraphNode => ({
        id,
        op: 'segment.plane',
        params: { distanceThreshold },
      });
      useGraphStore
        .getState()
        .loadDoc(
          { schemaVersion: 1, id: 'f8', nodes: [plane('a', 0.02), plane('b', 0.03)], edges: [] },
          null,
        );
      useExecutionStore.setState({
        nodes: new Map<string, NodeExecution>([
          ['a', { state: 'error', errors: [errAt('distanceThreshold')] }],
          ['b', { state: 'error', errors: [errAt('distanceThreshold')] }],
        ]),
      });
      useUiStore.setState({ path: [], selectedNodes: new Set(['a']) });
      typed = 0.077;
      field.dispatchEvent(Object.assign(new Event('keydown'), key('F8', shiftKey)));
      field.blur();
      assert.deepEqual([...useUiStore.getState().selectedNodes], ['b']);
      assert.deepEqual(
        useGraphStore.getState().doc.nodes.map((n) => n.params?.['distanceThreshold']),
        [0.077, 0.03],
        `shift=${shiftKey}`,
      );
    }
  } finally {
    for (const name of Object.keys(dom)) Reflect.deleteProperty(globalThis, name);
    useExecutionStore.getState().reset();
  }
});

test('查找节点（Ctrl+F）：整张图连子图里面的一起列，按名字模糊找；库算子里面进不去，不列；is:muted / is:error / op: 筛选', () => {
  const all = listGraphNodes(sgDoc, sgOps);
  assert.deepEqual(
    all.map((e) => [e.id, e.title, e.parents.join(' › ')]),
    [
      ['top', '体素降采样', ''],
      ['a', '预处理', ''],
      ['a/v', '体素降采样', '预处理'],
      ['a/n', '去噪', '预处理'],
      ['a/n/x', '离群点', '预处理 › 去噪'],
      ['lib1', '库去噪', ''],
    ],
  );
  assert.deepEqual(all[4]!.path, [
    { nodeId: 'a', subgraphId: 's1' },
    { nodeId: 'n', subgraphId: 's2' },
  ]);
  const ids = (q: string) => searchGraphNodes(all, q).map((h) => h.entry.id);
  assert.deepEqual(ids('离群'), ['a/n/x'], '起过标题的按标题找');
  assert.equal(
    searchGraphNodes(all, '统计').find((h) => h.entry.id === 'a/n/x')?.fieldIndex,
    2,
    '也认算子名',
  );
  assert.deepEqual(ids('体素'), ['top', 'a/v'], '同分保持文档顺序');
  assert.equal(ids('').length, all.length, '空查询列全部');
  assert.deepEqual(ids('zzz'), []);

  // 筛选词：静音的（顶层的 top、子图里的 a/v）、这次出错的、按算子 id / 算子名的一段；认不得的 is:xxx 当普通字
  const s1 = sgDoc.subgraphs.s1;
  const mutedDoc = {
    ...sgDoc,
    nodes: sgDoc.nodes.map((n) => (n.id === 'top' ? { ...n, bypass: true } : n)),
    subgraphs: {
      ...sgDoc.subgraphs,
      s1: { ...s1, nodes: s1.nodes.map((n) => (n.id === 'v' ? { ...n, bypass: true } : n)) },
    },
  };
  const muted = listGraphNodes(mutedDoc, sgOps);
  const failed = (id: string) => id === 'a/n/x';
  const tones: Record<string, 'ng' | 'margin' | 'ok'> = {
    'a/v': 'ng',
    top: 'margin',
    'a/n/x': 'ok',
  };
  const filtered: [string, string[]][] = [
    // [查询, 期望]
    ['is:muted', ['top', 'a/v']],
    ['is:静音 体素', ['top', 'a/v']],
    ['is：muted 预处理', ['a/v']],
    ['is:error', ['a/n/x']],
    ['op:voxel', ['top', 'a/v']],
    ['op:统计', ['a/n/x']],
    ['op:sub:s2', ['a/n']],
    ['op:voxel is:muted op:grid', ['top', 'a/v']],
    ['is:foo', []],
    ['is:constructor', []],
    ['is:__proto__ 体素', []],
    ['is:ng', ['a/v']],
    ['is:边界', ['top']],
    ['is:不合格 is:muted', ['a/v']],
  ];
  for (const [q, want] of filtered) {
    assert.deepEqual(
      searchGraphNodes(muted, q, failed, (id) => tones[id] ?? null).map((h) => h.entry.id),
      want,
      q,
    );
  }
  assert.deepEqual(
    searchGraphNodes(muted, 'is:error').map((h) => h.entry.id),
    [],
    '不给出错判断就当都没出错',
  );
  assert.deepEqual(parseFinderQuery('  op:Voxel  is:muted  离群 '), {
    text: '离群',
    muted: true,
    error: false,
    ng: false,
    margin: false,
    ops: ['voxel'],
  });
  // 子图定义是共用的：两个实例里列出来的 v 是文档里同一个节点（状态栏只数一次，Alt+Enter 不说它「在别的层没选」）
  const twice = listGraphNodes(
    { ...mutedDoc, nodes: [...mutedDoc.nodes, { id: 'a2', op: 'sub:s1' }] },
    sgOps,
  );
  const vs = twice.filter((e) => e.localId === 'v');
  assert.deepEqual([vs.map((e) => e.id), new Set(vs.map(docNodeKey)).size], [['a/v', 'a2/v'], 1]);
  assert.notEqual(
    docNodeKey(twice.find((e) => e.id === 'top')!),
    docNodeKey(vs[0]!),
    '顶层的节点与子图里的不混',
  );

  const key = (k: string) => ({
    key: k,
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    altKey: false,
  });
  assert.equal(matchShortcut(key('f'))?.id, 'findNode');
});

test('运行控制生命周期：手动/预览/自动状态，取消去重与失败撤回、重跑沿用或回退范围；再次发起失败不丢在跑的那次', async () => {
  const base: RunControlsInput = {
    runStatus: 'running',
    preview: false,
    eventsLost: false,
    cancelling: false,
    request: {},
  };
  const cases: [string, RunControlsInput, string[]][] = [
    ['没在跑', { ...base, runStatus: 'idle' }, ['run', 'off']],
    ['人发起的运行', base, ['rerun', 'on']],
    ['预览运行（拖参数）：按钮不闪', { ...base, preview: true }, ['run', 'on']],
    ['松手后补的那一次', { ...base, request: { targets: ['n'], auto: true } }, ['run', 'on']],
    ['取消发出去了', { ...base, cancelling: true }, ['rerun', 'cancelling']],
    ['状态未知', { ...base, runStatus: 'error', eventsLost: true }, ['run', 'on']],
    ...(['ok', 'error', 'cancelled'] as const).map((st): [string, RunControlsInput, string[]] => [
      `收场：${st}`,
      { ...base, runStatus: st },
      ['run', 'off'],
    ]),
  ];
  for (const [name, s, want] of cases) {
    const c = runControlsOf(s);
    assert.deepEqual([c.run, c.cancel], want, name);
  }

  const calls: (RunOptions | undefined)[] = [];
  const cancels: string[] = [];
  let failCancel = false;
  let nextReply: Promise<string> | null = null;
  installTransport({
    kind: 'http',
    async runGraph(_doc, _path, opts) {
      calls.push(opts);
      const reply = nextReply;
      nextReply = null;
      return reply ?? `R${calls.length}`;
    },
    async cancelRun(id) {
      cancels.push(id);
      if (failCancel) throw new Error('断了');
    },
  } satisfies Partial<Transport>);
  useExecutionStore.getState().reset();
  seqs = new Map();
  useGraphStore.setState({ doc: sgDoc });
  useManifestStore.setState({ operatorsById: sgOps });

  await startRun(sgDoc, null, { targets: ['a/n/x'], force: ['a/n/x'] });
  await cancelCurrentRun();
  await cancelCurrentRun();
  let s = useExecutionStore.getState();
  assert.deepEqual(
    [cancels, s.cancelling, s.runStatus],
    [['R1'], true, 'running'],
    '再按一次 Esc 不再发一遍',
  );

  await restartRun(sgDoc, null);
  s = useExecutionStore.getState();
  assert.deepEqual(
    [calls[1]?.targets, calls[1]?.force, calls[1]?.mode, s.runId, s.cancelling],
    [['a/n/x'], ['a/n/x'], 'full', 'R2', false],
    '重跑：同样的范围；取消中到此为止',
  );
  assert.equal('auto' in calls[1]!, false, 'auto 不交给 core');
  apply(ev('R2', 'run_finished', { status: 'ok' }));
  assert.deepEqual(
    [useExecutionStore.getState().runStatus, useExecutionStore.getState().cancelling],
    ['ok', false],
  );

  await startRun(sgDoc, null, {});
  failCancel = true;
  await assert.rejects(cancelCurrentRun());
  assert.equal(useExecutionStore.getState().cancelling, false, '取消没发出去：撤回「取消中」');
  failCancel = false;

  await startRun(sgDoc, null, { targets: ['a/gone'] });
  await restartRun(sgDoc, null);
  assert.equal(calls.at(-1)!.targets, undefined, '要跑到的节点删掉了：退回整张图');

  // 范围被忘掉（换了一张图时编辑器清掉它）：还在跑也只是运行整张图
  await startRun(sgDoc, null, { targets: ['a/n/x'] });
  useExecutionStore.setState({ request: null });
  assert.equal(runControlsOf(useExecutionStore.getState()).run, 'rerun', '按钮照旧是重跑');
  await restartRun(sgDoc, null);
  assert.equal(calls.at(-1)!.targets, undefined, '没有范围可沿用：整张图');

  const running = useExecutionStore.getState().runId!;
  apply(ev(running, 'run_started', { plan: ['top'], nodes: [] }));
  apply(ev(running, 'node_state', { nodeId: 'top', state: 'running' }));
  const refuse = async (why: string) => {
    nextReply = Promise.reject(new Error(why));
    await assert.rejects(startRun(sgDoc, null, {}), { message: why });
    s = useExecutionStore.getState();
  };
  await refuse('配方不匹配');
  assert.deepEqual(
    [s.runId, s.runStatus, s.error, executionBusy()],
    [running, 'running', '配方不匹配', true],
    '再次发起失败：在跑的那次照旧，只写明原因',
  );
  await cancelCurrentRun();
  assert.equal(cancels.at(-1), running, '仍然能取消');
  apply(ev(running, 'node_state', { nodeId: 'top', state: 'done' }));
  apply(ev(running, 'run_finished', { status: 'ok' }));
  s = useExecutionStore.getState();
  assert.deepEqual([s.runStatus, s.cancelling, stateOf('top')], ['ok', false, 'done']);
  await refuse('服务拒绝');
  assert.deepEqual([s.runId, s.runStatus, s.error], [null, 'error', '服务拒绝'], '没有在跑的');
});

test('自动运行的调度（lib/preview）：提交了一步攒 250 ms 补；没跑过不补、跑着时排着的照补；拖动松手并进那一次；换图、关掉撤掉；整图运行撤掉、带 targets 的并进来', async () => {
  const { autoRunOnCommit, endPreview, skipAutoRunFor } = await import('../src/lib/preview.ts');
  const { onCommitted } = await import('../src/store/graph.ts');
  useManifestStore.getState().replaceBundle(readManifest(), 1);
  const calls: (string[] | null)[] = [];
  const requests: (RunOptions | undefined)[] = [];
  installTransport({
    kind: 'tauri',
    async runGraph(_doc, _path, opts) {
      calls.push(opts?.targets ?? null);
      requests.push(opts);
      return `auto${calls.length}`;
    },
  } satisfies Partial<Transport>);
  const voxel = (id: string): GraphNode => ({ id, op: 'filter.voxel_grid', params: {} });
  const base: GraphDoc = {
    schemaVersion: 1,
    id: 'd',
    nodes: [voxel('n1'), voxel('n2')],
    edges: [{ id: 'e', from: { node: 'n1', port: 'cloud' }, to: { node: 'n2', port: 'cloud' } }],
  };
  const g = () => useGraphStore.getState();
  const ran = (states: Record<string, NodeState>, status: RunPhase = 'ok') =>
    useExecutionStore.setState({
      runStatus: status,
      runId: 'r0',
      nodes: new Map<string, NodeExecution>(
        Object.entries(states).map(([id, state]) => [id, { state, errors: [] }]),
      ),
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 330));
  const leaf = (v: number) => [v, v, v];
  useUiStore.setState({
    autoRun: true,
    previewing: false,
    path: [],
    selectedNodes: new Set(),
    pinnedNode: null,
  });
  g().loadDoc(structuredClone(base), null);
  const stop = onCommitted(autoRunOnCommit);
  try {
    useExecutionStore.getState().reset();
    g().setParam('n1', 'leafSize', leaf(0.02));
    await settle();
    assert.deepEqual(calls.splice(0), [], '这张图还没跑过：不补');

    ran({ n1: 'done', n2: 'done' });
    g().setParam('n1', 'leafSize', leaf(0.03));
    g().setParam('n1', 'leafSize', leaf(0.031));
    await settle();
    assert.deepEqual(calls.splice(0), [['n1']], '跑过了：连着两下只补一次，算改的那个');

    ran({ n1: 'done', n2: 'idle' }, 'running');
    g().setParam('n2', 'leafSize', leaf(0.04));
    await settle();
    assert.deepEqual(calls.splice(0), [['n2']], '正在跑、排着的节点开跑时回到 idle：照补');

    ran({ n1: 'done', n2: 'done' });
    useUiStore.setState({ previewing: true });
    g().begin();
    g().setParam('n1', 'leafSize', leaf(0.05));
    g().commit();
    assert.deepEqual(calls.splice(0), [], '拖动松手的 commit 只攒');
    endPreview('n1');
    await settle();
    assert.deepEqual(calls.splice(0), [['n1']], 'endPreview 并进那一次，之后不再补');

    ran({ n1: 'done', n2: 'done' });
    g().setParam('n1', 'leafSize', leaf(0.06));
    g().loadDoc(structuredClone(base), null);
    ran({ n1: 'done', n2: 'done' });
    await settle();
    assert.deepEqual(calls.splice(0), [], '换了一张图：攒着的不跑到新图上（节点 id 同名）');

    g().setParam('n1', 'leafSize', leaf(0.07));
    await startRun(g().doc, null, { targets: ['n2'] });
    await settle();
    assert.deepEqual(
      calls.splice(0),
      [['n2', 'n1']],
      '人点的「运行到 n2」：攒着的 n1 并进来，之后不再补',
    );

    ran({ n1: 'done', n2: 'done' });
    g().setParam('n1', 'leafSize', leaf(0.08));
    await startRun(g().doc, null, { auto: true });
    await settle();
    assert.deepEqual(calls.splice(0), [null], '整图运行（切配方补的那种）：已经包含，撤掉攒着的');

    ran({ n1: 'done', n2: 'done' });
    g().setParam('n1', 'leafSize', leaf(0.085));
    skipAutoRunFor('n1');
    await settle();
    assert.deepEqual(calls.splice(0), [], '2D 框还没画齐（RoiLayer 叫它撤）：这一下攒的撤掉');

    ran({ n1: 'done', n2: 'done' });
    g().setParam('n1', 'leafSize', leaf(0.09));
    useUiStore.setState({ autoRun: false });
    await settle();
    assert.deepEqual(calls.splice(0), [], '关掉自动运行：攒着的也不发');

    const branches = {
      ...base,
      nodes: [...base.nodes, voxel('n3'), voxel('n4')],
      edges: [
        ...base.edges,
        { id: 'e2', from: { node: 'n1', port: 'cloud' }, to: { node: 'n3', port: 'cloud' } },
        { id: 'e3', from: { node: 'n2', port: 'cloud' }, to: { node: 'n4', port: 'cloud' } },
      ],
    };
    g().loadDoc(branches, null);
    ran({ n1: 'done', n2: 'done', n3: 'done', n4: 'done' });
    useUiStore.setState({ autoRun: true, selectedNodes: new Set(['n2', 'n3']), pinnedNode: 'n4' });
    g().setParam('n1', 'leafSize', leaf(0.1));
    await startRun(g().doc, null, { targets: ['n2', 'n3'], exactTargets: true });
    await settle();
    assert.deepEqual(
      calls.splice(0),
      [['n2', 'n3']],
      '精确运行两个选中目标：不追加钉住的未选中下游，也不让旧定时器另跑一次',
    );
    assert.equal(requests.at(-1)!.isolate, undefined, '保留 targets 语义，由 core 计算所需上游');
    assert.equal('exactTargets' in requests.at(-1)!, false, '范围标记只在编辑器内部使用');
    assert.equal(useExecutionStore.getState().request!.exactTargets, true, '重跑需保留精确范围');

    g().setParam('n4', 'leafSize', leaf(0.11));
    await restartRun(g().doc, null);
    await settle();
    assert.deepEqual(
      calls.splice(0),
      [['n2', 'n3']],
      '精确范围重跑仍只提交两个原目标，取消刚攒的下游自动运行',
    );
  } finally {
    stop();
    useUiStore.setState({
      autoRun: true,
      previewing: false,
      selectedNodes: new Set(),
      pinnedNode: null,
    });
    useExecutionStore.getState().reset();
  }
});

// 从这里往后：执行事件订阅是进程级单例，订上之后每次 setTransport 都会清空运行状态。
test('运行中换传输：旧后端的运行作废、回到空闲，取消不把旧 runId 发给新后端，迟到的发起回复不落地', async () => {
  const cancels: string[] = [];
  let answer!: (id: string) => void;
  const host = (name: string) =>
    ({
      kind: 'http',
      async onExecutionEvent() {
        return () => {};
      },
      async runGraph() {
        return name === 'late'
          ? new Promise<string>((resolve) => (answer = resolve))
          : `${name}-R1`;
      },
      async cancelRun(id) {
        cancels.push(`${name}:${id}`);
      },
    }) satisfies Partial<Transport>;
  useExecutionStore.getState().reset();
  useGraphStore.setState({ doc: sgDoc });
  useManifestStore.setState({ operatorsById: sgOps });
  installTransport(host('a'));
  await subscribeExecutionEvents();

  await startRun(sgDoc, null, {});
  assert.equal(useExecutionStore.getState().runStatus, 'running');
  installTransport(host('b'));
  let s = useExecutionStore.getState();
  assert.deepEqual([s.runStatus, s.runId, executionBusy()], ['idle', null, false]);
  await cancelCurrentRun();
  assert.deepEqual(cancels, [], '没有在跑的运行：什么都不发');

  installTransport(host('late'));
  const pending = startRun(sgDoc, null, {});
  installTransport(host('c'));
  answer('late-R1');
  await pending;
  s = useExecutionStore.getState();
  assert.deepEqual(
    [s.runStatus, s.runId],
    ['idle', null],
    '换传输前发起、换传输后才回来的运行不落地',
  );
});

test('HTTP 事件连接中断：在跑的运行标成状态未知、不再占住界面、仍能取消，再次发起失败也不丢；切走标签再回来后它的事件再到就接着显示，收场照常落库', async () => {
  const originalFetch = globalThis.fetch;
  const originalSocket = globalThis.WebSocket;
  const sockets: EventTarget[] = [];
  class FakeSocket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }
    close() {}
  }
  const base = 'http://localhost:9000';
  const cancels: string[] = [];
  let runs = 0;
  let down = false;
  let gate = Promise.resolve();
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = async (url, init) => {
    if (down) throw new TypeError('Failed to fetch');
    if (url === `${base}/lyflow/cancel`) cancels.push(init!.body as string);
    if (url !== `${base}/lyflow/run`) return new Response('{}');
    const runId = `H${++runs}`;
    await gate;
    return new Response(JSON.stringify({ runId }));
  };
  const signal = (type: 'open' | 'close') => sockets.at(-1)!.dispatchEvent(new Event(type));
  const receive = (e: ExecutionEvent) =>
    sockets.at(-1)!.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(e) }));
  const reconnect = async () => {
    const before = sockets.length;
    while (sockets.length === before) await new Promise((resolve) => setTimeout(resolve, 20));
    signal('open');
  };
  /** [runId, 状态, 状态未知, 调参记录的状态, 占住界面, 取消按钮] */
  const look = () => {
    const s = useExecutionStore.getState();
    const record = useRunHistoryStore.getState().records[0]!;
    const { cancel } = runControlsOf(s);
    return [s.runId, s.runStatus, s.eventsLost, record.status, executionBusy(), cancel];
  };
  const lost = (runId: string) => [runId, 'error', true, 'error', false, 'on'];
  const running = (runId: string) => [runId, 'running', false, 'running', true, 'on'];
  const value = { kind: 'Measurement', value: 1.5, unit: 'mm' };
  const stats = { outputs: [{ port: 'gap', type: 'Measurement', value }] };
  const http = new HttpTransport(base);
  try {
    installTransport(http);
    await subscribeExecutionEvents();
    signal('open');
    await startRun(sgDoc, null, { targets: ['top', 'lib1'] });
    receive(ev('H1', 'run_started', { plan: ['top', 'lib1'], targets: ['top', 'lib1'] }));
    receive(ev('H1', 'node_state', { nodeId: 'top', state: 'done', stats }));
    receive(ev('H1', 'node_state', { nodeId: 'lib1', state: 'running' }));
    await cancelCurrentRun();
    assert.deepEqual(look(), ['H1', 'running', false, 'running', true, 'cancelling']);

    signal('close');
    assert.deepEqual(look(), lost('H1'), '断开');
    assert.deepEqual([stateOf('top'), stateOf('lib1')], ['done', 'idle'], '不停在正在计算');
    down = true;
    await assert.rejects(startRun(sgDoc, null, {}), /Failed to fetch/);
    await assert.rejects(cancelCurrentRun(), /Failed to fetch/);
    down = false;
    assert.deepEqual(look(), lost('H1'), '断线时再次发起失败、取消没发出去：那次还留着');
    assert.equal(useExecutionStore.getState().error, 'Failed to fetch');
    await reconnect();
    assert.deepEqual(look(), lost('H1'), '连上了，还没有它的事件');
    prepareNewTab()!.commit();
    assert.deepEqual(useRunHistoryStore.getState().records, []);
    assert.equal(await switchTab(useFlowTabsStore.getState().tabs[0]!.id), true);
    assert.deepEqual(look(), lost('H1'), '切到别的标签再回来');

    receive(ev('H1', 'node_state', { nodeId: 'lib1', state: 'running' }));
    assert.deepEqual(look(), running('H1'), '它还在跑：接着显示、能取消');
    receive(ev('H1', 'node_state', { nodeId: 'lib1', state: 'done', stats }));
    receive(ev('H1', 'run_finished', { status: 'ok', attached: [], attachedStale: [] }));
    assert.deepEqual(look(), ['H1', 'ok', false, 'ok', false, 'off']);
    assert.deepEqual(
      useRunHistoryStore.getState().records[0]!.readings.map((r) => r.id),
      ['lib1', 'top'],
      '断线前后算完的读数都记上',
    );

    signal('close');
    assert.equal(useExecutionStore.getState().runStatus, 'ok', '已经收场的不受影响');
    await startRun(sgDoc, null, {});
    assert.deepEqual(look(), running('H2'));
    await reconnect();
    assert.deepEqual(look(), lost('H2'), '断线期间发起的');
    await cancelCurrentRun();
    assert.equal(cancels.at(-1), JSON.stringify({ runId: 'H2' }), '状态未知时照样发取消');
    const settled = ['H2', 'cancelled', false, 'cancelled', false, 'off'];
    assert.deepEqual(look(), settled, '它可能早就结束了：不等 run_finished');
    receive(ev('H2', 'run_finished', { status: 'ok' }));
    assert.deepEqual(look(), ['H2', 'ok', false, 'ok', false, 'off'], '等到了就按真实状态');

    const reply = deferred();
    gate = reply.promise;
    const starting = startRun(sgDoc, null, {});
    receive(ev('H3', 'run_started', { plan: ['top'], nodes: [] }));
    signal('close');
    await reconnect();
    reply.resolve();
    await starting;
    assert.deepEqual(look(), lost('H3'), '等回复时断过：结束事件可能就丢在那一段');
  } finally {
    http.dispose();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalSocket;
    installTransport(new StaticTransport());
  }
});
