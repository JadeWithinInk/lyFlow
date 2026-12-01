import fs from 'node:fs';
import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { listMetricsArgv, perturbArgv } from './argv.ts';
import { runCli, stderrTail } from './cli.ts';
import type { Config } from './config.ts';
import type { EvaluationStore } from './evaluations.ts';
import { sampleSchema, splitSchema } from './experiments.ts';
import {
  cliSamples,
  failuresLimitField,
  graphInput,
  MAX_FAILURES,
  RECIPE_FIELD,
} from './inputs.ts';
import {
  bad,
  CLI_MISSING,
  input,
  ok,
  output,
  readOnly,
  rowProgress,
  tool,
  workRun,
  writes,
} from './tool.ts';
import { captureSchema } from './visualizations.ts';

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

export function registerBatchTools(
  server: McpServer,
  config: Config,
  evaluations: EvaluationStore,
): void {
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
      inputSchema: input({
        graphPath: z.string().describe('图文件路径，CLI 直接读它'),
        ...cliSamples,
        params: z
          .array(z.record(z.string(), z.unknown()))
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
      }),
      outputSchema: output({
        evaluationId: z.string(),
        status: z.string(),
        exitCode: z.number().optional(),
        timedOut: z.boolean(),
        cancelled: z.boolean(),
        argv: z.array(z.string()).optional(),
        compact: z.boolean(),
        summaries: z.array(z.record(z.string(), z.unknown())),
        rowsPath: z.string(),
        csvPath: z.string().optional(),
        failureCount: z.number(),
        failures: z.array(z.unknown()),
        failuresTruncated: z.boolean(),
        stderrTail: z.string(),
      }),
      annotations: writes({ destructive: true, idempotent: false }),
    },
    tool(async (args, extra) => {
      if (!config.cli) return bad(CLI_MISSING);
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
    }),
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
      inputSchema: input({
        graphPath: z.string(),
        after: z.string().describe('<节点>:<端口>，在它后面插扰动算子'),
        region: z
          .record(z.string(), z.unknown())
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
      }),
      outputSchema: output({
        exitCode: z.number(),
        timedOut: z.boolean(),
        cancelled: z.boolean().optional(),
        argv: z.array(z.string()),
        summaries: z.array(z.record(z.string(), z.unknown())),
        sampleCount: z.number(),
        samplesPath: z.string(),
        rowsPath: z.string(),
        csvPath: z.string().optional(),
        failureCount: z.number(),
        failures: z.array(z.unknown()),
        failuresTruncated: z.boolean(),
        stderrTail: z.string(),
        stderr: z.string().optional(),
      }),
      annotations: writes({ destructive: true, idempotent: false }),
    },
    tool(async (args, extra) => {
      if (!config.cli) return bad(CLI_MISSING);
      const dir = workRun(config, 'perturb');
      const argv = perturbArgv(args);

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
    }),
  );

  server.registerTool(
    'list_metrics',
    {
      title: '列出能写的指标路径',
      description:
        '起本地 lyflow eval --list-metrics：用第一个样本把图跑一次，列出能交给 eval / perturb 的 metric 的' +
        '全部标量路径（outputs.* / nodes.<节点>.* / run.durationMs）。路径只有跑过才知道，所以它会真的跑一次。' +
        '样本集入参与 eval 相同；不给样本集就按图本身跑。',
      inputSchema: input({
        graphPath: z.string().describe('图文件路径，CLI 直接读它'),
        ...cliSamples,
        set: z.array(z.string()).optional().describe('<节点>.<参数>=<json>，作用于这次运行'),
        recipe: RECIPE_FIELD,
        baseDir: z.string().optional(),
        graphParams: graphInput.graphParams,
      }),
      outputSchema: output({
        exitCode: z.number(),
        sample: z.unknown().optional(),
        count: z.number(),
        paths: z.array(z.string()),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      const argv = listMetricsArgv(args);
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
    }),
  );
}
