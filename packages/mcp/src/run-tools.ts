import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ArtifactStore, artifactRefSchema } from './artifacts.ts';
import { decodeCloud, decodeIndices, decodeTensor, summarizeCloud } from './cloud.ts';
import type { Config } from './config.ts';
import { resolveGraph } from './graph.ts';
import { HttpError, LyFlowHttp } from './http.ts';
import { encodePng, fetchImage, levelToFit, toPicture } from './image.ts';
import { graphInput, RECIPE_FIELD } from './inputs.ts';
import { drawOverlays } from './overlay.ts';
import { recipeItems, recipeParams, type RecipeRow } from './recipe.ts';
import { coreSummary, parseDiagnostics, summarizeOutputs, summarizeRun } from './run.ts';
import { assessment, projectValue } from './summary.ts';
import { bad, image, input, ok, output, readOnly, tool, writes } from './tool.ts';
import type { OutputInfo } from './types.ts';
import { captureSchema, visualizationCapability } from './visualizations.ts';

const DEFAULT_RUN_TIMEOUT_MS = 300000;
const DEFAULT_MAX_POINTS = 200000;
const DEFAULT_HEAD = 8;
const DEFAULT_IMAGE_EDGE = 768;

export function registerRunTools(
  server: McpServer,
  config: Config,
  http: LyFlowHttp,
  artifacts: ArtifactStore,
): void {
  server.registerTool(
    'validate_graph',
    {
      title: '校验图',
      description: '图合法时返回空数组，否则原样返回诊断。跑之前先校验。',
      inputSchema: input(graphInput),
      outputSchema: output({ diagnostics: z.array(z.unknown()), ok: z.boolean() }),
      annotations: readOnly,
    },
    tool(async (args) => {
      const g = resolveGraph(args);
      let params = args.graphParams ?? {};
      if (args.recipe) {
        const checked = await recipeParams(config, g, args.graphPath, args.recipe);
        if ('error' in checked) return checked.error;
        params = { ...checked.row.params, ...params };
      }
      const diagnostics = await http.validate({ doc: g.doc, graphPath: g.graphPath, params });
      return ok({ diagnostics, ok: Array.isArray(diagnostics) && diagnostics.length === 0 });
    }),
  );

  server.registerTool(
    'plan_graph',
    {
      title: '编译计划',
      description: '每个节点的 cacheKey、缓存命中、层级。校验没过时返回的是诊断数组。',
      inputSchema: input({
        ...graphInput,
        targets: z.array(z.string()).optional().describe('只编译到这些节点的上游闭包'),
      }),
      outputSchema: output({ plan: z.unknown().optional() }),
      annotations: readOnly,
    },
    tool(async (args) => {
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
    }),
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
      inputSchema: input({
        ...graphInput,
        capture: captureSchema
          .optional()
          .describe('保存当次运行可视输出，默认 all；metrics 不保留点云/图像'),
        targets: z.array(z.string()).optional().describe('只跑到这些节点'),
        set: z
          .record(z.string(), z.unknown())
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
      }),
      outputSchema: output({
        runId: z.string().nullable(),
        status: z.string(),
        runStatus: z.string(),
        durationMs: z.number().nullable().optional(),
        outputs: z.unknown().optional(),
        nodes: z.unknown().optional(),
        diagnostics: z.array(z.unknown()),
        snapshotId: z.string().nullable().optional(),
        snapshotStatus: z.enum(['pending', 'ready', 'unavailable']).optional(),
        executionStatus: z.string().optional(),
        assessments: z.record(z.string(), z.unknown()).optional(),
        decisions: z.record(z.string(), z.unknown()).optional(),
        contractViolations: z.array(z.unknown()).optional(),
        artifact: artifactRefSchema.optional(),
        recipe: z.record(z.string(), z.unknown()).optional(),
      }),
      annotations: writes({ destructive: false, idempotent: false }),
    },
    tool(async (args, extra) => {
      const graph = resolveGraph(args);
      // 配方：失配先拦，取值经信封的 params 交给后端（core 不认识配方）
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
            // 三态来自 core。超时是 MCP 这一侧的事，core 那边还没收尾。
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
        throw e;
      }
    }),
  );

  server.registerTool(
    'get_node_outputs',
    {
      title: '看一个节点的输出端口',
      description: '某次运行里该节点每个输出端口的类型、元素数、字节数与非点云的值。',
      inputSchema: input({
        runId: z.string(),
        nodeId: z.string(),
      }),
      outputSchema: output({
        snapshotId: z.string().nullable(),
        outputs: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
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
    }),
  );

  server.registerTool(
    'summarize_output',
    {
      title: '把一个输出压成统计量',
      description:
        '点云给点数、包围盒、每通道 min/max/mean 与前几个点；张量给形状、统计量与前几个值；' +
        '下标给个数、指向哪片云与前几个下标；图像给尺寸、通道、位深与逐通道 min/max/mean；' +
        'Record/Bundle 可选字段、分页并给全量分布与 artifact。统计在 MCP 进程里算，不搬点云给调用方。',
      inputSchema: input({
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
      }),
      outputSchema: output({
        runId: z.string(),
        nodeId: z.string(),
        port: z.string(),
        type: z.string(),
        elementCount: z.number().nullable(),
        kind: z.string(),
        artifact: artifactRefSchema.optional(),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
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
          ...projectValue(info.value, args),
          assessment: assessment(info.value),
          artifact: artifacts.put(info.value),
        });
      }
      return ok({ ...base, ...nonCloudSummary(info) });
    }),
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
      inputSchema: input({
        runId: z.string(),
        nodeId: z.string(),
        port: z.string(),
        overlays: z
          .array(z.strictObject({ nodeId: z.string(), port: z.string() }))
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
      }),
      outputSchema: output({
        runId: z.string(),
        nodeId: z.string(),
        port: z.string(),
        size: z.tuple([z.number(), z.number()]),
        previewScale: z.number().optional(),
        channels: z.number(),
        depth: z.enum(['u8', 'u16', 'f32']),
        shown: z.tuple([z.number(), z.number()]),
        origin: z.tuple([z.number(), z.number()]),
        pixelScale: z.tuple([z.number(), z.number()]),
        overlayItems: z.number(),
        labels: z.array(z.unknown()),
        note: z.string(),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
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
      return image(encodePng(pic), meta);
    }),
  );
}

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
