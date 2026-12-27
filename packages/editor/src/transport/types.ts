// 传输层抽象：让 UI 代码不知道自己跑在 Tauri 里、浏览器里还是 HTTP 后端上。
// 三个实现（tauri / http / static）各自一个文件，这里只有契约。

import type { GridOptions, SceneSpec } from '@lyflow/visualization';
import type { CoreInfo, OperatorManifestBundle, SnippetDesc } from '../types/manifest';
import type { GraphDoc, SubgraphDef } from '../types/graph';
import type { Mismatch, ParsedRecipe, RecipeGraphRef } from '../lib/recipes';
import type {
  CacheStats,
  EvictResult,
  ExecutionEvent,
  GraphDiagnostic,
  OutputInfo,
  RunOutputs,
  PlanNode,
} from '../types/execution';

export type TransportKind = 'tauri' | 'http' | 'static';

export type Unlisten = () => void;

export interface RuntimeCapabilities {
  schemaVersion: 1;
  resultBindings?: boolean;
  cloudSampling?: 'ordered-stride-v1';
  frames?: boolean;
  sessions?: boolean;
}

export interface RunBindings {
  schemaVersion: 1;
  type: 'lyflow.RunBindings.v1';
  runId: string;
  entries: {
    nodeId: string;
    port: string;
    type: string;
    elementCount: number;
    byteSize: number;
    sourceCloudId?: string;
    recordType?: string;
    virtual?: boolean;
  }[];
  missing: { nodeId: string; port: string }[];
}

/** `load_graph` 的回包：原图，不改写。需要迁移的节点由实时校验报出（kind=migration），用户手动修改。 */
export interface LoadedGraph {
  doc: GraphDoc;
}

/** 热重载换代（ADR-0009）。当前 doc 不动，manifest store 整份替换。 */
export interface ManifestUpdated {
  generation: number;
  manifest: OperatorManifestBundle;
  operatorCount: number;
}

export interface CoreReloadFailed {
  problems: string[];
  generation: number;
}

export interface RecentEntry {
  path: string;
  openedAt: number;
}

/** 随包附带的示例。打开时图和数据一起复制到用户目录，path 是副本里的图文件，copied 为 false 时还没复制过。 */
export interface ExampleInfo {
  id: string;
  title: string;
  description: string;
  path: string;
  copied: boolean;
}

/** 一次运行的选项。preview 会让源算子先抽稀（ADR-0011）。 */
export interface RunOptions {
  targets?: string[] | undefined;
  /** 只运行这些节点（docs/node-run-plan.md R1–R3）：id 语义与 targets 相同（展开后的路径，
   *  子图节点收编整棵子树）。给了它后端就忽略 targets；不在里面的上游只许命中缓存，缺一个
   *  就整次失败（run_finished 的 upstream_not_ready）。
   *  它们自己照常查缓存（修订一 V1），要真跑一遍另给 force。与 `mode: "preview"` 不组合。 */
  isolate?: string[] | undefined;
  /** 强制重算这些节点（修订一 V1）：跳过缓存、真跑、结果覆盖写回。id 语义同 targets，
   *  可与 targets、isolate、preview 组合。 */
  force?: string[] | undefined;
  mode?: 'full' | 'preview' | undefined;
  previewMaxPoints?: number | undefined;
  previewBudgetMs?: number | undefined;
  /** 宿主已经加载好的点云会话 id。给了它，后端就把那对云注入
   *  `gap.load_profile_pair` 的端口，图里的路径参数一个字不用改（见
   *  `LyFlowEditorProps.sceneId`）。 */
  sceneId?: string | null | undefined;
  /** 顶层图参数的取值 { 名字: 值 }（param-recipe K3）：编辑器合成的「default + 当前配方覆盖」，
   *  后端原样交给 C ABI 的 `params_json`（HTTP 桩转成 CLI 的 `--param`）。不给 = 全用 default。 */
  params?: Record<string, unknown> | undefined;
}

/** 库算子目录的状态（ADR-0010）。 */
export interface LibraryStatus {
  dirs: string[];
  count: number;
  problems: string[];
}

/** 库目录的设置（设置界面用，docs/library-dirs.md）。 */
export interface LibrarySettings {
  /** 「保存到库」写进的目录（app data 下的 library/）。 */
  defaultDir: string;
  /** 设置里加的目录，可增删；app 与 CLI 读同一份。 */
  extraDirs: string[];
  /** 环境变量 LYFLOW_LIBRARY_DIRS 里的目录，只读。 */
  envDirs: string[];
  /** false = 目录由宿主配置（或宿主没有库目录），这里改不了。 */
  editable: boolean;
}

export interface LibraryRefresh {
  status: LibraryStatus;
  manifest: OperatorManifestBundle;
}

export interface PythonRuntimeConfig {
  executable: string;
  packagePaths: string[];
  timeoutMs: number;
}

export interface PythonNodeProblem {
  path: string;
  message: string;
  traceback?: string;
}

export interface PythonRuntimeStatus extends PythonRuntimeConfig {
  configured: boolean;
  ready: boolean;
  operatorCount: number;
  problems: PythonNodeProblem[];
  pythonVersion?: string;
  numpyVersion?: string;
}

export interface PythonSettings {
  supported: boolean;
  editable: boolean;
  config: PythonRuntimeConfig;
  status: PythonRuntimeStatus;
}

export interface PythonRefresh {
  status: PythonRuntimeStatus;
  manifest: OperatorManifestBundle;
}

export interface LibraryMeta {
  id: string;
  category?: string;
  keywords?: string[];
  version?: string;
}

/** `<file>~` 备份与正文的比较结果。newer = 上次多半是崩溃退出的。 */
export interface BackupStatus {
  exists: boolean;
  newer: boolean;
  backupModified: number | null;
  fileModified: number | null;
}

/** 配方目录里的一个文件（param-recipe P3.2）。modified 是毫秒时间戳，拿不到是 null。 */
export interface RecipeDirEntry {
  name: string;
  modified: number | null;
}

/** 列配方目录的回包。目录还不存在（图旁边从没建过配方）时 exists = false、files 为空，不是错误。 */
export interface RecipeDirListing {
  exists: boolean;
  /** 只列配方相关的文件：`*.lyflow-recipe.json`、`index.json`、`autosave~.json`。 */
  files: RecipeDirEntry[];
}

/** 配方规则请求里的图：只看 id 与顶层图参数。 */
export interface RecipeRulesGraph {
  id: string;
  params: GraphDoc['params'];
}

/** 配方规则请求里的一个配方（内存里的 RecipeEntry 去掉 id）。 */
export interface RecipeRulesEntry {
  name?: string;
  values: Readonly<Record<string, unknown>>;
  note?: string | undefined;
  graph: RecipeGraphRef | null;
  updatedAt?: string | null;
}

/** 配方规则（docs/recipe.md）。规则只在 Rust 实现一份：Tauri 的 `recipe_rules` 命令，
 *  HTTP 的 `POST /lyflow/recipes/rules`（宿主经 `lyflow recipe-rules`）。 */
export type RecipeRulesRequest =
  | { op: 'dir'; graphPath: string }
  | { op: 'report'; graph: RecipeRulesGraph; recipes: RecipeRulesEntry[] }
  | { op: 'parse'; files: { name: string; text: string }[]; index?: string | undefined }
  | {
      op: 'serialize';
      graph: RecipeRulesGraph;
      recipes: RecipeRulesEntry[];
      index?: { defaultName: string | null; order: string[] } | undefined;
      now: string;
    };

export interface RecipeRulesResponse {
  /** 图文件旁边的配方目录。 */
  dir: string;
  report: { items: Mismatch[]; blocking: number }[];
  parse: {
    recipes: (ParsedRecipe | { error: string })[];
    index: { defaultName: string | null; order: string[] } | null;
  };
  serialize: { recipes: string[]; index: string | null };
}

/** SceneSpec 出 SVG。渲染只在 Rust 实现一份：Tauri 的 `render_svg` 命令，
 *  HTTP 的 `POST /lyflow/render`（宿主经 `lyflow render`）。 */
export type RenderRequest =
  | { op: 'scene'; scene: SceneSpec }
  | { op: 'overlay'; scene: SceneSpec; width: number; height: number }
  | { op: 'grid'; scenes: SceneSpec[]; options?: GridOptions | undefined };

export interface Transport {
  readonly kind: TransportKind;
  getRuntimeCapabilities?(): Promise<RuntimeCapabilities>;
  getRunBindings?(runId: string): Promise<RunBindings>;
  getManifest(): Promise<OperatorManifestBundle>;
  getCoreInfo(): Promise<CoreInfo>;
  saveGraph(path: string, doc: GraphDoc): Promise<void>;
  loadGraph(path: string): Promise<LoadedGraph>;

  /** 权威校验（C++ 侧），返回全部诊断。params 同 RunOptions.params：校验的是这组取值下的图（K5）。 */
  validateGraph(
    doc: GraphDoc,
    graphPath: string | null,
    params?: Record<string, unknown>,
  ): Promise<GraphDiagnostic[]>;
  /** 编译一次但不执行。stale 标记的唯一权威（ADR-0007）。params 同 RunOptions.params。 */
  planGraph(
    doc: GraphDoc,
    graphPath: string | null,
    targets?: string[],
    params?: Record<string, unknown>,
  ): Promise<PlanNode[]>;
  clearCache(): Promise<void>;
  /** 按「图 + 节点」清缓存（v12）。给的是节点，cacheKey 由 core 算（ADR-0007）；
   *  downstream 连同全部下游。预览命名空间里的结果不动。 */
  evictCache(
    doc: GraphDoc,
    graphPath: string | null,
    nodeIds: string[],
    downstream: boolean,
    params?: Record<string, unknown>,
  ): Promise<EvictResult>;
  cacheStats(): Promise<CacheStats>;
  /** 启动一次运行，返回 runId。状态走 `onExecutionEvent`。 */
  runGraph(doc: GraphDoc, graphPath: string | null, options?: RunOptions): Promise<string>;
  cancelRun(runId: string): Promise<void>;
  getOutputInfo(runId: string, nodeId: string): Promise<OutputInfo[]>;
  /** 图级命名输出（ADR-0017）。宿主与验收脚本按名字取值，不认节点 id。 */
  getRunOutputs(runId: string): Promise<RunOutputs>;
  /** 点云走二进制，绝不 JSON（ADR-0006）。 */
  getOutputCloud(
    runId: string,
    nodeId: string,
    port: string,
    maxPoints: number,
  ): Promise<ArrayBuffer>;
  getOutputProfile?(runId: string, nodeId: string, port: string): Promise<ArrayBuffer>;
  getOutputTensor(
    runId: string,
    nodeId: string,
    port: string,
    offset: number,
    count: number,
  ): Promise<ArrayBuffer>;
  getOutputIndices(
    runId: string,
    nodeId: string,
    port: string,
    offset: number,
    count: number,
  ): Promise<ArrayBuffer>;
  /** 图像（ABI v15，docs/image-plan.md §5）：第 level 级、从 row 起 rows 行（0 = 到底），LYIM 载荷。
   *  可选：比 v15 早的宿主没有它，编辑器只显示尺寸与统计量。 */
  getOutputImage?(
    runId: string,
    nodeId: string,
    port: string,
    level: number,
    row: number,
    rows: number,
  ): Promise<ArrayBuffer>;
  /** `onInterrupted`：事件连接断开、连上时各调一次，表示这之前的事件可能没收到。连接不会断的传输不用理它。 */
  onExecutionEvent(cb: (e: ExecutionEvent) => void, onInterrupted?: () => void): Promise<Unlisten>;
  onManifestUpdated(cb: (e: ManifestUpdated) => void): Promise<Unlisten>;
  onCoreReloadFailed(cb: (e: CoreReloadFailed) => void): Promise<Unlisten>;

  getRecentFiles(): Promise<RecentEntry[]>;
  pushRecentFile(path: string): Promise<RecentEntry[]>;
  writeBackup(path: string, doc: GraphDoc): Promise<void>;
  backupStatus(path: string): Promise<BackupStatus>;
  readBackup(path: string): Promise<LoadedGraph>;
  discardBackup(path: string): Promise<void>;
  /** 没存过盘的图的定时备份放在哪：返回一个「正文」路径，备份写在它旁边的 `~`（正文本身从不存在），
   *  之后照样走上面四个。可选：没有这个口（HTTP、静态快照）时没存过盘的图不备份。Tauri：app data 下的
   *  untitled.lyflow.json（lib/autosave.ts）。 */
  untitledBackupPath?(): Promise<string>;
  /** 可选：随包附带的示例（Tauri）。没有这个口的宿主不显示示例。 */
  listExamples?(): Promise<ExampleInfo[]>;
  /** 把示例复制到用户目录（已有副本时保留，reset 时覆盖成原件），返回副本里图文件的路径。 */
  openExample?(id: string, reset: boolean): Promise<string>;

  // ---- 配方。规则经 recipeRules；下面五个只管读写文本与路径约束（docs/recipe.md「路径安全」）：
  // 配方目录（`*.recipes/`）里的 `*.lyflow-recipe.json`、`index.json`、`autosave~.json`，外加任意位置的
  // `*.lyflow-recipe.json`（导入时读、导出时写）。HTTP 后端另外只认工作区里的路径。Static transport 只读、没有规则。
  recipeRules<R extends RecipeRulesRequest>(request: R): Promise<RecipeRulesResponse[R['op']]>;
  listRecipeDir(dir: string): Promise<RecipeDirListing>;
  readRecipeFile(path: string): Promise<string>;
  /** 父目录不在就建。text 必须是一个 JSON 对象的文本（后端解析一遍确认，原样写下）。 */
  writeRecipeFile(path: string, text: string): Promise<void>;
  /** 文件不在不算错。 */
  deleteRecipeFile(path: string): Promise<void>;
  /** 同一个配方目录里改名。目标已经存在时报错（只差大小写的改名除外）。 */
  renameRecipeFile(from: string, to: string): Promise<void>;

  /** 按 RenderRequest 出 SVG 文本。 */
  renderSvg(request: RenderRequest): Promise<string>;

  /** 写一段二进制到磁盘。3D 视图导出 PNG 用它（M3 尾巴 b）。 */
  writeFileBytes(path: string, contents: Uint8Array): Promise<void>;
  getLibraryStatus(): Promise<LibraryStatus>;
  /** 重扫库目录并拿回新 manifest。 */
  refreshLibrary(): Promise<LibraryRefresh>;
  /** 库目录的设置：默认目录、设置里加的、环境变量里的、能不能改。 */
  getLibrarySettings(): Promise<LibrarySettings>;
  /** 写设置里的额外目录并立刻重扫，拿回新 manifest（与 refreshLibrary 同形）。 */
  setLibraryDirs(extraDirs: string[]): Promise<LibraryRefresh>;
  getPythonSettings?(): Promise<PythonSettings>;
  setPythonSettings?(config: PythonRuntimeConfig): Promise<PythonRefresh>;
  refreshPythonNodes?(): Promise<PythonRefresh>;
  /** 把 doc 里的一个子图存成库文件。只有用户确认覆盖同 id 算子后才传 overwrite。 */
  saveAsLibrary(
    doc: GraphDoc,
    subgraphId: string,
    meta: LibraryMeta,
    overwrite?: boolean,
  ): Promise<LibraryStatus>;
  /** 库算子 `lib.<id>` 的定义（C ABI v13）：形状同 `doc.subgraphs.<id>`，「展开为内联子图」写进 doc。
   *  找不到（库文件已删、没重扫）返回 null。 */
  getLibraryDefinition(opId: string): Promise<SubgraphDef | null>;
  /** 把一份外部配置导入成 GraphDoc（ADR-0017 的 `lyflow_import`）。 */
  importGraph(kind: string, text: string, baseDir: string | null): Promise<GraphDoc>;

  /** 读一个磁盘上的点云文件，不属于任何一次运行（m8-plan L15：2D 拖框的模板底图）。
   *  相对路径按图文件所在目录解析。可选：宿主不给时编辑器只画框、不画底图。 */
  loadCloudFile?(path: string, graphPath: string | null, maxPoints: number): Promise<ArrayBuffer>;
  /** 用户目录里的片段（m8-plan L14）。算子包随附的在 manifest 里，不走这里。可选。 */
  listSnippets?(): Promise<SnippetScan>;
}

/** `list_snippets` 的回包。snippets 是原样的片段 JSON，编辑器按当前 manifest 过滤。 */
export interface SnippetScan {
  dirs: string[];
  snippets: SnippetDesc[];
  problems: string[];
}
