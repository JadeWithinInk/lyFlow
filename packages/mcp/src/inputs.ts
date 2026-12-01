import { z } from 'zod';

export const MAX_FAILURES = 20;

export const graphInput = {
  graphParams: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('顶层图参数取值：default ← recipe ← graphParams；绑定参数通过这里修改'),
  set: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('本次节点参数覆盖，键为 <节点>.<参数>；绑定参数请用 graphParams'),
  recipe: z.string().optional().describe('配方文件路径；取值可由 graphParams 覆盖'),
  graph: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('内联的 GraphDoc。与 graphPath 二选一'),
  graphPath: z
    .string()
    .optional()
    .describe('本地图文件路径。MCP 进程读它并把 doc 发给后端；与 graph 二选一'),
  baseDir: z.string().optional().describe('后端解析相对路径参数的基准目录，相对后端工作区根'),
};

export const cliSamples = {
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

export const failuresLimitField = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe(`失败清单回传几条，0 表示只给 samplesPath / rowsPath 不回传，默认 ${MAX_FAILURES}`);

export const RECIPE_FIELD = z
  .string()
  .optional()
  .describe(
    '配方文件路径（<名字>.lyflow-recipe.json，list_recipes 给的 file）。图参数取「default ← 配方」；' +
      '失配 ①多出 ②类型不符 ③越界 时不跑并报错，④规格变了只在返回里提示。需要 LYFLOW_CLI',
  );
