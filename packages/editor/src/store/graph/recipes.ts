import {
  applyFixes,
  findRecipe,
  newRecipeId,
  recipeNameProblem,
  replaceRecipe,
  stampOf,
  touch,
  withoutValue,
  withValue,
  type RecipeEntry,
} from '../../lib/recipes';
import type { GraphDoc } from '../../types/graph';
import { recipeSet, recipesUsable } from '../recipe';
import type { RecipeStep, SliceContext } from './context';
import { nowIso, plain } from './shared';
import type { GraphState } from './types';

export function createRecipeSlice(kit: SliceContext) {
  const { set, get, transact, mutate, note } = kit;

  /** 只改一个配方的一步（改值、恢复基础、修失配）。配方不存在时什么都不做。 */
  const editRecipe = (
    label: string,
    name: string,
    fn: (e: RecipeEntry, doc: GraphDoc) => RecipeEntry,
  ) => {
    const step: RecipeStep = (recipes, doc) => {
      const entry = findRecipe(recipes, name);
      if (!entry) return recipes;
      const next = fn(entry, doc);
      return next === entry ? recipes : replaceRecipe(recipes, name, touch(next, doc, nowIso()));
    };
    if (get().pendingSnapshot) mutate(() => {}, step);
    else transact(label, () => {}, step);
  };

  return {
    setRecipeValue(recipe, param, value) {
      const gp = get().doc.params?.[param];
      if (!gp) return;
      note(`配方 ${recipe}：修改 ${gp.label ?? param}`);
      editRecipe(`配方 ${recipe}：修改 ${param}`, recipe, (e, doc) =>
        withValue(e, doc, param, value),
      );
    },

    clearRecipeValue(recipe, param) {
      editRecipe(`配方 ${recipe}：${param} 恢复基础`, recipe, (e) => withoutValue(e, param));
    },

    writeRecipeValueToBase(recipe, param) {
      const entry = findRecipe(recipeSet(), recipe);
      if (
        !entry ||
        !Object.prototype.hasOwnProperty.call(entry.values, param) ||
        !get().doc.params?.[param]
      )
        return;
      const value = entry.values[param];
      transact(
        `写回基础 ${param}（来自配方 ${recipe}）`,
        (d) => {
          const into = d.params?.[param];
          if (into) into.default = plain(value);
        },
        (recipes, doc) => {
          const e = findRecipe(recipes, recipe);
          return e
            ? replaceRecipe(recipes, recipe, touch(withoutValue(e, param), doc, nowIso()))
            : recipes;
        },
      );
    },

    copyRecipeCells(cells, target) {
      const entry = findRecipe(recipeSet(), target);
      const { doc } = get();
      if (!entry) return 0;
      let next = entry;
      let changed = 0;
      for (const c of cells) {
        if (!doc.params?.[c.param]) continue;
        const after = withValue(next, doc, c.param, c.value);
        if (after !== next) changed += 1;
        next = after;
      }
      if (changed === 0) return 0;
      transact(
        `复制 ${changed} 格到配方 ${target}`,
        () => {},
        (recipes, d) => replaceRecipe(recipes, target, touch(next, d, nowIso())),
      );
      return changed;
    },

    createRecipe(name, copyFrom) {
      const recipes = recipeSet();
      if (!recipesUsable()) {
        set({ lastRejection: '图还没存过盘：先保存图，配方存在图文件旁边的 <图名>.recipes/ 里' });
        return false;
      }
      const problem = recipeNameProblem(recipes, name);
      if (problem) {
        set({ lastRejection: problem });
        return false;
      }
      const source = copyFrom ? findRecipe(recipes, copyFrom) : undefined;
      const { doc } = get();
      const entry: RecipeEntry = {
        id: newRecipeId(),
        name,
        values: source ? structuredClone(source.values) : {},
        note: source?.note,
        graph: stampOf(doc),
        updatedAt: nowIso(),
      };
      transact(
        source ? `复制配方 ${source.name} → ${name}` : `新建配方 ${name}`,
        () => {},
        (r) => ({
          ...r,
          recipes: [...r.recipes, entry],
        }),
      );
      return true;
    },

    renameRecipe(name, next) {
      const recipes = recipeSet();
      const entry = findRecipe(recipes, name);
      if (!entry) return false;
      if (next === name) return true;
      const problem = recipeNameProblem(recipes, next, name);
      if (problem) {
        set({ lastRejection: problem });
        return false;
      }
      // 当前配方改了名照样是当前配方：recipe store 按内存 id 认它
      transact(
        `重命名配方 ${name} → ${next}`,
        () => {},
        (r, doc) => replaceRecipe(r, name, touch({ ...entry, name: next }, doc, nowIso())),
      );
      return true;
    },

    deleteRecipe(name) {
      if (!findRecipe(recipeSet(), name)) return;
      transact(
        `删除配方 ${name}`,
        () => {},
        (r) => ({
          recipes: r.recipes.filter((e) => e.name !== name),
          defaultName: r.defaultName === name ? null : r.defaultName,
        }),
      );
    },

    setDefaultRecipe(name) {
      const recipes = recipeSet();
      if (name !== null && !findRecipe(recipes, name)) return;
      if (recipes.defaultName === name) return;
      transact(
        name ? `设 ${name} 为默认配方` : '取消默认配方',
        () => {},
        (r) => ({ ...r, defaultName: name }),
      );
    },

    addImportedRecipe(entry) {
      const recipes = recipeSet();
      if (!recipesUsable()) {
        set({ lastRejection: '图还没存过盘：先保存图，配方存在图文件旁边的 <图名>.recipes/ 里' });
        return false;
      }
      const problem = recipeNameProblem(recipes, entry.name);
      if (problem) {
        set({ lastRejection: problem });
        return false;
      }
      transact(
        `导入配方 ${entry.name}`,
        () => {},
        (r) => ({ ...r, recipes: [...r.recipes, entry] }),
      );
      return true;
    },

    fixRecipe(name, items) {
      if (items.length === 0) return;
      if (!findRecipe(recipeSet(), name)) return;
      const label =
        items.length === 1
          ? `修复配方 ${name} 的失配`
          : `修复配方 ${name} 的 ${items.length} 处失配`;
      transact(
        label,
        () => {},
        (recipes, doc) => {
          const e = findRecipe(recipes, name);
          if (!e) return recipes;
          const next = applyFixes(e, items, doc, nowIso());
          return next === e ? recipes : replaceRecipe(recipes, name, next);
        },
      );
    },

    replaceRecipes(label, next) {
      transact(
        label,
        () => {},
        () => next,
      );
    },
  } satisfies Partial<GraphState>;
}
