import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { listMetricsArgv, paramsArgv, patchArgv, perturbArgv, recipesArgv } from './argv.js';
import { DEFAULT_CLI_TIMEOUT_MS, runCli, stderrTail, type JsonLine } from './cli.js';
import { decodeCloud, decodeIndices, decodeTensor, summarizeCloud } from './cloud.js';
import { encodePng, fetchImage, levelToFit, toPicture } from './image.js';
import type { Config } from './config.js';
import { resolveGraph, type ResolvedGraph } from './graph.js';
import { HttpError, LyFlowHttp } from './http.js';
import { coreSummary, parseDiagnostics, summarizeOutputs, summarizeRun } from './run.js';
import { firstSentence, matches, nearest } from './text.js';
import type { OutputInfo } from './types.js';
import { ArtifactStore } from './artifacts.js';
import { assessment, projectValue, type Projection } from './summary.js';
import { drawOverlays } from './overlay.js';
import { registerInspectionTools } from './inspect.js';
import { EvaluationStore } from './evaluations.js';
import { registerExperimentTools, sampleSchema, splitSchema } from './experiments.js';
import {
  registerVisualizationTools,
  captureSchema,
  visualizationCapability,
} from './visualizations.js';

const MAX_FAILURES = 20;
const DEFAULT_RUN_TIMEOUT_MS = 300000;
const DEFAULT_MAX_POINTS = 200000;
const DEFAULT_HEAD = 8;
const DEFAULT_IMAGE_EDGE = 768;

type ToolResult = {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

function ok(value: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(value && typeof value === 'object' && !Array.isArray(value)
      ? { structuredContent: value as Record<string, unknown> }
      : {}),
  };
}

function bad(message: string, extra?: Record<string, unknown>): ToolResult {
  const body = extra ? { error: message, ...extra } : { error: message };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

function failed(e: unknown): ToolResult {
  if (e instanceof HttpError) return bad(e.message, { httpStatus: e.status });
  return bad(e instanceof Error ? e.message : String(e));
}

const graphInput = {
  graphParams: z
    .record(z.unknown())
    .optional()
    .describe('顶层图参数取值：default ← recipe ← graphParams；绑定参数通过这里修改'),
  set: z
    .record(z.unknown())
    .optional()
    .describe('本次节点参数覆盖，键为 <节点>.<参数>；绑定参数请用 graphParams'),
  recipe: z.string().optional().describe('配方文件路径；取值可由 graphParams 覆盖'),
  graph: z.record(z.unknown()).optional().describe('内联的 GraphDoc。与 graphPath 二选一'),
  graphPath: z
    .string()
    .optional()
    .describe('本地图文件路径。MCP 进程读它并把 doc 发给后端；与 graph 二选一'),
  baseDir: z.string().optional().describe('后端解析相对路径参数的基准目录，相对后端工作区根'),
};

const cliSamples = {
  samplesPath: z.string().optional().describe('样本集 JSON Lines 的路径'),
  samplesGlob: z.string().optional().describe('样本文件通配符，要配 bind'),
  bind: z
    .string()
    .optional()
    .describe('<节点>.<参数>，samplesGlob / samplesDir 把每帧的那个文件绑到它上面'),
  samplesDir: z
    .string()
    .optional()
    .describe('样本根目录，下面每个直接子目录是一帧，样本 id 取帧目录名'),
  bindPair: z
    .string()
    .optional()
    .describe('双相机配对，<节点>.<参数A>,<节点>.<参数B>，配 samplesDir 与两个 pattern'),
  pattern: z
    .string()
    .optional()
    .describe('帧目录下的文件名 glob；两个相机时用逗号隔开两个，各要恰好匹配到一个文件'),
  sampleSubdir: z.string().optional().describe('文件不在帧目录下，而在它的这个子目录里'),
  sortBy: z
    .enum(['name', 'mtime'])
    .optional()
    .describe(
      'name（默认）先读帧目录名里的 dd-MM-yyyy-HH-mm-ss 时间戳，读不出退字典序；mtime 按目录修改时间',
    ),
  splitHalf: z
    .string()
    .optional()
    .describe('排序后前一半打 tags[这个键]="a"、后一半 "b"（奇数时前半多一个），配 holdout 用'),
};

const failuresLimitField = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe(`失败清单回传几条，0 表示只给 samplesPath / rowsPath 不回传，默认 ${MAX_FAILURES}`);

function limited<T>(items: T[], limit: number): { shown: T[]; truncated: boolean } {
  const n = Math.max(0, limit);
  return { shown: items.slice(0, n), truncated: items.length > n };
}

function compactSummaries(summaries: Record<string, unknown>[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const s of summaries) {
    const groups = s['groups'];
    if (!groups || typeof groups !== 'object') continue;
    for (const [group, raw] of Object.entries(groups as Record<string, unknown>)) {
      const g = (raw ?? {}) as Record<string, unknown>;
      const row: Record<string, unknown> = {
        paramSet: s['paramSet'],
        params: s['params'],
        metric: s['metric'],
        group,
        n: g['n'],
        ok: g['ok'],
      };
      const codes = g['failCodes'];
      if (codes && typeof codes === 'object' && Object.keys(codes).length > 0) {
        row['failCodes'] = codes;
      }
      row['mean'] = g['mean'];
      row['std'] = g['std'];
      for (const key of [
        'p50',
        'p95',
        'missing',
        'min',
        'max',
        'unit',
        'units',
        'incomparableReason',
      ])
        row[key] = g[key];
      out.push(row);
    }
  }
  return out;
}

function writeLines(file: string, lines: { text: string }[]): void {
  fs.writeFileSync(file, lines.map((l) => l.text).join('\n') + (lines.length ? '\n' : ''), 'utf8');
}

/** `lyflow recipes --json` 的一行配方（bridge/src/recipe.rs 的 recipe_json）。 */
interface RecipeRow {
  name: string;
  file: string;
  default: boolean;
  values: number;
  blocking: number;
  items: { kind: string; param: string | null; message: string; fix: unknown; fixLabel: string }[];
  note?: string;
  updatedAt?: string;
  notes?: string[];
  params?: Record<string, unknown>;
}

const RECIPE_FIELD = z
  .string()
  .optional()
  .describe(
    '配方文件路径（<名字>.lyflow-recipe.json，list_recipes 给的 file）。图参数取「default ← 配方」；' +
      '失配 ①多出 ②类型不符 ③越界 时不跑并报错，④规格变了只在返回里提示。需要 LYFLOW_CLI',
  );

/** 失配条目给 Agent 看的那几个字段（fix 的机器形式留在 CLI 那边）。 */
function recipeItems(row: RecipeRow): Record<string, unknown>[] {
  return row.items.map((m) => ({
    kind: m.kind,
    param: m.param,
    message: m.message,
    fixLabel: m.fixLabel,
  }));
}

/** 带 recipe 的 run_graph：失配判定与取值合成交给 `lyflow recipes --recipe`（判定只有 bridge/src/recipe.rs
 *  一份，编辑器那份对着同一组夹具）。内联的图先落成工作目录里的临时文件 —— CLI 只认路径。
 *  返回合成好的那一行（带 params），或者一个已经写好的错误结果。 */
async function recipeParams(
  config: Config,
  graph: ResolvedGraph,
  graphPath: string | undefined,
  recipe: string,
): Promise<{ row: RecipeRow } | { error: ToolResult }> {
  if (!config.cli) return { error: bad(CLI_MISSING) };
  let file = graphPath;
  if (!file) {
    file = path.join(workRun(config, 'recipe'), 'graph.lyflow.json');
    fs.writeFileSync(file, JSON.stringify(graph.doc), 'utf8');
  }
  const argv = recipesArgv(file, recipe);
  const result = await runCli(config, argv, {
    timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, 120000),
  });
  const row = result.lines.find((l) => l.value['kind'] === 'recipe')?.value as
    | RecipeRow
    | undefined;
  if (result.code !== 0 || !row) {
    return {
      error: bad(`lyflow recipes 退出码 ${result.code}，读不出配方 ${recipe}`, {
        argv,
        stderr: result.stderr,
      }),
    };
  }
  if (row.blocking > 0) {
    // 与 CLI 的退出码 4、编辑器「有失配的配方不能运行」同一条规则：一个节点都不跑
    return {
      error: bad(`配方「${row.name}」有 ${row.blocking} 处失配，不能运行`, {
        recipe: { name: row.name, file: row.file, blocking: row.blocking, items: recipeItems(row) },
      }),
    };
  }
  return { row };
}

function workRun(config: Config, prefix: string): string {
  const dir = path.join(config.workDir, `${prefix}-${crypto.randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** eval / perturb 的进度通知：客户端带了 progressToken 才发，CLI 每交出一行（kind = rowKind）发一条。
 *  总数 CLI 事先不说（参数组 × 样本要跑起来才知道），所以只报第几行。发不出去不影响这次调用。 */
function rowProgress(extra: ToolExtra, rowKind: string): ((line: JsonLine) => void) | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  let rows = 0;
  return (line) => {
    if (line.value['kind'] !== rowKind) return;
    rows += 1;
    const sample = String(line.value['sample'] ?? '-');
    const status = String(line.value['status'] ?? '');
    extra
      .sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken: token,
          progress: rows,
          message: `第 ${rows} 行：${sample} ${status}`,
        },
      })
      .catch(() => {});
  };
}

export function registerTools(server: McpServer, config: Config, http: LyFlowHttp): void {
  const artifacts = new ArtifactStore(config.workDir);
  const evaluations = new EvaluationStore(config, artifacts);
  registerExperimentTools(server, evaluations);
  registerVisualizationTools(server, config, http, evaluations);
  registerInspectionTools(server, config, http, artifacts);
  server.registerTool(
    'read_artifact',
    {
      title: '分页读取完整结果',
      description:
        '用返回的 artifactId 读取完整结果；嵌套数组按 offset/limit 分页，fields 选择值路径。',
      inputSchema: {
        artifactId: z.string(),
        fields: z.array(z.string()).optional(),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await artifacts.read(args.artifactId, args));
      } catch (e) {
        return failed(e);
      }
    },
  );
  server.registerTool(
    'list_operators',
    {
      title: '列出算子',
      description:
        '按包、分类、关键词过滤算子，每个只给一行。先用它找到 id，再用 get_operator 看细节。',
      inputSchema: {
        pack: z.string().optional().describe('只看这个算子包，例如 gap'),
        category: z.string().optional().describe('分类前缀，例如 滤波 或 gap'),
        query: z.string().optional().describe('在 id / label / keywords / doc 上做子串匹配'),
      },
    },
    async (args) => {
      try {
        const bundle = await http.manifest();
        const rows = bundle.operators
          .filter((op) => (args.pack ? op.pack === args.pack : true))
          .filter((op) => (args.category ? (op.category ?? '').startsWith(args.category) : true))
          .filter((op) =>
            args.query
              ? matches(args.query, [op.id, op.label, op.doc, ...(op.keywords ?? [])])
              : true,
          )
          .map((op) => {
            const row: Record<string, unknown> = {
              id: op.id,
              label: op.label,
              category: op.category,
              doc: firstSentence(op.doc),
            };
            if (op.pack) row['pack'] = op.pack;
            return row;
          });
        return ok({ count: rows.length, total: bundle.operators.length, operators: rows });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'get_operator',
    {
      title: '看一个算子',
      description: '算子的全量描述（端口、参数、doc）。找不到时给最接近的几个 id。',
      inputSchema: { id: z.string().describe('算子 id，例如 gap.notch_width') },
    },
    async (args) => {
      try {
        const bundle = await http.manifest();
        const op =
          bundle.operators.find((o) => o.id === args.id) ??
          bundle.operators.find((o) => (o.aliases ?? []).includes(args.id));
        if (!op) {
          return bad(`没有算子 ${args.id}`, {
            nearest: nearest(
              args.id,
              bundle.operators.map((o) => o.id),
              3,
            ),
          });
        }
        return ok(op);
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'list_port_types',
    {
      title: '列出端口类型',
      description:
        '端口类型表：名字、颜色、可隐式转换到哪些类型、一句说明；另附 bundles —— ' +
        '端口类型 Bundle<kind> 的字段表（取字段时写 <port>.<field>）。',
      inputSchema: {},
    },
    async () => {
      try {
        const bundle = await http.manifest();
        return ok({ types: bundle.types, bundles: bundle.bundles ?? [] });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'validate_graph',
    {
      title: '校验图',
      description: '图合法时返回空数组，否则原样返回诊断。跑之前先校验。',
      inputSchema: graphInput,
    },
    async (args) => {
      try {
        const g = resolveGraph(args);
        let params = args.graphParams ?? {};
        if (args.recipe) {
          const checked = await recipeParams(config, g, args.graphPath, args.recipe);
          if ('error' in checked) return checked.error;
          params = { ...checked.row.params, ...params };
        }
        const diagnostics = await http.validate({ doc: g.doc, graphPath: g.graphPath, params });
        return ok({ diagnostics, ok: Array.isArray(diagnostics) && diagnostics.length === 0 });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'plan_graph',
    {
      title: '编译计划',
      description: '每个节点的 cacheKey、缓存命中、层级。校验没过时返回的是诊断数组。',
      inputSchema: {
        ...graphInput,
        targets: z.array(z.string()).optional().describe('只编译到这些节点的上游闭包'),
      },
    },
    async (args) => {
      try {
        const g = resolveGraph(args);
        let params = args.graphParams ?? {};
        if (args.recipe) {
          const checked = await recipeParams(config, g, args.graphPath, args.recipe);
          if ('error' in checked) return checked.error;
          params = { ...checked.row.params, ...params };
        }
        const plan = await http.plan({
          doc: g.doc,
          graphPath: g.graphPath,
          targets: args.targets ?? null,
          params,
        });
        return ok({ plan });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'run_graph',
    {
      title: '跑一次图',
      description:
        '跑完整张图并等 run_finished，返回 core 产出的 run summary（ADR-0022）。' +
        '先看 status：ok / degraded（有节点坏了但每一维都拿到了）/ failed。' +
        '再看 outputs：每一维三态 value / inactive（本来就没有）/ failed（本该有、崩了，带 from）。' +
        'decisions 是全图每一个 fallback 选了哪一路。' +
        '给了 recipe 就按那个配方跑（与 lyflow run --recipe 同一个结果），返回里多一个 recipe。' +
        '不要自己从 nodes 重建成败判定 —— 那正是这个工具存在的理由。' +
        '返回 snapshotId；看图用 view_outputs，统计用 summarize_output。',
      inputSchema: {
        ...graphInput,
        capture: captureSchema
          .optional()
          .describe('保存当次运行可视输出，默认 all；metrics 不保留点云/图像'),
        targets: z.array(z.string()).optional().describe('只跑到这些节点'),
        set: z
          .record(z.unknown())
          .optional()
          .describe('发送前改节点参数，键是 "<节点>.<参数>"，语义与 CLI --set 相同'),
        recipe: RECIPE_FIELD,
        force: z
          .array(z.string())
          .optional()
          .describe('这些节点跳过缓存重新计算，适合核对实际耗时'),
        isolate: z
          .array(z.string())
          .optional()
          .describe('仅执行这些节点；上游需要已有当前参数的缓存'),
        detail: z
          .enum(['full', 'compact'])
          .optional()
          .describe('默认 full 保持兼容；compact 裁数组并保存完整结果 artifact'),
        mode: z.enum(['full', 'preview']).optional().describe('preview 下源算子先抽稀'),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`等 run_finished 的上限，默认 ${DEFAULT_RUN_TIMEOUT_MS}`),
      },
    },
    async (args, extra) => {
      let graph;
      try {
        graph = resolveGraph(args);
      } catch (e) {
        return failed(e);
      }
      // 配方（param-recipe P4.2）：失配先拦，取值经信封的 params 交给后端（K3：core 不知道配方）
      let recipe: RecipeRow | null = null;
      if (args.recipe) {
        const checked = await recipeParams(config, graph, args.graphPath, args.recipe);
        if ('error' in checked) return checked.error;
        recipe = checked.row;
      }
      const recipeInfo = recipe
        ? {
            recipe: {
              name: recipe.name,
              file: recipe.file,
              values: recipe.values,
              ...(recipe.items.length > 0 ? { warnings: recipeItems(recipe) } : {}),
            },
          }
        : {};
      try {
        const result = await http.runAndWait(
          {
            doc: graph.doc,
            capture: args.capture ?? { policy: 'all' },
            graphPath: graph.graphPath,
            targets: args.targets ?? null,
            mode: args.mode ?? 'full',
            previewMaxPoints: null,
            previewBudgetMs: null,
            sceneId: null,
            params: { ...recipe?.params, ...args.graphParams },
            force: args.force ?? null,
            isolate: args.isolate ?? null,
          },
          args.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
          extra.signal,
        );
        let snapshotInfo: Record<string, unknown> = { snapshotId: null, snapshotStatus: 'pending' };
        if (!result.cancelled && !result.timedOut) {
          try {
            const saved = await http.getJson<{ snapshotId: string }>(
              `/lyflow/runs/${encodeURIComponent(result.runId)}/snapshot`,
            );
            if (saved.snapshotId !== result.runId) throw new Error('Snapshot identity mismatch');
            snapshotInfo = {
              snapshotId: saved.snapshotId,
              snapshotStatus: 'ready',
              visualization: {
                tool: 'view_outputs',
                snapshotId: saved.snapshotId,
                requiresExplicitFrame: true,
              },
            };
          } catch (e) {
            snapshotInfo = {
              snapshotId: null,
              snapshotStatus: 'unavailable',
              snapshotError: e instanceof Error ? e.message : String(e),
            };
          }
        }
        const events = summarizeRun(result.events);
        const summary = coreSummary(result.events);
        if (summary) {
          return ok({
            runId: result.runId,
            ...snapshotInfo,
            ...(result.cancellation ? { cancellation: result.cancellation } : {}),
            // 三态来自 core（H2）。超时是 MCP 这一侧的事，core 那边还没收尾。
            status: result.cancelled ? 'cancelled' : result.timedOut ? 'timeout' : summary.status,
            executionStatus: summary.status,
            assessments: Object.fromEntries(
              Object.entries(summary.outputs).map(([name, output]) => [
                name,
                assessment(output.value),
              ]),
            ),
            // run_finished 的 ok/error/cancelled。与 status 不是一回事，
            // 两个都留着，宿主想对照「为什么 ok 却 degraded」时有得看。
            runStatus: events.status,
            durationMs: summary.durationMs ?? events.durationMs,
            outputs:
              args.detail === 'compact' ? projectValue(summary.outputs).value : summary.outputs,
            ...(args.detail === 'compact' ? { artifact: artifacts.put(summary) } : {}),
            nodes: summary.nodes,
            decisions: summary.decisions,
            contractViolations: summary.contractViolations,
            diagnostics: events.diagnostics,
            ...recipeInfo,
          });
        }
        // 没有 summary（超时、被取消，或宿主在交给 core 之前就拒绝了这次运行）：给事件流里的状态、诊断和已产出的输出。
        let outputs: unknown = {};
        try {
          outputs = summarizeOutputs(await http.runOutputs(result.runId));
        } catch {
          outputs = {};
        }
        return ok({
          runId: result.runId,
          ...snapshotInfo,
          ...(result.cancellation ? { cancellation: result.cancellation } : {}),
          status: result.cancelled ? 'cancelled' : result.timedOut ? 'timeout' : events.status,
          runStatus: events.status,
          durationMs: events.durationMs,
          outputs,
          nodes: events.nodes,
          diagnostics: events.diagnostics,
          ...recipeInfo,
        });
      } catch (e) {
        if (e instanceof HttpError && e.status === 400) {
          const diagnostics = parseDiagnostics(e.body) ?? parseDiagnostics(e.message);
          return ok({
            runId: null,
            status: 'invalid',
            runStatus: 'invalid',
            durationMs: null,
            outputs: {},
            nodes: {},
            decisions: {},
            contractViolations: [],
            diagnostics: diagnostics ?? [{ message: e.message }],
            ...recipeInfo,
          });
        }
        return failed(e);
      }
    },
  );

  server.registerTool(
    'get_node_outputs',
    {
      title: '看一个节点的输出端口',
      description: '某次运行里该节点每个输出端口的类型、元素数、字节数与非点云的值。',
      inputSchema: {
        runId: z.string(),
        nodeId: z.string(),
      },
    },
    async (args) => {
      try {
        try {
          const snapshot = await http.getJson<{
            snapshotId: string;
            outputs: Record<string, unknown>[];
          }>(`/lyflow/snapshots/${encodeURIComponent(args.runId)}`);
          return ok({
            snapshotId: snapshot.snapshotId,
            outputs: snapshot.outputs
              .filter((o) => o['nodeId'] === args.nodeId)
              .map((o) => ({ ...o, visualization: visualizationCapability(o) })),
          });
        } catch (e) {
          if (!(e instanceof HttpError) || e.status !== 404) throw e;
          const outputs = await http.nodeOutputs(args.runId, args.nodeId);
          return ok({
            snapshotId: null,
            outputs: outputs.map((o) => ({
              ...o,
              visualization: {
                ...visualizationCapability({ ...o }),
                missing: 'snapshot_unavailable',
              },
            })),
          });
        }
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'summarize_output',
    {
      title: '把一个输出压成统计量',
      description:
        '点云给点数、包围盒、每通道 min/max/mean 与前几个点；张量给形状、统计量与前几个值；' +
        '下标给个数、指向哪片云与前几个下标；图像给尺寸、通道、位深与逐通道 min/max/mean；' +
        'Record/Bundle 可选字段、分页并给全量分布与 artifact。统计在 MCP 进程里算，不搬点云给调用方。',
      inputSchema: {
        runId: z.string(),
        nodeId: z.string(),
        port: z.string(),
        maxPoints: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(`取点云时的抽稀上限，0 表示不抽稀，默认 ${DEFAULT_MAX_POINTS}`),
        head: z.number().int().nonnegative().optional().describe(`前几个值，默认 ${DEFAULT_HEAD}`),
        fields: z.array(z.string()).optional().describe('Record/Bundle 选择字段，data 可省略'),
        offset: z.number().int().nonnegative().optional(),
        limit: z
          .number()
          .int()
          .min(0)
          .max(100)
          .optional()
          .describe('复杂值每个数组的分页大小，默认 8'),
      },
    },
    async (args) => {
      try {
        const infos = await http.nodeOutputs(args.runId, args.nodeId);
        const info = infos.find((o) => o.port === args.port);
        if (!info) {
          return bad(`节点 ${args.nodeId} 上没有输出端口 ${args.port}`, {
            ports: infos.map((o) => o.port),
          });
        }
        const head = args.head ?? DEFAULT_HEAD;
        const base = {
          runId: args.runId,
          nodeId: args.nodeId,
          port: args.port,
          type: info.type,
          elementCount: info.elementCount ?? null,
        };
        if (info.type === 'PointCloud') {
          const maxPoints = args.maxPoints ?? DEFAULT_MAX_POINTS;
          const buffer = await http.cloud(args.runId, args.nodeId, args.port, maxPoints);
          const summary = summarizeCloud(decodeCloud(buffer), head);
          return ok({ ...base, maxPoints, ...summary });
        }
        if ((info.type === 'Tensor' || info.type === 'Indices') && head > 0) {
          return ok({ ...base, ...(await sliceSummary(http, args, info, head)) });
        }
        if (info.type === 'Record' || info.type.startsWith('Bundle<')) {
          return ok({
            ...base,
            kind: 'value',
            ...projectValue(info.value, args as Projection),
            assessment: assessment(info.value),
            artifact: artifacts.put(info.value),
          });
        }
        return ok({ ...base, ...nonCloudSummary(info) });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'view_output_image',
    {
      title: '把一张图像输出拿来看',
      description:
        '返回一张缩小的 PNG（MCP 的 image 内容）和一段元信息，让调用方真的看见中间结果：' +
        '二值化分得对不对、框落在哪里、推理的掩膜长什么样。' +
        'u16 / f32 按这张图的有限值范围拉伸到 8 位（元信息里写明范围）。只收 Image 端口；' +
        '张量先在图里接 tensor.to_image。',
      inputSchema: {
        runId: z.string(),
        nodeId: z.string(),
        port: z.string(),
        overlays: z
          .array(z.object({ nodeId: z.string(), port: z.string() }))
          .max(16)
          .optional()
          .describe('本次 run 的 overlay2d 输出，画在原图像素坐标中'),
        roi: z
          .tuple([
            z.number().nonnegative(),
            z.number().nonnegative(),
            z.number().positive(),
            z.number().positive(),
          ])
          .optional()
          .describe('原图 [x,y,width,height]；返回 origin/pixelScale 供坐标换算'),
        maxEdge: z
          .number()
          .int()
          .min(16)
          .max(4096)
          .optional()
          .describe(`PNG 的长边上限（像素），默认 ${DEFAULT_IMAGE_EDGE}`),
      },
    },
    async (args) => {
      try {
        const infos = await http.nodeOutputs(args.runId, args.nodeId);
        const info = infos.find((o) => o.port === args.port);
        if (!info) {
          return bad(`节点 ${args.nodeId} 上没有输出端口 ${args.port}`, {
            ports: infos.map((o) => o.port),
          });
        }
        if (info.type !== 'Image') {
          return bad(`端口 ${args.port} 是 ${info.type}，不是 Image`, {
            hint: info.type === 'Tensor' ? '在图里接 tensor.to_image 再看' : undefined,
          });
        }
        const maxEdge = args.maxEdge ?? DEFAULT_IMAGE_EDGE;
        const fullW = Number(info.value?.width ?? 0);
        const fullH = Number(info.value?.height ?? 0);
        const level = args.roi ? 0 : levelToFit(fullW, fullH, maxEdge);
        // 按段取齐：服务端按 16 MB 收行数；HTTP 桩只给 level 0（帧头照实写）
        const { first, values } = await fetchImage(
          (lv, row) => http.image(args.runId, args.nodeId, args.port, lv, row, 0),
          level,
        );
        const sourceScale =
          typeof info.value?.scale === 'number' && info.value.scale > 1 ? info.value.scale : 1;
        const inputScale: [number, number] = [
          2 ** first.level * sourceScale,
          2 ** first.level * sourceScale,
        ];
        let x0 = 0,
          y0 = 0,
          width = first.width,
          height = first.height;
        if (args.roi) {
          x0 = Math.floor(args.roi[0] / inputScale[0]);
          y0 = Math.floor(args.roi[1] / inputScale[1]);
          width = Math.min(
            first.width - x0,
            Math.ceil((args.roi[0] + args.roi[2]) / inputScale[0]) - x0,
          );
          height = Math.min(
            first.height - y0,
            Math.ceil((args.roi[1] + args.roi[3]) / inputScale[1]) - y0,
          );
          if (width <= 0 || height <= 0) return bad('ROI 不在图像范围内');
        }
        const crop = new Float64Array(width * height * first.channels);
        for (let y = 0; y < height; y += 1)
          crop.set(
            values.subarray(
              ((y + y0) * first.width + x0) * first.channels,
              ((y + y0) * first.width + x0 + width) * first.channels,
            ),
            y * width * first.channels,
          );
        let pic = toPicture(width, height, first.channels, first.depth, crop, maxEdge);
        const step = Math.max(1, Math.ceil(Math.max(width, height) / maxEdge));
        const origin: [number, number] = [x0 * inputScale[0], y0 * inputScale[1]];
        const pixelScale: [number, number] = [step * inputScale[0], step * inputScale[1]];
        const overlays: unknown[] = [];
        for (const ref of args.overlays ?? []) {
          const output = (await http.nodeOutputs(args.runId, ref.nodeId)).find(
            (o) => o.port === ref.port,
          );
          if (!output) return bad(`没有叠画输出 ${ref.nodeId}:${ref.port}`);
          overlays.push(output.value);
        }
        const drawn = drawOverlays(pic, overlays, origin, pixelScale);
        if (overlays.length) pic = drawn.picture;
        // 预览运行（mode: "preview"）里源头缩小过的图（ADR-0028）：size 报原图尺寸，坐标才与参数、几何同一套
        const scale =
          typeof info.value?.scale === 'number' && info.value.scale > 1 ? info.value.scale : 1;
        const meta = {
          runId: args.runId,
          nodeId: args.nodeId,
          port: args.port,
          size: [first.fullWidth * scale, first.fullHeight * scale],
          ...(scale > 1 ? { previewScale: scale } : {}),
          channels: first.channels,
          depth: first.depth === 1 ? 'u8' : first.depth === 2 ? 'u16' : 'f32',
          shown: [pic.width, pic.height],
          range: pic.range,
          origin,
          pixelScale,
          overlayItems: drawn.itemCount,
          labels: drawn.labels,
          note: '坐标：左上角原点、y 向下；原图像素 = origin + PNG 像素 × pixelScale。缩放仅用于展示。编号文字见 labels。',
        };
        return {
          content: [
            { type: 'image', data: encodePng(pic).toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(meta) },
          ],
        };
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'eval',
    {
      title: '样本集 × 参数组 → 指标 → 统计',
      description:
        '起本地 lyflow eval。只回统计与失败清单，逐行的 eval_row 落盘给路径。' +
        '读 summary 先看 ok/n 与 failCodes，再看 std。' +
        '失败清单每项带那次运行的 summaryStatus 与 outputs 三态（ADR-0022），' +
        '分得清「这一维本来就没有」和「本该有、崩了」。' +
        '样本集可以给 samplesPath，也可以用 samplesDir + bindPair + pattern 让它自己配对与打 tag。',
      inputSchema: {
        graphPath: z.string().describe('图文件路径，CLI 直接读它'),
        ...cliSamples,
        params: z
          .array(z.record(z.unknown()))
          .optional()
          .describe('显式参数组列表，例如 [{"n_fit.distThresh":0.1}]'),
        graphParams: graphInput.graphParams,
        samples: z
          .array(sampleSchema)
          .optional()
          .describe('带 graphParams/truth/tags 的样本；与 samplesPath/Glob/Dir 二选一'),
        capture: captureSchema
          .optional()
          .describe('保存评估每次运行的实际输出，默认 all；view_evaluation 按需生成缩略图'),
        split: splitSchema.optional().describe('按工件或批次固定分组，保持多帧同组'),
        partition: z.enum(['all', 'train', 'validation', 'holdout']).optional(),
        cachePolicy: z
          .enum(['cold', 'warm'])
          .optional()
          .describe('默认 cold：跳过执行缓存，测算法时延；warm 是复用场景'),
        timeoutMs: z.number().int().min(100).max(3600000).optional(),
        maxRuns: z.number().int().positive().max(100000).optional(),
        param: z.array(z.string()).optional().describe('轴展开，<节点>.<参数>=<起>:<止>:<档数>'),
        metric: z.array(z.string()).min(1).describe('值路径，例如 outputs.gap'),
        holdout: z.string().optional().describe('<tag>=<value>，带这个标签的样本进 holdout 组'),
        groupBy: z.string().optional().describe('按这个标签键分组报数'),
        csv: z.string().optional().describe('把逐行结果也写一份 CSV 到这个路径，返回里带 csvPath'),
        compact: z
          .boolean()
          .optional()
          .describe(
            '默认 true：每个组压成一行 {paramSet,params,metric,group,n,ok,failCodes?,mean,std}；false 回原样 eval_summary',
          ),
        failuresLimit: failuresLimitField,
        baseDir: z.string().optional(),
        set: z.array(z.string()).optional().describe('<节点>.<参数>=<json>，与 CLI --set 相同'),
        recipe: z
          .string()
          .optional()
          .describe(
            '配方文件路径，作用于所有样本；叠加顺序 基础 → 配方 → params 里的参数组 → param。失配 ①–③ 时退出码 4',
          ),
        noCache: z.boolean().optional(),
        jobs: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            '同时跑几次（CLI --jobs，默认 1）。行的顺序与内容不变，只是更快；内存大约是 jobs 倍',
          ),
        summary: z
          .boolean()
          .optional()
          .describe(
            '默认 false：每行 eval_row 带一份 run summary（ADR-0022）。体积是逐行的，' +
              '一维 bundle 就 6 KB，51 帧 × 8 组参数 2.5 MB —— 要逐样本的三态判定时才打开',
          ),
      },
    },
    async (args, extra) => {
      if (!config.cli) return bad(CLI_MISSING);
      try {
        const id = await evaluations.prepare(args, extra.signal);
        const state = await evaluations.execute(id, extra.signal, rowProgress(extra, 'eval_row'));
        const report = await evaluations.describe(id, {
          failuresOnly: true,
          limit: args.failuresLimit ?? MAX_FAILURES,
        });
        const raw = report['summaries'] as Record<string, unknown>[];
        return ok({
          ...report,
          exitCode: state.exitCode,
          timedOut: state.status === 'timeout',
          cancelled: state.status === 'cancelled',
          argv: state.argv,
          compact: args.compact ?? true,
          summaries: (args.compact ?? true) ? compactSummaries(raw) : raw,
          rowsPath: path.join(evaluations.dir(id), 'rows.jsonl'),
          failureCount: report['total'],
          failures: report['rows'],
          ...(args.csv ? { csvPath: args.csv } : {}),
          failuresTruncated: report['truncated'],
          stderrTail: stderrTail(state.stderr ?? ''),
          evaluationId: id,
        });
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    'perturb',
    {
      title: '合成位移测灵敏度',
      description:
        '起本地 lyflow perturb：在某个端口后插 edit.translate_region，对位移做轴扫描，' +
        '报 d(指标)/d(位移)。std 小不等于测对了缝 —— 调参之前先跑这个。' +
        '逐样本的 perturb_sample 全量落盘在 samplesPath，诊断「哪几帧不响应」要读它。' +
        '扰动要插在被 camera 参数选中的那一路相机之后；camera=both 时两路各跑一次。',
      inputSchema: {
        graphPath: z.string(),
        after: z.string().describe('<节点>:<端口>，在它后面插扰动算子'),
        region: z
          .record(z.unknown())
          .describe(
            '几何选区，{"kind":"halfspace","point":[..],"normal":[..]} 或 kind=box；point / min / max 都是米。' +
              'halfspace 可加 pointFrom:{x:{path,scale,offset}} 让刀口逐帧跟着锚点（先在未扰动的图上读值，' +
              '刀口分量 = 值×scale+offset；毫米的锚点 scale 给 0.001）；取不到锚点的样本判失败',
          ),
        axis: z.string().describe('<x|y|z>=<起>:<止>:<档数>，单位是米；要跨过 0 才抓得到 signFold'),
        ...cliSamples,
        metric: z.array(z.string()).min(1),
        expect: z
          .number()
          .optional()
          .describe('期望斜率。点云是米、Measurement 是毫米，所以常写 1000'),
        tolerance: z.number().optional(),
        csv: z.string().optional().describe('把逐行结果也写一份 CSV 到这个路径，返回里带 csvPath'),
        failuresLimit: failuresLimitField,
        baseDir: z.string().optional(),
        set: z.array(z.string()).optional(),
        noCache: z.boolean().optional(),
        jobs: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            '同时跑几次（CLI --jobs，默认 1）。行的顺序与内容不变，只是更快；内存大约是 jobs 倍',
          ),
      },
    },
    async (args, extra) => {
      if (!config.cli) return bad(CLI_MISSING);
      let dir: string;
      let argv: string[];
      try {
        dir = workRun(config, 'perturb');
        argv = perturbArgv(args);
      } catch (e) {
        return failed(e);
      }

      const rowsPath = path.join(dir, 'rows.jsonl');
      const result = await runCli(config, argv, {
        signal: extra.signal,
        outputPath: rowsPath,
        retainRows: false,
        onLine: rowProgress(extra, 'perturb_row'),
      });

      const summaries = result.lines
        .filter((l) => l.value['kind'] === 'perturb_summary')
        .map((l) => l.value);
      const samples = result.lines.filter((l) => l.value['kind'] === 'perturb_sample');
      const samplesPath = path.join(dir, 'samples.jsonl');
      writeLines(samplesPath, samples);
      const failures = samples.filter((l) => l.value['pass'] === false).map((l) => l.value);
      const shown = limited(failures, args.failuresLimit ?? MAX_FAILURES);

      return ok({
        exitCode: result.code,
        timedOut: result.timedOut,
        ...(result.cancelled ? { cancelled: true } : {}),
        argv,
        summaries,
        sampleCount: samples.length,
        samplesPath,
        rowsPath,
        ...(args.csv ? { csvPath: args.csv } : {}),
        failureCount: failures.length,
        failures: shown.shown,
        failuresTruncated: shown.truncated,
        stderrTail: stderrTail(result.stderr),
        ...(result.code === 4 || result.spawnError !== null ? { stderr: result.stderr } : {}),
      });
    },
  );

  server.registerTool(
    'diff_graphs',
    {
      title: '比两张图',
      description: 'lyflow diff --json 的原样输出：加了哪些节点、删了哪些、参数改了什么。',
      inputSchema: { a: z.string(), b: z.string() },
    },
    async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      const result = await runCli(config, ['diff', args.a, args.b, '--json'], {
        timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, 120000),
      });
      const last = result.lines.length > 0 ? result.lines[result.lines.length - 1] : undefined;
      if (!last) {
        return bad(`lyflow diff 没有输出（退出码 ${result.code}）`, { stderr: result.stderr });
      }
      return ok({ exitCode: result.code, diff: last.value });
    },
  );

  server.registerTool(
    'get_params',
    {
      title: '看一张图现在生效的参数',
      description:
        '起本地 lyflow params：每节点每参数一行 { node, op, param, value, source, unit?, min?, max? }。' +
        'GraphDoc 是稀疏存储（只存改过的键），所以「现在跑的到底是什么值」要拿 manifest 的默认值去 join —— ' +
        '这个工具把 join 做好了，而且是 core 做的（合并默认值、类型规整、参数迁移都在那一层）。' +
        'source 四种：default（图里没写）/ explicit（图里写了）/ bound（子图提升参数灌进来的）/ ' +
        'graph（顶层图参数灌进来的，另带 graphParam）。' +
        'set 先应用再解析，所以「这组 set 之后生效值是什么」一次调用就能问；给 recipe 就是「按这个配方跑时的值」。' +
        '只想看改过的就用 only:"explicit"。',
      inputSchema: {
        graphPath: z.string().describe('图文件路径，CLI 直接读它'),
        node: z
          .array(z.string())
          .optional()
          .describe('只看这些节点；子图展开后的内部节点也认「父/子」的整段前缀'),
        only: z
          .enum(['explicit', 'default', 'bound', 'graph'])
          .optional()
          .describe('只要这一种来源的行'),
        set: z.array(z.string()).optional().describe('<节点>.<参数>=<json>，与 CLI --set 相同'),
        recipe: RECIPE_FIELD,
        baseDir: z.string().optional(),
        graphParams: graphInput.graphParams,
      },
    },
    async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      const argv = paramsArgv(args);
      const result = await runCli(config, argv, {
        timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, 120000),
      });
      // 退出码 4 = 未知节点 / 未知参数 / 配方失配（用法错），与「图本身不合法」的 1 分开。
      if (result.code !== 0) {
        const diagnostics: unknown[] = [];
        for (const text of result.skipped) {
          if (text[0] !== '[') continue;
          try {
            const parsed: unknown = JSON.parse(text);
            if (Array.isArray(parsed)) diagnostics.push(...parsed);
          } catch {
            /* 不是 JSON 就当它是给人看的一行 */
          }
        }
        return bad(`lyflow params 退出码 ${result.code}`, {
          exitCode: result.code,
          argv,
          diagnostics,
          stderr: result.stderr,
        });
      }
      const params = result.lines.map((l) => l.value);
      return ok({
        exitCode: result.code,
        argv,
        count: params.length,
        params,
        stderrTail: stderrTail(result.stderr),
      });
    },
  );

  server.registerTool(
    'list_recipes',
    {
      title: '列出图旁的配方',
      description:
        '起本地 lyflow recipes：图文件旁 <图名>.recipes/ 目录里的每个配方 —— 名字、存了几个值、' +
        '失配摘要与修复建议、哪个是默认配方（index.json）。失配四类：extra 多出 / type 类型不符 / range 越界 ' +
        '三类阻止运行（runnable:false），spec 规格变了只提示。此工具只读；export_candidate 可导出已评估配方。' +
        '按某个配方跑：把它的 file 交给 run_graph / get_params 的 recipe。',
      inputSchema: {
        graphPath: z.string().describe('图文件路径，CLI 直接读它；配方目录按它的文件名找'),
      },
    },
    async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      const argv = recipesArgv(args.graphPath);
      const result = await runCli(config, argv, {
        timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, 120000),
      });
      const dir = result.lines.find((l) => l.value['kind'] === 'recipe_dir')?.value;
      if (result.code !== 0 || !dir) {
        return bad(`lyflow recipes 退出码 ${result.code}`, {
          exitCode: result.code,
          argv,
          stderr: result.stderr,
        });
      }
      const recipes = result.lines
        .filter((l) => l.value['kind'] === 'recipe')
        .map((l) => {
          const row = l.value as unknown as RecipeRow;
          const mismatches: Record<string, number> = { extra: 0, type: 0, range: 0, spec: 0 };
          for (const m of row.items) mismatches[m.kind] = (mismatches[m.kind] ?? 0) + 1;
          return {
            name: row.name,
            file: row.file,
            default: row.default,
            values: row.values,
            runnable: row.blocking === 0,
            blocking: row.blocking,
            mismatches,
            items: recipeItems(row),
            ...(row.note ? { note: row.note } : {}),
          };
        });
      return ok({
        exitCode: result.code,
        dir: dir['dir'],
        exists: dir['exists'],
        default: dir['default'],
        count: recipes.length,
        recipes,
        problems: dir['problems'],
        graphId: dir['graphId'],
        specDigest: dir['specDigest'],
      });
    },
  );

  server.registerTool(
    'list_metrics',
    {
      title: '列出能写的指标路径',
      description:
        '起本地 lyflow eval --list-metrics：用第一个样本把图跑一次，列出能交给 eval / perturb 的 metric 的' +
        '全部标量路径（outputs.* / nodes.<节点>.* / run.durationMs）。路径只有跑过才知道，所以它会真的跑一次。' +
        '样本集入参与 eval 相同；不给样本集就按图本身跑。',
      inputSchema: {
        graphPath: z.string().describe('图文件路径，CLI 直接读它'),
        ...cliSamples,
        set: z.array(z.string()).optional().describe('<节点>.<参数>=<json>，作用于这次运行'),
        recipe: RECIPE_FIELD,
        baseDir: z.string().optional(),
        graphParams: graphInput.graphParams,
      },
    },
    async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      let argv: string[];
      try {
        argv = listMetricsArgv(args);
      } catch (e) {
        return failed(e);
      }
      const result = await runCli(config, argv);
      const row = result.lines.find((l) => l.value['kind'] === 'metric_paths')?.value;
      if (result.code !== 0 || !row) {
        // 第一次运行没成功（校验不过 / 执行失败）时 CLI 在 stderr 说了是哪种
        return bad(`lyflow eval --list-metrics 退出码 ${result.code}`, {
          exitCode: result.code,
          argv,
          stderrTail: stderrTail(result.stderr),
        });
      }
      const paths = (row['paths'] as string[] | undefined) ?? [];
      return ok({ exitCode: result.code, sample: row['sample'], count: paths.length, paths });
    },
  );

  server.registerTool(
    'patch_graph',
    {
      title: '改图结构',
      description:
        '起本地 lyflow patch：删节点、加节点、改接线、加边、改参数，顺序定死 remove → add → rewire → connect → set。' +
        '**dryRun 默认 true**，先看 diff 再写。幂等：删不存在的 id、没有出边的 rewire、已经在的边、同值的 set 都是 no-op，' +
        '所以同一条调用跑两遍第二遍 diff 为空。每步过形状校验、最后过 validate，任一步不过整体不写。',
      inputSchema: {
        graphPath: z.string().describe('图文件路径，CLI 直接读它；不给 out 时就地覆写的也是它'),
        removeNode: z
          .array(z.string())
          .optional()
          .describe('节点 id 或 glob（只对 id），例如 b_*；删节点连带它的所有边'),
        addNode: z
          .array(z.record(z.unknown()))
          .optional()
          .describe(
            '节点对象 {"id","op","params"?,"ui"?,"opVersion"?,"bypass"?}；id 撞了报错，没给 ui 就放在右下角空白处',
          ),
        rewire: z
          .array(z.string())
          .optional()
          .describe('<节点>:<端口>=<节点>:<端口>，所有从左端口出发的边改为从右端口出发'),
        connect: z
          .array(z.string())
          .optional()
          .describe(
            '<节点>:<输出>=<节点>:<输入>，加一条边；排在 addNode 之后，新加的节点当场能连。' +
              '目标输入已经有边时报错（换源用 rewire）',
          ),
        set: z.array(z.string()).optional().describe('<节点>.<参数>=<json>，与 CLI --set 相同'),
        dryRun: z.boolean().optional().describe('默认 true：只算差异不写文件'),
        graphParams: graphInput.graphParams,
        recipe: RECIPE_FIELD,
        out: z.string().optional().describe('写到别的路径（要配 dryRun:false）；不给就原地覆写'),
        baseDir: z.string().optional(),
      },
    },
    async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      let argv: string[];
      try {
        argv = patchArgv(args);
      } catch (e) {
        return failed(e);
      }
      const result = await runCli(config, argv, {
        timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, 120000),
      });
      const patch = result.lines.find((l) => l.value['kind'] === 'patch_result');
      if (!patch) {
        // 不过校验时 stdout 上是一行诊断**数组**，它比退出码有用；
        // parseJsonLines 只收对象，所以数组在 skipped 里。
        const diagnostics: unknown[] = [];
        for (const text of result.skipped) {
          if (text[0] !== '[') continue;
          try {
            const parsed: unknown = JSON.parse(text);
            if (Array.isArray(parsed)) diagnostics.push(...parsed);
          } catch {
            /* 不是 JSON 就当它是给人看的一行 */
          }
        }
        return bad(`lyflow patch 没有写出 patch_result（退出码 ${result.code}）`, {
          exitCode: result.code,
          argv,
          diagnostics,
          stderr: result.stderr,
        });
      }
      return ok({
        exitCode: result.code,
        argv,
        ...patch.value,
        stderrTail: stderrTail(result.stderr),
      });
    },
  );
}

const CLI_MISSING =
  '没有配置 LYFLOW_CLI。eval / perturb / diff_graphs / patch_graph / get_params / list_recipes / list_metrics ' +
  '（以及带 recipe 的 run_graph）起的是本地 ' +
  'lyflow 可执行文件，把它的路径放进 MCP 服务的环境变量 LYFLOW_CLI 再试。';

/** 张量 / 下标再取前 `head` 个值（HTTP 契约的 tensors / indices 端点，ADR-0019）。
 *  后端没实现这两个端点时（参考桩服务器返回 501）退回只给元数据，并说明为什么没有 head。 */
async function sliceSummary(
  http: LyFlowHttp,
  args: { runId: string; nodeId: string; port: string },
  info: OutputInfo,
  head: number,
): Promise<Record<string, unknown>> {
  const meta = nonCloudSummary(info);
  try {
    if (info.type === 'Tensor') {
      const t = decodeTensor(await http.slice('tensors', args.runId, args.nodeId, args.port, head));
      return { ...meta, shape: t.shape, count: t.total, head: t.values };
    }
    const x = decodeIndices(await http.slice('indices', args.runId, args.nodeId, args.port, head));
    return { ...meta, count: x.total, sourceCloudId: x.sourceCloudId, head: x.values };
  } catch (e) {
    return { ...meta, headUnavailable: e instanceof Error ? e.message : String(e) };
  }
}

function nonCloudSummary(info: OutputInfo): Record<string, unknown> {
  const value = info.value;
  if (info.type === 'Tensor') {
    return {
      kind: 'tensor',
      shape: value?.shape ?? null,
      count: value?.count ?? info.elementCount ?? null,
      min: value?.min ?? null,
      max: value?.max ?? null,
      mean: value?.mean ?? null,
    };
  }
  if (info.type === 'Image') {
    // 像素不搬（走二进制端点），valueJson 里已经有逐通道统计（docs/image-plan.md §5.5）
    return {
      kind: 'image',
      width: value?.width ?? null,
      height: value?.height ?? null,
      channels: value?.channels ?? null,
      depth: value?.depth ?? null,
      min: value?.min ?? null,
      max: value?.max ?? null,
      mean: value?.mean ?? null,
    };
  }
  if (info.type === 'Indices') {
    return {
      kind: 'indices',
      count: info.elementCount ?? null,
    };
  }
  return { kind: 'value', value: value ?? null };
}
