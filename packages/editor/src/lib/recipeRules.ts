// 配方规则的调用（docs/recipe.md）：文件格式、配方目录、规格摘要、四类失配与修复建议只在 Rust 实现一份，
// 这里经 transport 调，把回包整理成编辑器用的形状。

import { transport, type RecipeRulesEntry, type RecipeRulesGraph } from '../transport';
import type { GraphDoc } from '../types/graph';
import type { Mismatch, RecipeEntry, RecipeReport, RecipeSet } from './recipes';

const graphOf = (doc: GraphDoc): RecipeRulesGraph => ({ id: doc.id, params: doc.params ?? {} });

const entryOf = (e: RecipeEntry): RecipeRulesEntry => ({
  name: e.name,
  values: e.values,
  note: e.note,
  graph: e.graph,
  updatedAt: e.updatedAt,
});

/** 图文件旁边的配方目录（`<图文件名去扩展名>.recipes`，分隔符跟着图路径走）。 */
export function recipeDirOf(graphPath: string): Promise<string> {
  return transport.recipeRules({ op: 'dir', graphPath });
}

/** 每个配方对着这张图的失配报告，与 entries 一一对应。 */
export async function recipeReports(
  doc: GraphDoc,
  entries: readonly RecipeEntry[],
): Promise<RecipeReport[]> {
  const out = await transport.recipeRules({
    op: 'report',
    graph: graphOf(doc),
    recipes: entries.map(entryOf),
  });
  return out.map(({ items, blocking }) => {
    const byParam = new Map<string, Mismatch>();
    for (const m of items) if (m.param !== null && m.kind !== 'spec') byParam.set(m.param, m);
    return { items, blocking, byParam };
  });
}

/** 宽松地读配方文件（name = 文件名去扩展名，文件里写了 name 就用它）与 index.json 的文本。 */
export function parseRecipes(files: { name: string; text: string }[], index?: string) {
  return transport.recipeRules({ op: 'parse', files, index });
}

/** 配方文件的文本，与 entries 一一对应；给了 set 就连 index.json 一起。 */
export function serializeRecipes(
  doc: GraphDoc,
  entries: readonly RecipeEntry[],
  set?: RecipeSet,
): Promise<{ recipes: string[]; index: string | null }> {
  return transport.recipeRules({
    op: 'serialize',
    graph: graphOf(doc),
    recipes: entries.map(entryOf),
    index: set
      ? { defaultName: set.defaultName, order: set.recipes.map((r) => r.name) }
      : undefined,
    now: new Date().toISOString(),
  });
}
