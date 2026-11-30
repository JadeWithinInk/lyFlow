// 配方在编辑器里的状态操作与显示：内存里的配方集合怎么改（都返回新对象，撤销栈存它们的快照）、名字怎么起、
// 文件名与路径怎么拼、失配报告怎么显示。不碰 store、不碰传输层。
//
// 配方 = 顶层图参数的稀疏覆盖，只有一层（K1）；有效值 = default ← 这个配方存的值（K4，总是从基础叠）。
// 规则（文件格式、配方目录、规格摘要、四类失配与修复建议）只在 Rust 实现（bridge/src/recipe.rs），
// 编辑器经 lib/recipeRules.ts 调；docs/recipe.md 是规则的说明。

import { curveProblem, summarize as summarizeCurve } from './curve';
import { valueEquals } from './params';
import { summarize as summarizeTransform } from './transform';
import type { GraphDoc, GraphParam } from '../types/graph';
import type { EnumOption } from '../types/manifest';

const RECIPE_EXT = '.lyflow-recipe.json';
/** 目录下可选的索引：{ default?: 名字, order?: [名字…] }。 */
export const RECIPE_INDEX = 'index.json';
/** 30 s 自动备份写的那一份（整个内存里的配方集合）。不是配方文件，列目录时不当配方读。 */
export const RECIPE_AUTOSAVE = 'autosave~.json';
/** 下拉框里的「基础」：只用 default。配方不能叫这个名字，免得两个「基础」分不清。 */
export const BASE_LABEL = '基础';

/** 配方记着的图（失配 ④ 拿它比）。从文件读来的是 id 与规格摘要；在编辑器里改过的配方记的是改的那一刻的
 *  图参数（spec），摘要在存盘、查失配时由后端算。 */
export type RecipeGraphRef =
  | { id: string; specDigest: string }
  | { id: string; spec: Readonly<Record<string, GraphParam>> };

export interface RecipeEntry {
  /** 内存里的稳定身份：编辑、改名都不变，复制 / 导入出来的是新的。不进文件 —— 存盘时靠它
   *  认出「这是改名」而不是「删一个、新建一个」。 */
  id: string;
  name: string;
  /** { 图参数名: 值 }，只存与基础不同的那些。 */
  values: Readonly<Record<string, unknown>>;
  note?: string | undefined;
  /** 读来的文件没写就是 null。 */
  graph: RecipeGraphRef | null;
  updatedAt: string | null;
}

/** 内存里的配方集合。不可变：每次改动换一个新对象，撤销栈（K7）存的就是它的快照。 */
export interface RecipeSet {
  recipes: readonly RecipeEntry[];
  /** index.json 的 default：打开图时选它（P3.3）。 */
  defaultName: string | null;
}

export const EMPTY_SET: RecipeSet = Object.freeze({
  recipes: Object.freeze([]) as readonly RecipeEntry[],
  defaultName: null,
});

let idSeq = 0;
/** 内存身份。只在这一次会话里唯一就够了。 */
export function newRecipeId(): string {
  idSeq += 1;
  return `r${Date.now().toString(36)}${idSeq.toString(36)}`;
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// ------------------------------------------------------------ 目录与文件名

export function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${name}` : `${dir}${sep}${name}`;
}

export function baseNameOf(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return path.slice(cut + 1);
}

export function recipeFileName(name: string): string {
  return `${name}${RECIPE_EXT}`;
}

/** `A.lyflow-recipe.json` → `A`；不是配方文件返回 null。 */
export function recipeStem(fileName: string): string | null {
  return fileName.toLowerCase().endsWith(RECIPE_EXT) && fileName.length > RECIPE_EXT.length
    ? fileName.slice(0, -RECIPE_EXT.length)
    : null;
}

const BAD_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 配方名为什么不能用。null = 能用。名字就是文件名（`<名字>.lyflow-recipe.json`），所以按 Windows
 *  文件名的规矩来；重名不分大小写（Windows 的文件系统不分）。self = 改名时它自己现在的名字。 */
export function recipeNameProblem(
  set: RecipeSet,
  name: string,
  self?: string | null,
): string | null {
  if (!name.trim()) return '名字不能为空';
  if (name !== name.trim()) return '名字首尾不能有空格';
  if (name.length > 80) return '名字太长（最多 80 个字符）';
  if (BAD_CHARS.test(name)) return '名字里不能有 \\ / : * ? " < > | 这些字符';
  if (name.endsWith('.')) return '名字不能以 . 结尾';
  if (RESERVED.test(name)) return `${name} 是 Windows 的保留名`;
  if (name === BASE_LABEL) return `「${BASE_LABEL}」指的是只用默认值，配方不能叫这个名字`;
  const lower = name.toLowerCase();
  const clash = set.recipes.find((r) => r.name.toLowerCase() === lower && r.name !== self);
  if (clash) return `已经有配方 ${clash.name}`;
  return null;
}

/** 以 base 为底起一个不重名的配方名：base、base 2、base 3…… */
export function uniqueRecipeName(set: RecipeSet, base: string): string {
  const clean = base.replace(BAD_CHARS, '_').trim() || '配方';
  let name = clean;
  for (let i = 2; recipeNameProblem(set, name) !== null; i += 1) name = `${clean} ${i}`;
  return name;
}

// ------------------------------------------------------------ 读进来的配方

/** 后端宽松读出来的一个配方文件（lib/recipeRules.ts 的 parseRecipes）。 */
export interface ParsedRecipe {
  name: string;
  values: Record<string, unknown>;
  note?: string | undefined;
  graph: { id: string; specDigest: string } | null;
  updatedAt: string | null;
}

/** 按码点比名字（与 Rust 的字符串比较同序）。 */
function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export function entryFromParsed(p: ParsedRecipe, name = p.name): RecipeEntry {
  return {
    id: newRecipeId(),
    name,
    values: p.values,
    note: p.note,
    graph: p.graph,
    updatedAt: p.updatedAt,
  };
}

/** 按 index.json 的 order 排；没列到的按名字（码点序）接在后面。 */
export function orderEntries(
  entries: readonly RecipeEntry[],
  order: readonly string[],
): RecipeEntry[] {
  const rank = new Map(order.map((n, i) => [n, i]));
  return [...entries].sort((a, b) => {
    const ra = rank.get(a.name);
    const rb = rank.get(b.name);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return compareCodePoints(a.name, b.name);
  });
}

// ------------------------------------------------------------ 集合上的改动（都返回新对象）

export function findRecipe(set: RecipeSet, name: string | null): RecipeEntry | undefined {
  return name === null ? undefined : set.recipes.find((r) => r.name === name);
}

export function replaceRecipe(set: RecipeSet, name: string, next: RecipeEntry): RecipeSet {
  let hit = false;
  const recipes = set.recipes.map((r) => {
    if (r.name !== name) return r;
    hit = true;
    return next;
  });
  if (!hit) return set;
  // 改名时 default 跟着走
  const defaultName = set.defaultName === name ? next.name : set.defaultName;
  return { recipes, defaultName };
}

/** 被人改过的配方：记下改的时刻，并认定它现在是对着**当前这张图**维护的（graph 换成当前的 id 与图参数，
 *  失配 ④ 随之消失）。在撤销事务里做，所以撤销会连这两项一起还原。 */
export function touch(entry: RecipeEntry, doc: GraphDoc, now: string): RecipeEntry {
  return { ...entry, graph: stampOf(doc), updatedAt: now };
}

/** 「对着这张图的现在的规格维护」：记下图 id 与图参数本身（不可变，立刻拿得到），摘要留给后端算。 */
export function stampOf(doc: GraphDoc): RecipeGraphRef {
  return { id: doc.id, spec: doc.params ?? {} };
}

/** 写一个值（稀疏：等于基础就删掉这条覆盖）。返回原对象 = 什么都没变。 */
export function withValue(
  entry: RecipeEntry,
  doc: GraphDoc,
  param: string,
  value: unknown,
): RecipeEntry {
  const base = doc.params && has(doc.params, param) ? doc.params[param]?.default : undefined;
  const had = has(entry.values, param);
  if (base !== undefined && valueEquals(value, base))
    return had ? withoutValue(entry, param) : entry;
  if (had && valueEquals(entry.values[param], value)) return entry;
  return { ...entry, values: { ...entry.values, [param]: structuredClone(value) } };
}

export function withoutValue(entry: RecipeEntry, param: string): RecipeEntry {
  if (!has(entry.values, param)) return entry;
  const values = { ...entry.values };
  delete values[param];
  return { ...entry, values };
}

/** 图参数改名：每个配方里那个键跟着改名（位置不变）。 */
export function renameParamInSet(
  set: RecipeSet,
  doc: GraphDoc,
  from: string,
  to: string,
  now: string,
): RecipeSet {
  let changed = false;
  const recipes = set.recipes.map((r) => {
    if (!has(r.values, from)) return r;
    changed = true;
    const values = Object.fromEntries(
      Object.entries(r.values).map(([k, v]) => [k === from ? to : k, v]),
    );
    return touch({ ...r, values }, doc, now);
  });
  return changed ? { ...set, recipes } : set;
}

// ------------------------------------------------------------ 四类失配

export type MismatchKind = 'extra' | 'type' | 'range' | 'spec';

export type RecipeFix =
  | { action: 'delete' }
  | { action: 'set'; value: unknown }
  /** ④ 的建议：把文件里记的图 id 与摘要换成当前图的。 */
  | { action: 'rebase' };

export interface Mismatch {
  kind: MismatchKind;
  /** ①–③ 是图参数名；④ 是 null（整个配方的事）。 */
  param: string | null;
  message: string;
  fix: RecipeFix;
  fixLabel: string;
}

/** 一个配方的失配报告（后端算，docs/recipe.md §4）。顺序：④ 在前，然后按参数名的码点序。 */
export interface RecipeReport {
  items: Mismatch[];
  /** ①–③ 的条数：不为 0 时这个配方不能运行（P3.7）。④ 只提示。 */
  blocking: number;
  /** 按参数名查 ①–③ 那一条（矩阵单元格的三态用）。 */
  byParam: ReadonlyMap<string, Mismatch>;
}

export const KIND_LABEL: Record<MismatchKind, string> = {
  extra: '多出',
  type: '类型不符',
  range: '越界',
  spec: '规格变了',
};

/** 按建议修（P3.7「全部按建议修复」给整份报告，单条的按钮给一条）。改过就 touch。 */
export function applyFixes(
  entry: RecipeEntry,
  items: readonly Mismatch[],
  doc: GraphDoc,
  now: string,
): RecipeEntry {
  let next = entry;
  let rebase = false;
  for (const m of items) {
    if (m.fix.action === 'rebase') {
      rebase = true;
      continue;
    }
    if (m.param === null) continue;
    next =
      m.fix.action === 'delete'
        ? withoutValue(next, m.param)
        : withValue(next, doc, m.param, m.fix.value);
  }
  if (next === entry && !rebase) return entry;
  return touch(next, doc, now);
}

// ------------------------------------------------------------ 显示

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const short = (v: unknown): string => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 48 ? `${s.slice(0, 45)}…` : s;
};

/** 单元格与「配方 · 基础 X」标签上的一小段文字。 */
export function formatValue(
  v: unknown,
  spec?: { type?: string | undefined; options?: readonly EnumOption[] | undefined },
): string {
  const num = (x: number) => String(Number(x.toPrecision(4)));
  if (v === undefined) return '—';
  switch (spec?.type) {
    case 'bool':
      return v === true ? '开' : v === false ? '关' : short(v);
    case 'enum': {
      const o = spec.options?.find((x) => x.value === v);
      return o ? o.label || String(o.value) : short(v);
    }
    case 'transform':
      return Array.isArray(v) && v.length === 16 ? summarizeTransform(v) : short(v);
    case 'curve':
      return curveProblem(v) === null ? summarizeCurve(v) : short(v);
    case 'color':
      if (Array.isArray(v) && v.every(finite)) {
        const hex = v.slice(0, 3).map((x) =>
          Math.round(Math.max(0, Math.min(1, x)) * 255)
            .toString(16)
            .padStart(2, '0'),
        );
        return `#${hex.join('')}${v.length === 4 ? ` α${num(v[3]!)}` : ''}`;
      }
      return short(v);
    default:
      break;
  }
  if (finite(v)) return num(v);
  if (Array.isArray(v) && v.every(finite)) return `[${v.map(num).join(', ')}]`;
  if (typeof v === 'string') return v.length > 40 ? `${v.slice(0, 37)}…` : v;
  return short(v);
}
