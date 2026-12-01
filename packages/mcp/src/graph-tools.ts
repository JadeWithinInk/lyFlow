import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { paramsArgv, patchArgv, recipesArgv } from './argv.ts';
import { DEFAULT_CLI_TIMEOUT_MS, runCli, stderrTail } from './cli.ts';
import type { Config } from './config.ts';
import { graphInput, RECIPE_FIELD } from './inputs.ts';
import { recipeItems, type RecipeRow } from './recipe.ts';
import { bad, CLI_MISSING, input, ok, output, readOnly, tool, writes } from './tool.ts';

export function registerGraphTools(server: McpServer, config: Config): void {
  server.registerTool(
    'diff_graphs',
    {
      title: '比两张图',
      description: 'lyflow diff --json 的原样输出：加了哪些节点、删了哪些、参数改了什么。',
      inputSchema: input({ a: z.string(), b: z.string() }),
      outputSchema: output({ exitCode: z.number(), diff: z.record(z.string(), z.unknown()) }),
      annotations: readOnly,
    },
    tool(async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      const result = await runCli(config, ['diff', args.a, args.b, '--json'], {
        timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, 120000),
      });
      const last = result.lines.length > 0 ? result.lines[result.lines.length - 1] : undefined;
      if (!last) {
        return bad(`lyflow diff 没有输出（退出码 ${result.code}）`, { stderr: result.stderr });
      }
      return ok({ exitCode: result.code, diff: last.value });
    }),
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
      inputSchema: input({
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
      }),
      outputSchema: output({
        exitCode: z.number(),
        argv: z.array(z.string()),
        count: z.number(),
        params: z.array(z.record(z.string(), z.unknown())),
        stderrTail: z.string(),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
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
            if (Array.isArray(parsed)) diagnostics.push(...(parsed as unknown[]));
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
    }),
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
      inputSchema: input({
        graphPath: z.string().describe('图文件路径，CLI 直接读它；配方目录按它的文件名找'),
      }),
      outputSchema: output({
        exitCode: z.number(),
        dir: z.unknown().optional(),
        exists: z.unknown().optional(),
        default: z.unknown().optional(),
        count: z.number(),
        recipes: z.array(z.record(z.string(), z.unknown())),
        problems: z.unknown().optional(),
        graphId: z.unknown().optional(),
        specDigest: z.unknown().optional(),
      }),
      annotations: readOnly,
    },
    tool(async (args) => {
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
    }),
  );

  server.registerTool(
    'patch_graph',
    {
      title: '改图结构',
      description:
        '起本地 lyflow patch：删节点、加节点、改接线、加边、改参数，顺序定死 remove → add → rewire → connect → set。' +
        '**dryRun 默认 true**，先看 diff 再写。幂等：删不存在的 id、没有出边的 rewire、已经在的边、同值的 set 都是 no-op，' +
        '所以同一条调用跑两遍第二遍 diff 为空。每步过形状校验、最后过 validate，任一步不过整体不写。',
      inputSchema: input({
        graphPath: z.string().describe('图文件路径，CLI 直接读它；不给 out 时就地覆写的也是它'),
        removeNode: z
          .array(z.string())
          .optional()
          .describe('节点 id 或 glob（只对 id），例如 b_*；删节点连带它的所有边'),
        addNode: z
          .array(z.record(z.string(), z.unknown()))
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
      }),
      outputSchema: output({
        exitCode: z.number(),
        argv: z.array(z.string()),
        stderrTail: z.string(),
      }),
      annotations: writes({ destructive: true, idempotent: true }),
    },
    tool(async (args) => {
      if (!config.cli) return bad(CLI_MISSING);
      const argv = patchArgv(args);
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
            if (Array.isArray(parsed)) diagnostics.push(...(parsed as unknown[]));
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
    }),
  );
}
