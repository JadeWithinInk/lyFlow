// 配方文件的读写（param-recipe P3.1 / P3.2 / K6 ③）：打开图时读配方目录、Ctrl+S 时把有改动的配方写回去
// （改名、删除、index.json 一起）、存盘前检测文件是否被外部修改、30 s 自动备份、导入导出。
// 格式、目录约定由后端的规则定（lib/recipeRules.ts）；这里只有 I/O 与簿记（recipe store 的 saved / savedFiles / diskText）。

import { askChoice, askText } from '../lib/modal';
import { parseRecipes, recipeDirOf, serializeRecipes } from '../lib/recipeRules';
import {
  baseNameOf,
  EMPTY_SET,
  entryFromParsed,
  findRecipe,
  joinPath,
  newRecipeId,
  orderEntries,
  recipeFileName,
  recipeNameProblem,
  recipeStem,
  RECIPE_AUTOSAVE,
  RECIPE_INDEX,
  type RecipeEntry,
  type RecipeGraphRef,
  type RecipeSet,
} from '../lib/recipes';
import { holdTransport, transport } from '../transport';
import type { GraphDoc, GraphParam } from '../types/graph';
import { rebaseHistoryRecipes, useGraphStore } from './graph';
import { applyRecipeSet, recipeSet, resetRecipes, selectRecipe, useRecipeStore } from './recipe';
import { errorMessage } from '../lib/errors';

let loadTicket = 0;
let loading: Promise<void> = Promise.resolve();

export function invalidateRecipeLoad(): void {
  loadTicket += 1;
  loading = Promise.resolve();
}

/** 当前这一次载入（没有在载入就是一个已完成的 Promise）。验收脚本与「从备份恢复」等它。 */
export function recipesLoaded(): Promise<void> {
  return loading;
}

const stemOf = (file: string) => recipeStem(file) ?? file;

/** 只差大小写也算同一个名字：在 Windows 上就是同一个文件。 */
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await transport.readRecipeFile(path);
  } catch {
    return null;
  }
}

interface DiskRecipes {
  recipes: { file: string; text: string; entry: RecipeEntry }[];
  index: { text: string; defaultName: string | null; order: string[] } | null;
  problems: { file: string; message: string }[];
}

/** 读配方目录里的这几个文件。读不出来、读不懂、与前面的只差大小写的不收，原因记进 problems。 */
async function readRecipes(dir: string, files: readonly string[]): Promise<DiskRecipes> {
  const problems: DiskRecipes['problems'] = [];
  const texts: { file: string; name: string; text: string }[] = [];
  let indexText: string | undefined;
  for (const file of files) {
    if (sameName(file, RECIPE_INDEX)) {
      indexText = (await readOrNull(joinPath(dir, file))) ?? indexText;
      continue;
    }
    const name = recipeStem(file);
    if (!name) continue; // autosave~.json 不是配方
    const text = await readOrNull(joinPath(dir, file));
    if (text === null) problems.push({ file, message: '读不出来' });
    else texts.push({ file, name, text });
  }
  const parsed = await parseRecipes(
    texts.map(({ name, text }) => ({ name, text })),
    indexText,
  );
  const recipes: DiskRecipes['recipes'] = [];
  texts.forEach(({ file, name, text }, i) => {
    const p = parsed.recipes[i]!;
    if ('error' in p) problems.push({ file, message: p.error });
    else if (recipes.some((r) => sameName(r.file, file)))
      problems.push({ file, message: '与另一个配方的名字只差大小写，跳过' });
    // 身份以文件名为准：手工复制出来、文件里的 name 还是旧名字的，按文件名认（下次写这个文件时改正 name）
    else recipes.push({ file, text, entry: entryFromParsed(p, name) });
  });
  const index = indexText === undefined ? null : { text: indexText, ...parsed.index! };
  return { recipes, index, problems };
}

/** 配方目录里现在的全部配方，按 store 里的样子给。单个文件读不出来记进 problems，目录列不出来才抛错。 */
async function readRecipeDir(dir: string) {
  const listing = await transport.listRecipeDir(dir);
  const read = await readRecipes(
    dir,
    listing.files.map((f) => f.name),
  );
  const { index, problems } = read;
  const savedFiles = new Map(read.recipes.map((r) => [r.entry.id, r.file]));
  // 收下了的才记原文：没读进来的文件要是记了，存同名配方时就当成自己写过的，不问就盖掉
  const diskText = new Map(read.recipes.map((r) => [r.file, r.text]));
  if (index) diskText.set(RECIPE_INDEX, index.text);
  const recipes = orderEntries(
    read.recipes.map((r) => r.entry),
    index?.order ?? [],
  );
  const set: RecipeSet = {
    recipes,
    defaultName:
      index?.defaultName && recipes.some((r) => r.name === index.defaultName)
        ? index.defaultName
        : null,
  };
  return { set, savedFiles, diskText, problems };
}

/** 图文件旁边的配方，只读不落进 store（恢复工作区时给还没切过去的标签用）。 */
export async function readRecipesOf(graphPath: string) {
  const dir = await recipeDirOf(graphPath);
  return { dir, ...(await readRecipeDir(dir)) };
}

/** 打开一张图（或换了一张图）：清掉上一张图的配方，读这张图旁边的配方目录。没有路径（未保存的新图）
 *  或静态模式就只清不读。读完后有 index.json 的 default 就选它（P3.3），否则停在「基础」。 */
export function loadRecipesFor(graphPath: string | null): Promise<void> {
  const mine = ++loadTicket;
  const path = graphPath && transport.kind !== 'static' ? graphPath : null;
  resetRecipes(null, path ? 'loading' : 'none');
  const before = recipeSet();
  if (!path) {
    loading = Promise.resolve();
    return loading;
  }
  loading = (async () => {
    let dir: string | null = null;
    try {
      dir = await recipeDirOf(path);
      if (mine !== loadTicket) return;
      useRecipeStore.setState({ dir });
      const read = await readRecipeDir(dir);
      if (mine !== loadTicket) return;
      const { set } = read;
      useRecipeStore.setState({ ...read, saved: set, status: 'ready' });
      rebaseHistoryRecipes(before, set);
      if (set.defaultName) selectRecipe(set.defaultName, 'auto');
    } catch (e) {
      if (mine !== loadTicket) return;
      useRecipeStore.setState({
        status: 'error',
        problems: [
          {
            file: baseNameOf(dir ?? path),
            message: errorMessage(e),
          },
        ],
      });
    }
  })();
  return loading;
}

/** 图换了路径但还是同一张图（第一次存盘、脚本直接 markSaved）：没存过配方就只换目录，
 *  存过配方的情况由 prepareRecipeSave 自己处理（另存为：全部写进新目录）。有了路径立刻就能建配方
 *  （status 不再是 none），目录等后端回复后补上。 */
export function followGraphPath(graphPath: string | null): void {
  const rs = useRecipeStore.getState();
  const fresh = rs.saved.recipes.length === 0;
  if (!graphPath || transport.kind === 'static') {
    if (fresh && rs.set.recipes.length === 0 && rs.dir !== null)
      useRecipeStore.setState({
        dir: null,
        status: 'none',
        savedFiles: new Map(),
        diskText: new Map(),
      });
    return;
  }
  if (fresh && rs.status === 'none') useRecipeStore.setState({ status: 'loading' });
  const owns = recipeFileOwner();
  void (async () => {
    let dir: string;
    try {
      dir = await recipeDirOf(graphPath);
    } catch (e) {
      // 问不到目录：配方照样能建，存盘时再算。不能停在 loading —— 它会一直挡住切换、打开、新建工作流
      if (owns() && useRecipeStore.getState().status === 'loading')
        useRecipeStore.setState({
          status: 'error',
          problems: [{ file: baseNameOf(graphPath), message: errorMessage(e) }],
        });
      return;
    }
    const now = useRecipeStore.getState();
    if (!owns() || now.dir === dir || now.saved.recipes.length > 0) return;
    if (now.dir === null || now.set.recipes.length === 0)
      useRecipeStore.setState({
        dir,
        status: 'ready',
        savedFiles: new Map(),
        diskText: new Map(),
      });
  })();
}

// ------------------------------------------------------------ 存盘

type WriteOp = { entry: RecipeEntry; file: string; fresh: boolean; text: string };

interface SavePlan {
  dir: string;
  set: RecipeSet;
  deletes: { id: string; file: string }[];
  renames: { id: string; from: string; to: string }[];
  writes: WriteOp[];
  /** 编辑器没读进来、占着要用的名字、用户同意盖掉的文件。直接写就能盖掉的不在里面。 */
  evict: string[];
  indexText: string | null;
  relocated: boolean;
}

/** 算这次存盘要做什么，连要写的文本一起（后端按当时的 doc 序列化）。null = 没有要写的。 */
async function planSave(doc: GraphDoc, dir: string): Promise<SavePlan | null> {
  const rs = useRecipeStore.getState();
  const relocated = rs.dir !== dir;
  const set = rs.set;
  const saved = relocated ? EMPTY_SET : rs.saved;
  const savedFiles = relocated ? new Map<string, string>() : rs.savedFiles;
  if (set === saved) return null;
  const savedById = new Map(saved.recipes.map((e) => [e.id, e]));
  const plan: SavePlan = {
    dir,
    set,
    deletes: [],
    renames: [],
    writes: [],
    evict: [],
    indexText: null,
    relocated,
  };
  for (const entry of set.recipes) {
    const file = recipeFileName(entry.name);
    const old = savedFiles.get(entry.id);
    if (old === undefined) {
      plan.writes.push({ entry, file, fresh: true, text: '' });
      continue;
    }
    if (old !== file) plan.renames.push({ id: entry.id, from: old, to: file });
    if (entry !== savedById.get(entry.id) || old !== file)
      plan.writes.push({ entry, file, fresh: false, text: '' });
  }
  const alive = new Set(set.recipes.map((e) => e.id));
  for (const [id, file] of savedFiles) if (!alive.has(id)) plan.deletes.push({ id, file });
  const texts = await serializeRecipes(
    doc,
    plan.writes.map((w) => w.entry),
    set,
  );
  plan.writes.forEach((w, i) => (w.text = texts.recipes[i]!));
  const indexText = texts.index!;
  const known = relocated ? undefined : rs.diskText.get(RECIPE_INDEX);
  if (known !== indexText && (set.recipes.length > 0 || known !== undefined))
    plan.indexText = indexText;
  return plan;
}

interface Conflict {
  /** 盘上的文件名；deleted 的是编辑器记着的那个。 */
  file: string;
  why: 'modified' | 'deleted' | 'exists';
  /** 编辑器记着的文件名，没读进来的（exists）没有。外面只改了大小写时与 file 不同。 */
  known?: string;
}

/** 存盘前看一眼：要动的文件是不是在上次读 / 写之后被别人改过（不做合并，只检测，计划「不做」一节）。 */
async function findConflicts(plan: SavePlan): Promise<Conflict[]> {
  const rs = useRecipeStore.getState();
  const known = plan.relocated ? new Map<string, string>() : rs.diskText;
  const names = (await transport.listRecipeDir(plan.dir)).files.map((f) => f.name);
  /** 盘上有、编辑器没读进来的。 */
  const unread = new Set(names.filter((n) => !known.has(n)));
  const targets = plan.writes.map((w) => w.file);
  if (plan.indexText !== null) targets.push(RECIPE_INDEX);
  const sources = [...plan.deletes.map((d) => d.file), ...plan.renames.map((r) => r.from)];
  const out: Conflict[] = [];
  for (const file of new Set([...sources, ...targets])) {
    const was = known.get(file);
    if (was === undefined) continue;
    const at = names.includes(file) ? file : [...unread].find((n) => sameName(n, file));
    if (at === undefined) {
      out.push({ file, why: 'deleted', known: file });
      continue;
    }
    unread.delete(at);
    const recased = at !== file && file !== RECIPE_INDEX; // 索引的文件名本来就不分大小写地认
    if (recased || (await readOrNull(joinPath(plan.dir, at))) !== was)
      out.push({ file: at, why: 'modified', known: file });
  }
  for (const file of unread)
    if (targets.some((t) => sameName(t, file))) out.push({ file, why: 'exists' });
  return out;
}

const WHY: Record<Conflict['why'], string> = {
  modified: '在编辑器外被修改过',
  deleted: '在编辑器外被删除了',
  exists: '目录里已经有同名文件（不是这个编辑器写的）',
};

/** 簿记跟上盘上的事实：外面只改了大小写的记现在的名字，删掉了的不再记。 */
function followDisk(conflicts: readonly Conflict[]) {
  const rs = useRecipeStore.getState();
  const now = (file: string) => {
    const c = conflicts.find((c) => c.known === file);
    if (!c) return file;
    return c.why === 'deleted' ? null : c.file;
  };
  const savedFiles = new Map<string, string>();
  const diskText = new Map<string, string>();
  for (const [id, was] of rs.savedFiles) {
    const file = now(was);
    if (file !== null) savedFiles.set(id, file);
  }
  for (const [was, text] of rs.diskText) {
    const file = now(was);
    if (file !== null) diskText.set(file, text);
  }
  return { savedFiles, diskText };
}

/** 「重新载入」：这几个文件以磁盘为准，替换内存里对应的配方（一步撤销，撤销就回到编辑器里的版本）。 */
async function reloadConflicts(dir: string, conflicts: readonly Conflict[]): Promise<void> {
  const rs = useRecipeStore.getState();
  const { savedFiles, diskText } = followDisk(conflicts);
  const named = (file: string) =>
    rs.set.recipes.find((e) => sameName(recipeFileName(e.name), file))?.id;
  const files = conflicts.filter((c) => c.why !== 'deleted').map((c) => c.file);
  // 名字让给了盘上的文件，没存的改名就作罢：旧文件还在盘上，一起读回来（循环里加的也会走到）。
  // 旧文件的名字已经归了别的配方就不读：对话框没列它，换掉的会是那个配方没存的改动
  for (const file of files) {
    const id = named(file);
    const old = savedFiles.get(id ?? '');
    if (old !== undefined && !files.includes(old) && [undefined, id].includes(named(old)))
      files.push(old);
  }
  const read = await readRecipes(dir, files);

  // 读回来的每个文件换掉一个内存配方：先按名字认，再按簿记认（改了名还没存的），都没有就是新的
  const byName = new Set(read.recipes.map((r) => named(r.file)));
  const owner = new Map([...savedFiles].map(([id, file]) => [file, id]));
  const loaded = new Map<string, RecipeEntry>();
  for (const file of files) diskText.delete(file);
  for (const [id, file] of savedFiles) if (files.includes(file)) savedFiles.delete(id);
  for (const { file, text, entry } of read.recipes) {
    const old = owner.get(file);
    const slot = named(file) ?? (old !== undefined && !byName.has(old) ? old : entry.id);
    // 簿记还记着旧文件，说明上面没读它：原来的配方按删掉算（存盘时删旧文件），读回来的是新的一个
    const id = savedFiles.has(slot) ? entry.id : slot;
    loaded.set(slot, { ...entry, id });
    savedFiles.set(id, file);
    diskText.set(file, text);
  }
  if (read.index) diskText.set(RECIPE_INDEX, read.index.text);

  // 没换上的：文件被删了的跟着没；文件读不进来的，占着它名字的那个让开
  const gone = (e: RecipeEntry) =>
    conflicts.some((c) =>
      c.why === 'deleted'
        ? c.known === rs.savedFiles.get(e.id)
        : sameName(c.file, recipeFileName(e.name)),
    );
  const kept = rs.set.recipes.flatMap((e) => loaded.get(e.id) ?? (gone(e) ? [] : e));
  const added = [...loaded].filter(([slot]) => !rs.set.recipes.some((r) => r.id === slot));
  const recipes = [...kept, ...added.map(([, e]) => e)];
  // index.json 按盘上的文件名记配方，改了名还没存的先按簿记认
  const current = (name: string) =>
    recipes.find((e) => savedFiles.get(e.id) === recipeFileName(name))?.name ??
    recipes.find((e) => e.name === name)?.name;
  const defaultId = findRecipe(rs.set, rs.set.defaultName)?.id ?? '';
  let defaultName = recipes.find((e) => e.id === (loaded.get(defaultId)?.id ?? defaultId))?.name;
  let ordered = recipes;
  if (read.index) {
    const { defaultName: onDisk, order } = read.index;
    // 盘上的默认配方编辑器没读进来（外面新加的）时，沿用编辑器里的
    defaultName = onDisk === null ? undefined : (current(onDisk) ?? defaultName);
    ordered = orderEntries(
      recipes,
      order.map((name) => current(name) ?? name),
    );
  }
  const next: RecipeSet = { recipes: ordered, defaultName: defaultName ?? null };
  useGraphStore.getState().replaceRecipes(`重新载入配方文件（${conflicts.length} 个）`, next);
  useRecipeStore.setState({
    saved: {
      recipes: [...rs.saved.recipes.filter((e) => !loaded.has(e.id)), ...loaded.values()],
      defaultName: read.index ? next.defaultName : rs.saved.defaultName,
    },
    savedFiles,
    diskText,
    problems: [...rs.problems.filter((p) => !files.includes(p.file)), ...read.problems],
  });
}

/** 存盘的第一步：算要做什么、查外部修改、问用户。返回 null = 没有要写的；"cancelled" = 用户取消了
 *  （调用方连图一起不存）。第二步 commitRecipeSave 在图写完之后做。 */
export async function prepareRecipeSave(
  doc: GraphDoc,
  graphPath: string,
): Promise<SavePlan | null | 'cancelled'> {
  if (transport.kind === 'static') return null;
  await loading;
  const dir = await recipeDirOf(graphPath);
  for (;;) {
    const plan = await planSave(doc, dir);
    if (!plan) return null;
    const conflicts = await findConflicts(plan);
    if (conflicts.length === 0) return plan;
    const items = conflicts.map((c) => `${c.file}：${WHY[c.why]}`);
    const choices = plan.relocated
      ? [
          { id: 'overwrite', label: '覆盖', tone: 'danger' as const },
          { id: 'cancel', label: '取消保存' },
        ]
      : [
          { id: 'overwrite', label: '覆盖（写编辑器里的版本）', tone: 'danger' as const },
          { id: 'reload', label: '重新载入这些文件', tone: 'primary' as const },
          { id: 'cancel', label: '取消保存' },
        ];
    const answer = await askChoice({
      title: '配方文件已被外部修改',
      message:
        '保存会覆盖下面这些文件。重新载入 = 这几个以磁盘上的为准（可以 Ctrl+Z 回到编辑器里的版本），其余照常保存。',
      items,
      choices,
    });
    if (answer === 'overwrite') {
      // 按盘上的事实重算：改名、删除落在真文件上，源没了的改名就成了直接写
      useRecipeStore.setState(followDisk(conflicts));
      const next = await planSave(doc, dir);
      const evict = conflicts
        .filter((c) => c.why === 'exists' && c.file !== RECIPE_INDEX)
        .map((c) => c.file)
        .filter((file) => !next?.writes.some((w) => w.fresh && w.file === file));
      return next && { ...next, evict };
    }
    if (answer !== 'reload') return 'cancelled';
    await reloadConflicts(dir, conflicts);
  }
}

/** 存盘的第二步：删、改名（两段式，换名互换也不撞；改到一半失败就全部改回去）、写、index.json。
 *  簿记逐步更新：中途失败时已经做完的那几步记得住，下次存盘不会重复或误报外部修改。 */
export async function commitRecipeSave(plan: SavePlan): Promise<void> {
  const rs = useRecipeStore.getState();
  const savedFiles = new Map(plan.relocated ? [] : rs.savedFiles);
  const diskText = new Map(plan.relocated ? [] : rs.diskText);
  const at = (f: string) => joinPath(plan.dir, f);
  const flush = () =>
    useRecipeStore.setState({ savedFiles: new Map(savedFiles), diskText: new Map(diskText) });
  try {
    for (const d of plan.deletes) {
      await transport.deleteRecipeFile(at(d.file));
      savedFiles.delete(d.id);
      diskText.delete(d.file);
    }
    const temps = plan.renames.map((r, i) => ({ ...r, tmp: `~${i}~${r.to}` }));
    const moved: { id: string; from: string; to: string }[] = [];
    const move = async (id: string, from: string, to: string) => {
      await transport.renameRecipeFile(at(from), at(to));
      const text = diskText.get(from);
      diskText.delete(from);
      if (text !== undefined) diskText.set(to, text);
      savedFiles.set(id, to);
      moved.push({ id, from, to });
    };
    try {
      for (const r of temps) await move(r.id, r.from, r.tmp);
      for (const f of plan.evict) await transport.deleteRecipeFile(at(f));
      for (const r of temps) await move(r.id, r.tmp, r.to);
    } catch (e) {
      // 倒着改回去，名字才不会互相撞；改不回去的簿记里是它现在的名字，下次存盘接着改
      for (const m of moved.splice(0).reverse()) await move(m.id, m.to, m.from).catch(() => {});
      throw e;
    }
    for (const w of plan.writes) {
      await transport.writeRecipeFile(at(w.file), w.text);
      savedFiles.set(w.entry.id, w.file);
      diskText.set(w.file, w.text);
    }
    if (plan.indexText !== null) {
      await transport.writeRecipeFile(at(RECIPE_INDEX), plan.indexText);
      diskText.set(RECIPE_INDEX, plan.indexText);
    }
  } catch (e) {
    flush();
    throw e;
  }
  useRecipeStore.setState({
    dir: plan.dir,
    status: 'ready',
    saved: plan.set,
    savedFiles,
    diskText,
  });
  await discardRecipeAutosave();
}

// ------------------------------------------------------------ 自动备份（30 s，与 `<图>~` 同一个节拍）

/** 把内存里整个配方集合写进 `<配方目录>/autosave~.json`（只在有没存的改动时）。崩溃后打开图、选「恢复备份」
 *  时连它一起恢复。每个配方记着它对应的磁盘文件，恢复后改名 / 删除照样认得出来。 */
export async function writeRecipeAutosave(): Promise<void> {
  const rs = useRecipeStore.getState();
  if (!rs.dir || rs.set === rs.saved || transport.kind === 'static') return;
  const payload = {
    schemaVersion: 1,
    savedAt: new Date().toISOString(),
    defaultName: rs.set.defaultName,
    recipes: rs.set.recipes.map((e) => ({
      file: rs.savedFiles.get(e.id) ?? null,
      name: e.name,
      values: e.values,
      note: e.note,
      graph: e.graph,
      updatedAt: e.updatedAt,
    })),
  };
  try {
    await transport.writeRecipeFile(joinPath(rs.dir, RECIPE_AUTOSAVE), JSON.stringify(payload));
  } catch {
    /* 备份失败不打断编辑，下一个 30 s 再试 */
  }
}

/** 自动备份里记着的图：从文件读来的 {id, specDigest}，或在编辑器里改过的 {id, spec}。 */
function graphRefFrom(g: unknown): RecipeGraphRef | null {
  if (!g || typeof g !== 'object') return null;
  const { id, specDigest, spec } = g as Record<string, unknown>;
  if (typeof id !== 'string') return null;
  if (typeof specDigest === 'string') return { id, specDigest };
  if (spec && typeof spec === 'object' && !Array.isArray(spec))
    return { id, spec: spec as Record<string, GraphParam> };
  return null;
}

/** 从自动备份恢复内存里的配方集合（打开图时用户选了「恢复备份」）。恢复出来的是未保存状态。 */
export async function restoreRecipeAutosave(): Promise<boolean> {
  await loading;
  const rs = useRecipeStore.getState();
  if (!rs.dir) return false;
  const text = await readOrNull(joinPath(rs.dir, RECIPE_AUTOSAVE));
  if (text === null) return false;
  let raw: { defaultName?: unknown; recipes?: unknown };
  try {
    raw = JSON.parse(text) as typeof raw;
  } catch {
    return false;
  }
  if (!Array.isArray(raw.recipes)) return false;
  const idOfFile = new Map<string, string>();
  for (const [id, f] of rs.savedFiles) idOfFile.set(f, id);
  const recipes: RecipeEntry[] = [];
  for (const item of raw.recipes as Record<string, unknown>[]) {
    if (typeof item?.['name'] !== 'string') continue;
    const file = typeof item['file'] === 'string' ? item['file'] : null;
    recipes.push({
      id: (file && idOfFile.get(file)) || newRecipeId(),
      name: item['name'],
      values: (item['values'] as Record<string, unknown>) ?? {},
      note: typeof item['note'] === 'string' ? item['note'] : undefined,
      graph: graphRefFrom(item['graph']),
      updatedAt: typeof item['updatedAt'] === 'string' ? item['updatedAt'] : null,
    });
  }
  const set: RecipeSet = {
    recipes,
    defaultName:
      typeof raw.defaultName === 'string' && recipes.some((r) => r.name === raw.defaultName)
        ? raw.defaultName
        : null,
  };
  const before = recipeSet();
  applyRecipeSet(set);
  rebaseHistoryRecipes(before, set);
  return true;
}

export async function discardRecipeAutosave(graphPath?: string): Promise<void> {
  if (transport.kind === 'static') return;
  try {
    const dir = graphPath ? await recipeDirOf(graphPath) : useRecipeStore.getState().dir;
    if (dir) await transport.deleteRecipeFile(joinPath(dir, RECIPE_AUTOSAVE));
  } catch {
    /* 删不掉最多下次开图再问一遍 */
  }
}

// ------------------------------------------------------------ 导入、导出（P3.6）

/** 读一个外部配方文件，准备导入。名字取文件里的 name（没有就用文件名）。 */
async function readRecipeForImport(path: string): Promise<RecipeEntry> {
  const text = await transport.readRecipeFile(path);
  const parsed = (await parseRecipes([{ name: stemOf(baseNameOf(path)), text }])).recipes[0]!;
  if ('error' in parsed) throw new Error(`${baseNameOf(path)}：${parsed.error}`);
  return entryFromParsed(parsed);
}

export function recipeFileOwner(): () => boolean {
  const ticket = loadTicket;
  const { doc, filePath, epoch } = useGraphStore.getState();
  const host = holdTransport();
  return () => {
    const current = useGraphStore.getState();
    return (
      ticket === loadTicket &&
      host.current() &&
      current.epoch === epoch &&
      current.doc.id === doc.id &&
      current.filePath === filePath
    );
  };
}

/** 导入：复制进配方目录（存盘时写），重名时让用户改名（P3.6）。返回最终的名字；取消返回 null。 */
export async function importRecipeFrom(path: string, name?: string): Promise<string | null> {
  const owns = recipeFileOwner();
  await loading;
  if (!owns()) return null;
  const entry = await readRecipeForImport(path);
  if (!owns()) return null;
  let final = name ?? entry.name;
  const problem = recipeNameProblem(recipeSet(), final);
  if (problem) {
    const answer = await askText({
      title: '导入配方：换个名字',
      message: `${problem}。给导入的这一份起个名字：`,
      value: final,
      okLabel: '导入',
      validate: (v) => recipeNameProblem(recipeSet(), v),
    });
    if (!answer || !owns()) return null;
    final = answer.value;
  }
  const ok = useGraphStore.getState().addImportedRecipe({ ...entry, name: final });
  return ok ? final : null;
}

/** 导出：把配方按当前格式另存到任意位置（立即写，不进撤销、不改内存里的配方）。 */
export async function exportRecipeTo(name: string, path: string): Promise<void> {
  const doc = useGraphStore.getState().doc;
  const entry = recipeSet().recipes.find((r) => r.name === name);
  if (!entry) throw new Error(`没有配方 ${name}`);
  const { recipes } = await serializeRecipes(doc, [entry]);
  await transport.writeRecipeFile(path, recipes[0]!);
}
