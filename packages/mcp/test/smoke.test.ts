import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { findRepoRoot } from '../src/repo.js';
import { encodePng, toPicture } from '../src/image.js';

const ROOT = findRepoRoot();
const CLI =
  process.env['LYFLOW_CLI'] ||
  (ROOT ? path.join(ROOT, 'bridge', 'target', 'debug', 'lyflow.exe') : '');
const TEST_SERVER = ROOT ? path.join(ROOT, 'packages', 'editor', 'test-server', 'server.mjs') : '';

function entryPoint(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pkg = path.resolve(here, '..', '..');
  // build-test 是这次 `pnpm test` 刚编出来的，排在前面：dist 可能是很久以前 build 的，
  // 优先用它会让冒烟测的是旧代码、源码改动全被盖住
  for (const candidate of [
    path.join(pkg, 'build-test', 'src', 'index.js'),
    path.join(pkg, 'dist', 'index.js'),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const ENTRY = entryPoint();

function skipReason(): string | false {
  if (!ROOT) return '找不到仓库根，跳过集成冒烟';
  if (!fs.existsSync(CLI)) return `没有 ${CLI}（先 cargo build --bin lyflow），跳过集成冒烟`;
  if (!fs.existsSync(TEST_SERVER)) return `没有 ${TEST_SERVER}，跳过集成冒烟`;
  if (!ENTRY) return '还没构建出 dist/index.js 或 build-test/src/index.js，跳过集成冒烟';
  return false;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '还没开始';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`等不到 ${url}：${last}`);
}

const DOC = {
  schemaVersion: 1,
  id: 'mcp-smoke',
  name: 'mcp 冒烟',
  nodes: [
    { id: 'gen', op: 'gen.synthetic', params: { pointCount: 5000, seed: 7 } },
    { id: 'voxel', op: 'filter.voxel_grid', params: { leafSize: [0.02, 0.02, 0.02] } },
    { id: 'plane', op: 'segment.ransac_plane', params: { distanceThreshold: 0.02 } },
  ],
  edges: [
    { id: 'e1', from: { node: 'gen', port: 'cloud' }, to: { node: 'voxel', port: 'cloud' } },
    { id: 'e2', from: { node: 'voxel', port: 'cloud' }, to: { node: 'plane', port: 'cloud' } },
  ],
  outputs: { thinned: { node: 'voxel', port: 'cloud' } },
};

function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return JSON.parse(content.map((c) => c.text ?? '').join('')) as Record<string, unknown>;
}

/** Real MCP calls cover the tuning lifecycle; synthetic image follows solutions/glue/tests/test_glue.cpp. */
async function tuningWorkflow(client: Client, workspace: string): Promise<void> {
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result)}`);
    return payload(result);
  };
  const env = await call('get_environment');
  assert.equal(env['compatible'], true, JSON.stringify(env));
  assert.equal(env['buildVerified'], true, JSON.stringify(env));
  const available = await call('list_operators', { query: 'glue.bead_path' });
  assert.ok(
    (available['operators'] as { id: string }[]).some((o) => o.id === 'glue.bead_path'),
    'SDK 缺少调参示例使用的 glue.bead_path',
  );
  const width = 640,
    height = 560,
    values = new Float64Array(width * height),
    u = [0.5, -Math.sqrt(3) / 2];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const dx = x - 150,
        dy = y - 500,
        along = dx * u[0]! + dy * u[1]!,
        across = -dx * u[1]! + dy * u[0]!;
      const flange = 190 + 0.06 * (x - 320) - 0.04 * (y - 280),
        outside = 45 + 0.02 * (x - 320);
      values[y * width + x] =
        dx * dx + dy * dy <= 35 * 35
          ? 30
          : along >= 0 && along <= 470 && Math.abs(across) <= 10
            ? 70
            : across < 45
              ? flange
              : outside;
    }
  const frame = path.join(workspace, 'synthetic-glue.png');
  fs.writeFileSync(frame, encodePng(toPicture(width, height, 1, 1, values, width)));
  const pairs = [
    ['n_load.image', 'n_path.image'],
    ['n_load.image', 'n_width.image'],
    ['n_path.path', 'n_width.path'],
    ['n_width.bead', 'n_breaks.bead'],
    ['n_width.bead', 'n_judge.bead'],
    ['n_breaks.breaks', 'n_judge.breaks'],
  ];
  const graph = {
    schemaVersion: 1,
    id: 'mcp-glue-tuning',
    params: { breakMin: { type: 'float', default: 10, binds: ['n_breaks.minLength'], min: 0 } },
    nodes: [
      { id: 'n_load', op: 'io.load_image', params: { source: 'file', path: frame } },
      { id: 'n_path', op: 'glue.bead_path', params: { nozzle: [150, 500], sector: [-120, 0] } },
      { id: 'n_width', op: 'glue.bead_width', params: { form: 'straight' } },
      { id: 'n_breaks', op: 'glue.bead_breaks' },
      { id: 'n_judge', op: 'glue.judge' },
    ],
    edges: pairs.map(([a, b], i) => ({
      id: `e${i}`,
      from: { node: a!.split('.')[0], port: a!.split('.')[1] },
      to: { node: b!.split('.')[0], port: b!.split('.')[1] },
    })),
    outputs: {
      pathInfo: { node: 'n_path', port: 'path.info' },
      line: { node: 'n_path', port: 'path.line' },
      breaks: { node: 'n_breaks', port: 'breaks' },
      verdict: { node: 'n_judge', port: 'verdict' },
    },
  };
  const graphPath = path.join(workspace, 'glue-tuning.lyflow.json');
  fs.writeFileSync(graphPath, JSON.stringify(graph));
  const inspected = await call('inspect_graph', { graphPath });
  const params = inspected['params'] as {
    node: string;
    param: string;
    role: string;
    editPath: string;
  }[];
  assert.equal(
    params.find((p) => p.node === 'n_breaks' && p.param === 'minLength')?.editPath,
    'graphParams.breakMin',
  );
  assert.ok(params.filter((p) => p.node === 'n_judge').every((p) => p.role === 'acceptance'));
  assert.equal(
    (await call('validate_graph', { graphPath, graphParams: { breakMin: 12 } }))['ok'],
    true,
  );
  await call('plan_graph', { graphPath, graphParams: { breakMin: 12 } });
  const truth = {
    pose: { output: 'pathInfo', ok: true },
    verdict: { output: 'verdict', ok: true },
    breaks: { output: 'breaks', coordinate: 'path_s_px', intervals: [] },
  };
  const samples = Array.from({ length: 6 }, (_, i) => ({
    id: `frame-${i}`,
    tags: { workpiece: `part-${i}` },
    truth,
  }));
  const split = {
    groupTag: 'workpiece',
    seed: 'mcp-smoke',
    train: 0.6,
    validation: 0.2,
    holdout: 0.2,
  };
  const objectives = [{ metric: 'run.durationMs', direction: 'minimize', stat: 'p95', weight: 1 }];
  const search = {
    graphPath,
    samples,
    split,
    objectives,
    space: { breakMin: [8, 12] },
    maxRuns: 1,
    timeoutMs: 90000,
  };
  const locked = await client.callTool({
    name: 'start_tuning',
    arguments: { ...search, space: { 'n_judge.maxBreak': [5] } },
  });
  assert.equal(locked.isError, true);
  assert.match(String(payload(locked)['error']), /acceptance.*锁定/);
  const started = await call('start_tuning', search),
    jobId = started['jobId'] as string;
  const waitJob = async () => {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const job = await call('get_job', { jobId });
      if (!['running', 'prepared'].includes(String(job['status']))) return job;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('调参任务未收尾');
  };
  const partial = await waitJob();
  assert.equal(partial['status'], 'budget_exhausted', JSON.stringify(partial));
  assert.equal(partial['startedRuns'], 1);
  assert.equal((partial['ranking'] as unknown[]).length, 0, '部分结果不能排成合格候选');
  const originalFrame = fs.readFileSync(frame);
  fs.appendFileSync(frame, Buffer.from([0]));
  const changed = await client.callTool({
    name: 'resume_job',
    arguments: { jobId, additionalRuns: 100 },
  });
  assert.equal(changed.isError, true);
  assert.match(String(payload(changed)['error']), /冻结内容已变/);
  fs.writeFileSync(frame, originalFrame);
  await call('resume_job', { jobId, additionalRuns: 100 });
  const finished = await waitJob();
  assert.equal(finished['status'], 'complete', JSON.stringify(finished));
  assert.ok((finished['ranking'] as unknown[]).length > 0, JSON.stringify(finished));
  const selected = finished['validationArgs'] as Record<string, unknown>;
  const baseline = await call('eval', { ...selected, params: [{}] }),
    candidate = await call('eval', selected);
  assert.equal(candidate['status'], 'complete', JSON.stringify(candidate));
  const comparison = await call('compare_evaluations', {
    baselineId: baseline['evaluationId'],
    candidateId: candidate['evaluationId'],
    objectives,
  });
  assert.equal(comparison['comparable'], true);
  assert.equal((comparison['candidate'] as { qualified: boolean }).qualified, true);
  const qualityComparison = await call('compare_evaluations', {
    baselineId: baseline['evaluationId'],
    candidateId: candidate['evaluationId'],
    objectives: [
      { metric: 'quality.productFalseAccept', direction: 'minimize', stat: 'mean', weight: 1 },
    ],
  });
  assert.equal(qualityComparison['degraded'], 0, JSON.stringify(qualityComparison));
  assert.ok(Number(qualityComparison['unchanged']) > 0, '未请求的 quality 指标仍应有真实逐帧证据');
  const changedSpec = await call('eval', { ...selected, set: ['n_judge.maxBreak=10'] });
  const uncomparable = await client.callTool({
    name: 'compare_evaluations',
    arguments: {
      baselineId: baseline['evaluationId'],
      candidateId: changedSpec['evaluationId'],
      objectives,
    },
  });
  assert.equal(uncomparable.isError, true);
  assert.match(String(payload(uncomparable)['error']), /验收规格/);
  const holdout = await call('eval', { ...selected, partition: 'holdout' });
  assert.equal(holdout['status'], 'complete');
  const badSamples = samples.map((s) => ({
    ...s,
    truth: { ...truth, verdict: { output: 'verdict', ok: false } },
  }));
  const faulty = await call('eval', {
    graphPath,
    samples: badSamples,
    metric: ['quality.productFalseAccept'],
    cachePolicy: 'cold',
  });
  const failures = await call('get_evaluation', {
    evaluationId: faulty['evaluationId'],
    failuresOnly: true,
    limit: 1,
  });
  assert.equal(failures['total'], 6, JSON.stringify(failures));
  const replay = (failures['rows'] as { replay: Record<string, unknown> }[])[0]!.replay;
  const rerun = await call('run_graph', replay);
  assert.equal(rerun['status'], 'ok');
  const overlay = await client.callTool({
    name: 'view_output_image',
    arguments: {
      runId: rerun['runId'],
      nodeId: 'n_load',
      port: 'image',
      overlays: [
        { nodeId: 'n_path', port: 'overlay' },
        { nodeId: 'n_judge', port: 'overlay' },
      ],
      roi: [80, 80, 400, 450],
      maxEdge: 256,
    },
  });
  assert.notEqual(overlay.isError, true, JSON.stringify(overlay));
  const content = overlay.content as { type: string; text?: string }[];
  assert.ok(content.some((c) => c.type === 'image'));
  const pictureMeta = JSON.parse(content.find((c) => c.type === 'text')!.text!) as {
    origin: number[];
    overlayItems: number;
  };
  assert.deepEqual(pictureMeta.origin, [80, 80]);
  assert.ok(pictureMeta.overlayItems > 0);
  const imageFrame = { id: 'image', unit: 'px', axes: ['x', 'y'], yDirection: 'down' };
  const nativeView = await client.callTool({
    name: 'view_outputs',
    arguments: {
      snapshotId: rerun['snapshotId'],
      frame: imageFrame,
      layers: [
        { nodeId: 'n_load', port: 'image', frame: imageFrame },
        { nodeId: 'n_path', port: 'overlay', frame: imageFrame, kind: 'overlay2d' },
        { nodeId: 'n_judge', port: 'overlay', frame: imageFrame, kind: 'overlay2d' },
      ],
      view: { width: 640, height: 480 },
    },
  });
  assert.notEqual(nativeView.isError, true, JSON.stringify(nativeView).slice(-1000));
  const nativeImage = (
    nativeView.content as { type: string; data?: string; mimeType?: string }[]
  ).find((c) => c.type === 'image');
  assert.equal(nativeImage?.mimeType, 'image/png');
  assert.deepEqual(
    [...Buffer.from(nativeImage?.data ?? '', 'base64').subarray(1, 4)],
    [0x50, 0x4e, 0x47],
  );
  const nativeMeta = payload(nativeView);
  assert.deepEqual(nativeMeta['missing'], []);
  const nativeScene = JSON.parse(fs.readFileSync(String(nativeMeta['scenePath']), 'utf8')) as {
    layers: { kind: string; source: { snapshotId: string } }[];
  };
  assert.ok(nativeScene.layers.some((l) => l.kind === 'image'));
  assert.ok(nativeScene.layers.some((l) => l.kind !== 'image'));
  assert.ok(nativeScene.layers.every((l) => l.source.snapshotId === rerun['snapshotId']));
  const again = await call('run_graph', replay);
  const imageLayer = [{ nodeId: 'n_load', port: 'image', frame: imageFrame }];
  const compared = await call('compare_views', {
    a: { snapshotId: rerun['snapshotId'], layers: imageLayer },
    b: { snapshotId: again['snapshotId'], layers: imageLayer },
    frame: imageFrame,
    view: { width: 640, height: 480 },
  });
  assert.ok(fs.existsSync(String(compared['imagePath'])));
  const summary = await call('summarize_output', {
    runId: rerun['runId'],
    nodeId: 'n_width',
    port: 'bead',
    fields: ['stations'],
    limit: 2,
  });
  assert.ok(summary['artifact']);
  const ref = summary['artifact'] as { artifactId: string };
  await call('read_artifact', { artifactId: ref.artifactId, limit: 1 });
  const exported = await call('export_candidate', {
    evaluationId: holdout['evaluationId'],
    format: 'graph',
    out: path.join(workspace, 'selected.lyflow.json'),
  });
  assert.ok(fs.existsSync(String(exported['provenancePath'])));
  await call('validate_graph', { graphPath: exported['out'], baseDir: exported['baseDir'] });
  const recipe = await call('export_candidate', {
    evaluationId: holdout['evaluationId'],
    format: 'recipe',
    out: path.join(workspace, 'selected.lyflow-recipe.json'),
  });
  const recipeRun = await call('run_graph', {
    graphPath: recipe['targetGraph'],
    baseDir: recipe['baseDir'],
    recipe: recipe['out'],
  });
  assert.equal(recipeRun['status'], 'ok');
  const slowGraphPath = path.join(workspace, 'slow-glue.lyflow.json');
  fs.writeFileSync(
    slowGraphPath,
    JSON.stringify({
      ...graph,
      nodes: [...graph.nodes, { id: 'stall', op: 'test.stall', params: { ms: 20000 } }],
    }),
  );
  const slow = await call('start_tuning', { ...search, graphPath: slowGraphPath, maxRuns: 100 });
  const slowId = slow['jobId'],
    deadline = Date.now() + 10000;
  while (Number((await call('get_job', { jobId: slowId }))['startedRuns']) === 0) {
    assert.ok(Date.now() < deadline);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await call('cancel_job', { jobId: slowId }))['cancellationRequested'], true);
  let cancelled = await call('get_job', { jobId: slowId });
  while (['prepared', 'running'].includes(String(cancelled['status']))) {
    assert.ok(Date.now() < deadline, '取消任务未及时收尾');
    await new Promise((r) => setTimeout(r, 50));
    cancelled = await call('get_job', { jobId: slowId });
  }
  assert.equal(cancelled['status'], 'cancelled', JSON.stringify(cancelled));
}

const reason = skipReason();
if (reason && process.env['LYFLOW_CLI']) throw new Error(reason);
if (reason) console.log(`# skip: ${reason}`);

test(
  'test-server + @lyflow/mcp：算子 → 校验 → 运行 → 点云统计',
  { skip: reason, timeout: 180000 },
  async () => {
    const port = await freePort();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-mcp-smoke-'));
    const graphFile = path.join(workspace, 'smoke.lyflow.json');
    fs.writeFileSync(graphFile, JSON.stringify(DOC, null, 2), 'utf8');

    let server: ChildProcess | null = null;
    let client: Client | null = null;
    try {
      server = spawn(
        process.execPath,
        [TEST_SERVER, '--port', String(port), '--root', workspace, '--cli', CLI],
        // LYFLOW_TEST_OPS：桩起的 CLI 继承它，图像那一段的 test.make_image 才注册得上
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            LYFLOW_TEST_OPS: '1',
            LYFLOW_WORK_DIR: path.join(workspace, 'mcp-work'),
            LYFLOW_SNAPSHOT_RETENTION_DAYS: '1',
          },
        },
      );
      server.stderr?.setEncoding('utf8');
      server.stderr?.on('data', (c: string) => process.stderr.write(`[test-server] ${c}`));
      await waitFor(`http://127.0.0.1:${port}/lyflow/manifest`, 90000);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [ENTRY as string],
        env: {
          ...(process.env as Record<string, string>),
          LYFLOW_HTTP_BASE: `http://127.0.0.1:${port}`,
          LYFLOW_CLI: CLI,
          LYFLOW_TEST_OPS: '1',
          LYFLOW_WORK_DIR: path.join(workspace, 'mcp-work'),
        },
        stderr: 'inherit',
      });
      client = new Client({ name: 'smoke', version: '0.0.0' });
      await client.connect(transport);

      const operators = payload(
        await client.callTool({ name: 'list_operators', arguments: { query: 'synthetic' } }),
      );
      const rows = operators['operators'] as { id: string; doc: string }[];
      assert.ok(
        rows.some((r) => r.id === 'gen.synthetic'),
        JSON.stringify(rows),
      );

      const op = payload(
        await client.callTool({ name: 'get_operator', arguments: { id: 'gen.synthetic' } }),
      );
      assert.equal(op['id'], 'gen.synthetic');
      assert.ok(Array.isArray(op['params']));
      assert.ok(Array.isArray(op['outputs']));
      const portTypes = payload(await client.callTool({ name: 'list_port_types', arguments: {} }));
      assert.ok((portTypes['types'] as { name: string }[]).some((t) => t.name === 'PointCloud'));

      const validated = payload(
        await client.callTool({ name: 'validate_graph', arguments: { graphPath: graphFile } }),
      );
      assert.equal(validated['ok'], true, JSON.stringify(validated));

      const run = payload(
        await client.callTool({ name: 'run_graph', arguments: { graphPath: graphFile } }),
      );
      // ADR-0022：status 三态来自 core 的 summary，nodes 是 id -> 收尾状态的对象
      assert.equal(run['status'], 'ok', JSON.stringify(run));
      assert.equal(run['snapshotStatus'], 'ready', JSON.stringify(run));
      assert.equal(run['snapshotId'], run['runId']);
      assert.equal(run['runStatus'], 'ok', JSON.stringify(run));
      const nodes = run['nodes'] as Record<string, { state: string; outputsAvailable: boolean }>;
      assert.equal(nodes['gen']?.state, 'done', JSON.stringify(nodes));
      assert.equal(nodes['gen']?.outputsAvailable, true);
      const outputs = run['outputs'] as Record<
        string,
        { state: string; node: string; port: string; elementCount?: number }
      >;
      assert.equal(outputs['thinned']?.state, 'value', JSON.stringify(outputs));
      assert.equal(outputs['thinned']?.node, 'voxel');
      assert.deepEqual(run['decisions'], {});
      assert.deepEqual(run['contractViolations'], []);

      const runId = run['runId'] as string;
      const ports = payload(
        await client.callTool({
          name: 'get_node_outputs',
          arguments: { runId, nodeId: 'voxel' },
        }),
      );
      assert.ok(Array.isArray(ports['outputs']));

      const summary = payload(
        await client.callTool({
          name: 'summarize_output',
          arguments: { runId, nodeId: 'voxel', port: 'cloud', head: 3 },
        }),
      );
      assert.equal(summary['kind'], 'cloud', JSON.stringify(summary));
      const pointCount = summary['pointCount'] as number;
      assert.ok(pointCount > 0 && pointCount <= 5000, `pointCount=${pointCount}`);
      const bbox = summary['bbox'] as { min: number[]; max: number[] };
      for (let i = 0; i < 3; i += 1) {
        assert.ok(Number.isFinite(bbox.min[i]) && Number.isFinite(bbox.max[i]));
        assert.ok((bbox.max[i] as number) >= (bbox.min[i] as number));
      }
      assert.ok(
        (bbox.max[0] as number) - (bbox.min[0] as number) > 0,
        `x 方向没有跨度：${JSON.stringify(bbox)}`,
      );
      const channels = summary['channels'] as Record<string, { mean: number }>;
      for (const axis of ['x', 'y', 'z']) {
        const stat = channels[axis];
        assert.ok(
          stat && Number.isFinite(stat.mean),
          `${axis} 的统计不对：${JSON.stringify(stat)}`,
        );
      }
      assert.equal((summary['head'] as unknown[]).length, Math.min(3, pointCount));

      // list_metrics：跑一次图，列出 eval 能写的标量路径（CLI eval --list-metrics）
      const metrics = payload(
        await client.callTool({ name: 'list_metrics', arguments: { graphPath: graphFile } }),
      );
      const metricPaths = (metrics['paths'] as string[] | undefined) ?? [];
      assert.ok(
        metricPaths.includes('nodes.voxel.elementCount') && metricPaths.includes('run.durationMs'),
        JSON.stringify(metrics),
      );

      const perturbed = await client.callTool({
        name: 'perturb',
        arguments: {
          graphPath: graphFile,
          after: 'gen:cloud',
          region: { kind: 'halfspace', point: [0, 0, 0], normal: [1, 0, 0] },
          axis: 'x=-0.01:0.01:3',
          metric: ['nodes.voxel.cloud.elementCount'],
        },
      });
      assert.notEqual(perturbed.isError, true, JSON.stringify(perturbed));
      assert.equal(payload(perturbed)['exitCode'], 0, JSON.stringify(perturbed));

      const axis = 'voxel.leafSize=0.01:0.05:5',
        axisMetric = 'nodes.voxel.cloud.elementCount';
      const swept = payload(
        await client.callTool({
          name: 'eval',
          arguments: { graphPath: graphFile, param: [axis], metric: [axisMetric] },
        }),
      );
      assert.equal(swept['exitCode'], 0, String(swept['stderrTail']));
      assert.equal(swept['failureCount'], 0);
      const sweptRows = payload(
        await client.callTool({
          name: 'get_evaluation',
          arguments: { evaluationId: swept['evaluationId'], limit: 10 },
        }),
      )['rows'] as {
        status: string;
        metrics: Record<string, unknown>;
        replay: { set: Record<string, unknown> };
      }[];
      const snapshotRows = sweptRows as unknown as { snapshotId: string }[];
      const firstManifest = path.join(
        workspace,
        'mcp-work',
        'snapshots',
        snapshotRows[0]!.snapshotId,
        'snapshot.json',
      );
      const secondManifest = path.join(
        workspace,
        'mcp-work',
        'snapshots',
        snapshotRows[1]!.snapshotId,
        'snapshot.json',
      );
      const firstTimes = fs.statSync(firstManifest),
        old = new Date(Date.now() - 2 * 86400000);
      fs.utimesSync(firstManifest, old, old);
      fs.renameSync(secondManifest, `${secondManifest}.held`);
      try {
        const frame = { id: 'cloud', unit: 'm', axes: ['x', 'y'], yDirection: 'up' };
        const gallery = await client.callTool({
          name: 'view_evaluation',
          arguments: {
            evaluationId: swept['evaluationId'],
            frame,
            layers: [{ nodeId: 'voxel', port: 'cloud', frame, axes: ['x', 'y'] }],
            limit: 3,
          },
        });
        assert.notEqual(gallery.isError, true, JSON.stringify(gallery).slice(-1000));
        const entries = payload(gallery)['entries'] as { missing: unknown }[];
        assert.equal(entries.length, 3);
        assert.equal((entries[0]!.missing as { httpStatus: number }).httpStatus, 410);
        assert.equal((entries[1]!.missing as { httpStatus: number }).httpStatus, 404);
        assert.deepEqual(entries[2]!.missing, []);
        assert.ok((gallery.content as { type: string }[]).some((c) => c.type === 'image'));
      } finally {
        fs.utimesSync(firstManifest, firstTimes.atime, firstTimes.mtime);
        fs.renameSync(`${secondManifest}.held`, secondManifest);
      }
      const legacy = cliJsonLines([
        'eval',
        graphFile,
        '--param',
        axis,
        '--metric',
        axisMetric,
        '--no-cache',
      ]);
      assert.equal(legacy.code, 0);
      const legacyRows = legacy.lines.filter((r) => r['kind'] === 'eval_row') as {
        metrics: Record<string, unknown>;
        params: Record<string, number>;
      }[];
      assert.equal(sweptRows.length, 5);
      assert.equal(legacyRows.length, 5);
      sweptRows.forEach((r, i) => {
        assert.equal(r.status, 'ok');
        assert.deepEqual(r.metrics, legacyRows[i]!.metrics);
        const value = legacyRows[i]!.params['voxel.leafSize']!;
        assert.deepEqual(r.replay.set['voxel.leafSize'], [value, value, value]);
      });

      // 下标（ADR-0019）：个数来自元数据；前几个下标走 indices 端点。参考桩服务器不实现它（501），
      // 取不到时要带上原因，而不是静默少一个 head
      const inliers = payload(
        await client.callTool({
          name: 'summarize_output',
          arguments: { runId, nodeId: 'plane', port: 'inliers', head: 3 },
        }),
      );
      assert.ok(
        inliers['kind'] === 'indices' &&
          (inliers['count'] as number) > 0 &&
          (Array.isArray(inliers['head']) || typeof inliers['headUnavailable'] === 'string'),
        JSON.stringify(inliers),
      );

      // view_output_image（docs/image-plan.md §5.5）：图像输出变成一张 PNG + 元信息
      const imageFile = path.join(workspace, 'image.lyflow.json');
      fs.writeFileSync(
        imageFile,
        JSON.stringify({
          schemaVersion: 1,
          id: 'mcp-smoke-image',
          nodes: [
            { id: 'img', op: 'test.make_image', params: { width: 64, height: 48, channels: 3 } },
            { id: 'gray', op: 'image.to_gray' },
          ],
          edges: [
            { id: 'e', from: { node: 'img', port: 'image' }, to: { node: 'gray', port: 'image' } },
          ],
        }),
        'utf8',
      );
      const imageRun = payload(
        await client.callTool({ name: 'run_graph', arguments: { graphPath: imageFile } }),
      );
      assert.equal(imageRun['status'], 'ok', JSON.stringify(imageRun));
      const viewed = (await client.callTool({
        name: 'view_output_image',
        arguments: { runId: imageRun['runId'] as string, nodeId: 'gray', port: 'image' },
      })) as { content: { type: string; data?: string; mimeType?: string; text?: string }[] };
      const picture = viewed.content.find((c) => c.type === 'image');
      assert.equal(picture?.mimeType, 'image/png', JSON.stringify(viewed).slice(0, 400));
      assert.deepEqual(
        [...Buffer.from(picture?.data ?? '', 'base64').subarray(1, 4)],
        [0x50, 0x4e, 0x47],
      );
      const meta = JSON.parse(viewed.content.find((c) => c.type === 'text')?.text ?? '{}');
      assert.deepEqual([meta.size, meta.channels, meta.depth], [[64, 48], 1, 'u8']);
      await tuningWorkflow(client, workspace);

      // 客户端取消 run_graph：MCP 替它发 /lyflow/cancel，后端几秒内收场 —— test.stall 本来要睡满 20 秒
      const stallFile = path.join(workspace, 'stall.lyflow.json');
      fs.writeFileSync(
        stallFile,
        JSON.stringify({
          schemaVersion: 1,
          id: 'mcp-smoke-stall',
          nodes: [{ id: 's', op: 'test.stall', params: { ms: 20000 } }],
          edges: [],
        }),
        'utf8',
      );
      const events = new WebSocket(`ws://127.0.0.1:${port}/lyflow/events`, ['lyflow.v1']);
      await new Promise((resolve, reject) => {
        events.addEventListener('open', resolve, { once: true });
        events.addEventListener('error', reject, { once: true });
      });
      const frames: { kind?: string; status?: string; runId?: string }[] = [];
      events.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data))));
      const abort = new AbortController();
      const call = client.callTool(
        { name: 'run_graph', arguments: { graphPath: stallFile } },
        undefined,
        {
          signal: abort.signal,
        },
      );
      const until = async (what: string, ok: () => boolean, ms: number) => {
        const deadline = Date.now() + ms;
        while (!ok()) {
          if (Date.now() > deadline)
            throw new Error(`等不到${what}：${JSON.stringify(frames.slice(-5))}`);
          await new Promise((r) => setTimeout(r, 50));
        }
      };
      await until('stall 那次运行开跑', () => frames.some((f) => f.kind === 'run_started'), 30000);
      const stallRun = frames.find((f) => f.kind === 'run_started')?.runId;
      const t0 = Date.now();
      abort.abort();
      await assert.rejects(call);
      await until(
        '被取消的 run_finished',
        () => frames.some((f) => f.runId === stallRun && f.kind === 'run_finished'),
        15000,
      );
      const end = frames.find((f) => f.runId === stallRun && f.kind === 'run_finished');
      assert.equal(end?.status, 'cancelled', JSON.stringify(end));
      assert.ok(Date.now() - t0 < 15000, '没等 test.stall 睡满 20 秒');
      events.close();
    } finally {
      await client?.close().catch(() => undefined);
      server?.kill();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  },
);

/** 配方（param-recipe P4.2 / 验收 28）用的图：count 绑 gen.pointCount，leaf 绑 voxel.leafSize。 */
const RECIPE_DOC = {
  schemaVersion: 1,
  id: 'mcp-recipe-smoke',
  name: 'mcp 配方冒烟',
  params: {
    count: { type: 'int', default: 5000, binds: ['gen.pointCount'], min: 1, max: 100000 },
    leaf: {
      type: 'vec3f',
      default: [0.02, 0.02, 0.02],
      binds: ['voxel.leafSize'],
      min: 0.001,
      max: 1,
    },
  },
  nodes: [
    { id: 'gen', op: 'gen.synthetic', params: { seed: 11 } },
    { id: 'voxel', op: 'filter.voxel_grid' },
  ],
  edges: [{ id: 'e1', from: { node: 'gen', port: 'cloud' }, to: { node: 'voxel', port: 'cloud' } }],
  outputs: { thinned: { node: 'voxel', port: 'cloud' } },
};

function cliJsonLines(args: string[]): { code: number; lines: Record<string, unknown>[] } {
  const r = spawnSync(CLI, args, { encoding: 'utf8' });
  const lines = (r.stdout ?? '')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { code: r.status ?? -1, lines };
}

test(
  '配方：list_recipes → run_graph recipe（与 lyflow run --recipe 结果一致）→ 失配的配方被拦 → get_params recipe',
  { skip: reason, timeout: 180000 },
  async () => {
    const port = await freePort();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lyflow-mcp-recipe-'));
    const graphFile = path.join(workspace, '配方冒烟.lyflow.json');
    fs.writeFileSync(graphFile, JSON.stringify(RECIPE_DOC, null, 2), 'utf8');
    // 图的规格摘要问 CLI 要（算法只有 Rust 与编辑器两份，这里不写第三份）
    const probe = cliJsonLines(['recipes', graphFile, '--json']);
    const digest = probe.lines.find((l) => l['kind'] === 'recipe_dir')?.['specDigest'];
    assert.match(String(digest), /^sha256:[0-9a-f]{64}$/);
    const dir = path.join(workspace, '配方冒烟.recipes');
    fs.mkdirSync(dir);
    const writeRecipe = (name: string, values: Record<string, unknown>): string => {
      const file = path.join(dir, `${name}.lyflow-recipe.json`);
      const body = {
        schemaVersion: 1,
        name,
        graph: { id: RECIPE_DOC.id, specDigest: digest },
        values,
        updatedAt: '2026-09-25T00:00:00.000Z',
      };
      fs.writeFileSync(file, JSON.stringify(body, null, 2), 'utf8');
      return file;
    };
    const fileA = writeRecipe('车型A', { count: 3000, leaf: [0.05, 0.05, 0.05] });
    writeRecipe('坏', { count: 0, nope: 1 });
    fs.writeFileSync(
      path.join(dir, 'index.json'),
      JSON.stringify({ default: '车型A', order: ['车型A', '坏'] }),
      'utf8',
    );

    let server: ChildProcess | null = null;
    let client: Client | null = null;
    try {
      server = spawn(
        process.execPath,
        [TEST_SERVER, '--port', String(port), '--root', workspace, '--cli', CLI],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      server.stderr?.setEncoding('utf8');
      server.stderr?.on('data', (c: string) => process.stderr.write(`[test-server] ${c}`));
      await waitFor(`http://127.0.0.1:${port}/lyflow/manifest`, 90000);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [ENTRY as string],
        env: {
          ...(process.env as Record<string, string>),
          LYFLOW_HTTP_BASE: `http://127.0.0.1:${port}`,
          LYFLOW_CLI: CLI,
        },
        stderr: 'inherit',
      });
      client = new Client({ name: 'smoke-recipe', version: '0.0.0' });
      await client.connect(transport);

      const listed = payload(
        await client.callTool({ name: 'list_recipes', arguments: { graphPath: graphFile } }),
      );
      assert.equal(listed['count'], 2, JSON.stringify(listed));
      assert.equal(listed['default'], '车型A');
      const recipes = listed['recipes'] as {
        name: string;
        file: string;
        default: boolean;
        values: number;
        runnable: boolean;
        mismatches: Record<string, number>;
        items: { kind: string; param: string | null; fixLabel: string }[];
      }[];
      assert.deepEqual(
        recipes.map((r) => r.name),
        ['车型A', '坏'],
      );
      assert.equal(recipes[0]?.runnable, true);
      assert.equal(recipes[0]?.default, true);
      assert.deepEqual(recipes[0]?.items, []);
      assert.equal(recipes[1]?.runnable, false);
      assert.deepEqual(recipes[1]?.mismatches, { extra: 1, type: 0, range: 1, spec: 0 });
      assert.deepEqual(
        recipes[1]?.items.map((m) => [m.kind, m.param, m.fixLabel]),
        [
          ['range', 'count', '夹到限位：1'],
          ['extra', 'nope', '删除这个值'],
        ],
      );

      // 按配方 A 跑：取值经信封的 params 交给后端；与 CLI 的 run --recipe 是同一个结果
      const run = payload(
        await client.callTool({
          name: 'run_graph',
          arguments: { graphPath: graphFile, recipe: recipes[0]?.file },
        }),
      );
      assert.equal(run['status'], 'ok', JSON.stringify(run));
      assert.deepEqual(run['recipe'], { name: '车型A', file: fileA, values: 2 });
      const outputsOf = async (nodeId: string) =>
        payload(
          await client!.callTool({
            name: 'get_node_outputs',
            arguments: { runId: run['runId'], nodeId },
          }),
        )['outputs'] as { port: string; elementCount?: number }[];
      const genPorts = await outputsOf('gen');
      assert.equal(
        genPorts.find((p) => p.port === 'cloud')?.elementCount,
        3000,
        JSON.stringify(genPorts),
      );
      const viaMcp = (await outputsOf('voxel')).find((p) => p.port === 'cloud')?.elementCount;

      const direct = cliJsonLines(['run', graphFile, '--recipe', fileA, '--outputs']);
      assert.equal(direct.code, 0);
      const cliOutputs = direct.lines[direct.lines.length - 1] as Record<
        string,
        { elementCount?: number }
      >;
      assert.equal(viaMcp, cliOutputs['thinned']?.elementCount, JSON.stringify(cliOutputs));
      // 基础下点数不同：真的是配方在起作用
      const base = cliJsonLines(['run', graphFile, '--outputs']);
      const baseOutputs = base.lines[base.lines.length - 1] as Record<
        string,
        { elementCount?: number }
      >;
      assert.notEqual(baseOutputs['thinned']?.elementCount, viaMcp);
      // 同一 recipe + 显式 graphParams，经 HTTP 和每个 CLI 包装工具都取 123。
      const chosen = { graphPath: graphFile, recipe: fileA, graphParams: { count: 123 } };
      const override = payload(await client.callTool({ name: 'run_graph', arguments: chosen }));
      assert.equal(override['status'], 'ok');
      const overridePorts = payload(
        await client.callTool({
          name: 'get_node_outputs',
          arguments: { runId: override['runId'], nodeId: 'gen' },
        }),
      )['outputs'] as { port: string; elementCount: number }[];
      assert.equal(overridePorts.find((p) => p.port === 'cloud')?.elementCount, 123);
      for (const name of ['get_params', 'inspect_graph']) {
        const r = payload(await client.callTool({ name, arguments: chosen }));
        assert.equal(
          (r['params'] as { node: string; param: string; value: unknown }[]).find(
            (p) => p.node === 'gen' && p.param === 'pointCount',
          )?.value,
          123,
        );
      }
      assert.equal(
        payload(await client.callTool({ name: 'validate_graph', arguments: chosen }))['ok'],
        true,
      );
      // 绑定参数的冲突由 core 校验报出，MCP 只转交诊断
      const conflict = payload(
        await client.callTool({
          name: 'validate_graph',
          arguments: { graphPath: graphFile, set: { 'gen.pointCount': 7 } },
        }),
      );
      assert.equal(conflict['ok'], false);
      assert.ok(
        (conflict['diagnostics'] as { code?: string }[]).some((d) => d.code === 'param_conflict'),
        JSON.stringify(conflict),
      );
      assert.notEqual(
        (await client.callTool({ name: 'plan_graph', arguments: chosen })).isError,
        true,
      );
      const evaluated = payload(
        await client.callTool({
          name: 'eval',
          arguments: { ...chosen, metric: ['nodes.gen.cloud.elementCount'] },
        }),
      );
      assert.equal(
        (evaluated['summaries'] as { mean: number }[])[0]?.mean,
        123,
        JSON.stringify(evaluated),
      );
      const patchedFile = path.join(workspace, 'override.lyflow.json');
      const patched = await client.callTool({
        name: 'patch_graph',
        arguments: { ...chosen, dryRun: false, out: patchedFile },
      });
      assert.notEqual(patched.isError, true, JSON.stringify(patched));
      assert.equal(
        (JSON.parse(fs.readFileSync(patchedFile, 'utf8')) as typeof RECIPE_DOC).params.count
          .default,
        123,
      );
      const diffed = await client.callTool({
        name: 'diff_graphs',
        arguments: { a: graphFile, b: patchedFile },
      });
      assert.notEqual(diffed.isError, true, JSON.stringify(diffed));
      const paired = payload(
        await client.callTool({
          name: 'eval',
          arguments: {
            graphPath: graphFile,
            params: [{ count: 123 }, { count: 124 }],
            metric: ['nodes.gen.cloud.elementCount'],
            samples: [
              { id: 'a', tags: { batch: 'A' } },
              { id: 'b', tags: { batch: 'B' } },
              { id: 'missing' },
            ],
            groupBy: 'batch',
          },
        }),
      );
      const compare = {
        baselineId: paired['evaluationId'],
        candidateId: paired['evaluationId'],
        baselineParamSet: 0,
        candidateParamSet: 1,
        objectives: [{ metric: 'nodes.gen.cloud.elementCount', direction: 'maximize' }],
        group: 'A',
      };
      const improved = payload(
        await client.callTool({ name: 'compare_evaluations', arguments: compare }),
      );
      assert.equal(improved['improved'], 1, JSON.stringify(improved));
      assert.equal(improved['degraded'], 0);
      const degraded = payload(
        await client.callTool({
          name: 'compare_evaluations',
          arguments: { ...compare, baselineParamSet: 1, candidateParamSet: 0 },
        }),
      );
      assert.equal(degraded['degraded'], 1, JSON.stringify(degraded));
      assert.equal(degraded['improved'], 0);

      // 失配的配方：不碰后端，报错里带条目
      const blocked = await client.callTool({
        name: 'run_graph',
        arguments: { graphPath: graphFile, recipe: recipes[1]?.file },
      });
      assert.equal(blocked.isError, true);
      const why = payload(blocked);
      assert.match(String(why['error']), /配方「坏」有 2 处失配，不能运行/);
      assert.equal((why['recipe'] as { blocking: number }).blocking, 2);

      // 内联的图同样认 recipe（MCP 把它落成临时文件交给 CLI）
      const inline = payload(
        await client.callTool({
          name: 'run_graph',
          arguments: { graph: RECIPE_DOC, recipe: fileA },
        }),
      );
      assert.equal(inline['status'], 'ok', JSON.stringify(inline));

      const params = payload(
        await client.callTool({
          name: 'get_params',
          arguments: { graphPath: graphFile, recipe: fileA, only: 'graph' },
        }),
      );
      const rows = params['params'] as {
        node: string;
        param: string;
        value: unknown;
        graphParam?: string;
      }[];
      assert.deepEqual(
        rows.map((r) => [r.node, r.param, r.value, r.graphParam]),
        [
          ['gen', 'pointCount', 3000, 'count'],
          ['voxel', 'leafSize', [0.05, 0.05, 0.05], 'leaf'],
        ],
      );
      const badParams = await client.callTool({
        name: 'get_params',
        arguments: { graphPath: graphFile, recipe: recipes[1]?.file },
      });
      assert.equal(badParams.isError, true);
      assert.match(payload(badParams)['stderr'] as string, /\[越界\] count/);
    } finally {
      await client?.close().catch(() => undefined);
      server?.kill();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  },
);
