import fs from 'node:fs';
import path from 'node:path';

import { recipesArgv } from './argv.js';
import { DEFAULT_CLI_TIMEOUT_MS, runCli } from './cli.js';
import type { Config } from './config.js';
import type { ResolvedGraph } from './graph.js';
import { bad, CLI_MISSING, workRun, type ToolResult } from './tool.js';

/** `lyflow recipes --json` 的一行配方（bridge/src/recipe.rs 的 recipe_json）。 */
export interface RecipeRow {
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

/** 失配条目给 Agent 看的那几个字段（fix 的机器形式留在 CLI 那边）。 */
export function recipeItems(row: RecipeRow): Record<string, unknown>[] {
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
export async function recipeParams(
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
