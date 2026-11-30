import type { AutoAmbiguity } from '../../lib/autoconnect';
import type { Mismatch, RecipeEntry, RecipeSet } from '../../lib/recipes';
import type { ComposeResult, SubPath } from '../../lib/subgraph';
import type { ReplacePlan } from '../../lib/replace';
import type { ConnectVerdict } from '../../lib/typecheck';
import type { MigrationAction } from '../../types/execution';
import type { ParamSpec, SnippetDesc } from '../../types/manifest';
import type { GraphDoc, GraphNode, NodeUi, PortRef, SubgraphDef } from '../../types/graph';

/** 一条撤销记录：doc 与内存里的配方集合一起快照（param-recipe K7）—— 改配方值、新建删除配方与改图
 *  进同一个撤销栈，Ctrl+Z 只有一种直觉。当前选着哪个配方不在这里（切换配方不算一步撤销）。 */
export interface HistoryEntry {
  label: string;
  doc: GraphDoc;
  recipes: RecipeSet;
}

export interface PasteResult {
  nodeIds: string[];
  /** 原件 id → 副本 id（粘贴时剪贴板里的 id → 新 id）。 */
  idMap: ReadonlyMap<string, string>;
  /** 没粘的节点的算子 id：当前 core 里没有（子图节点没带定义、这张图里也没有的也算）。 */
  missing: string[];
  /** 没粘的子图节点：粘进去就成了它自己里面套它自己。 */
  recursive: number;
  /** 带来的子图定义与这张图里同 id 的内容不同、另起了 id 与名字的（lib/subgraph 的 mergeSubgraphs）。 */
  renamed: { id: string; from: string; to: string }[];
}

/** 拖入节点 / 插入片段之后自动连线的结果（m8-plan L13 / L14）。 */
export interface AutoConnectResult {
  nodeIds: string[];
  /** 自动连上的边数。 */
  wired: number;
  /** 有多个候选、没有连的那些输入。 */
  ambiguous: AutoAmbiguity[];
  /** 片段里引用了、当前 core 没有的算子（这些节点没插进来）。 */
  missing: string[];
}

export interface GraphState {
  doc: GraphDoc;
  filePath: string | null;
  dirty: boolean;
  /** 最近一次存盘（或打开）时的那份 doc。dirty = doc 不是它：撤销回到保存点时 dirty 复原（P1.6）。
   *  比的是对象身份 —— 撤销栈存的就是整份快照，回到保存点拿回来的正是同一个对象。 */
  savedDoc: GraphDoc | null;
  /** 「换了一整张图」的计数：newDoc / loadDoc 各加一。画布的动效差分（docs/motion-plan.md N1）
   *  靠它区分「编辑」与「打开文件」—— 打开一张图不该满屏播进场。不进撤销栈、不进文件。 */
  epoch: number;

  past: HistoryEntry[];
  future: HistoryEntry[];

  /** 事务开始时的快照。null 表示当前没有进行中的事务。 */
  pendingSnapshot: GraphDoc | null;
  /** 同一个事务开始时的配方集合（K7：拖着滑块改的可能是配方里的值）。 */
  pendingRecipes: RecipeSet | null;

  /** 最近一次被拒绝的操作原因，给 UI 弹提示用。 */
  lastRejection: string | null;

  /** 拓扑锁（宿主的「流程调试页」，LyFlowEditor 的 topologyLocked）：增删节点与连线、换算子、子图合成 / 解散 / 展开、
   *  静音、图参数与图级输出的结构都拒绝（返回各自的「没做」、写 lastRejection），只留调参、配方、挪位置与运行。
   *  拦在 store 而不只是藏界面：快捷键、粘贴、右键、拖线都走这里。 */
  topologyLocked: boolean;
  /** 锁上时清空撤销 / 重做栈：撤销只走得到锁上之后的调参，回不到锁之前的结构改动。 */
  setTopologyLocked(locked: boolean): void;

  // -- 事务 ---------------------------------------------------------------
  /** 拖动/滑块这类连续操作：开始时拍一张，结束时整体记一条撤销。 */
  begin(): void;
  /** 收尾一段事务。不给 label 就按这段里实际改了什么起名（「修改 体素 · 体素边长」「移动 3 个节点」）。 */
  commit(label?: string): void;
  /** 放弃这段事务：doc 与配方集合回到 begin 那一刻，不记撤销（拖框拖到一半按 Esc）。 */
  abort(): void;
  /** 一次走好几步（撤销历史列表里点一行）：负数撤销、正数重做，到头就停。返回实际走了几步（带符号）。 */
  travel(steps: number): number;
  /** 一个手势里的几个动作记成一条撤销（删掉选中的节点与连线、加节点再接上……）：fn 里照常调各个动作。
   *  外面已经有事务（拖动中、外层的 batch）就并进那一条，由开它的那一方记；fn 里调 cancel() 撤回 fn
   *  做的全部改动、不记撤销。以前这些手势记成好几条，Ctrl+Z 一次只撤回一半。 */
  batch<T>(label: string, fn: (cancel: () => void) => T): T;

  // -- 语义化动作 ---------------------------------------------------------
  addNode(opId: string, position: { x: number; y: number }): string | null;
  /** 拖入节点：加节点 + 按类型自动连线（L13），整个算一条撤销。界面的三种加节点方式都走它；
   *  addNode 保持「只加节点」，脚本与验收用它精确搭图。 */
  addNodeAuto(opId: string, position: { x: number; y: number }): AutoConnectResult;
  /** 插入片段：带自动连线的粘贴（L14）。插完是普通节点，没有展开 / 收回。 */
  insertSnippet(snippet: SnippetDesc, at: { x: number; y: number }): AutoConnectResult;
  /** 返回连带删掉的图级输出名（它们指着被删的节点）。 */
  deleteNodes(ids: readonly string[]): string[];
  /** 删节点并把上下游接回去（规则同静音透传，lib/autoconnect 的 healPlan）。一条撤销。 */
  deleteNodesHealing(ids: readonly string[]): {
    wired: number;
    unresolved: number;
    dropped: string[];
  };
  moveNodes(moves: readonly { id: string; position: { x: number; y: number } }[]): void;
  /** at：节点所在的层级，不给 = 当前层级（ui.path）。参数面板展开进子图定义时给的是那一层的路径。 */
  setParam(nodeId: string, name: string, value: unknown, at?: SubPath): void;
  /** 同一个参数一次写进几个节点（多选时的检查器）。每个节点照 setParam 的路由（被图参数绑定的改图参数、
   *  选着配方时记一笔），整体一条撤销；已经在外层事务里（数字框拖动的 begin / commit）就并进去。 */
  /** value 给函数时按每个节点此刻的值算（多选里的相对改法）：先全读出来再写 —— 两个节点绑着同一个图参数时只改一次。
   *  算出来没变的节点不写；一个都没变就不记撤销。 */
  setParamMany(nodeIds: readonly string[], name: string, value: unknown): void;
  setNodeUi(nodeId: string, patch: Partial<NodeUi>): void;
  connect(from: PortRef, to: PortRef): ConnectVerdict;
  disconnect(edgeIds: readonly string[]): void;
  /** payload.subgraphs：剪贴板带来的子图定义（另一张图里复制的子图节点），按 mergeSubgraphs 并进来、与节点同一条撤销。 */
  pasteNodes(
    payload: { nodes: GraphNode[]; edges: GraphDoc['edges']; subgraphs?: GraphDoc['subgraphs'] },
    at: { x: number; y: number },
  ): PasteResult;

  /** 静音（交互清单 P1 #25）。是执行语义，所以进 doc、进撤销栈。 */
  setBypass(ids: readonly string[], value: boolean): void;
  /** 把参数恢复成 from 那一份里的（调参记录的「恢复这组参数」）：两边都有、算子没换的节点（子图定义里的按定义对上）
   *  逐个参数按有效值恢复、恢复静音，图参数恢复基础值；那时绑着图参数、后来图参数删掉了的，把那时的值写回节点。
   *  现在或那时由图参数 / 子图参数提供的参数不动（节点上写值会冲突，那时的值也不在节点上），算子已不声明的也不动 ——
   *  这两种记在 skipped（拓扑锁着时静音不恢复，也记在这里）。节点不增不删、连线不动。run 是那次运行的图参数取值（params）与配方（recipeId，老记录只有名字
   *  recipe；null 为基础）：给了 params 且那次就是现在选着的配方时，把该配方里的值改到让每个图参数的有效值与
   *  run.params 一样（也计入 changed，一个图参数只算一处，与 doc 的改动同一条撤销）；否则配方不动。一条撤销；changed 为 0 时不记。 */
  restoreParams(
    from: GraphDoc,
    label: string,
    run?: {
      params?: Readonly<Record<string, unknown>> | undefined;
      recipe?: string | null | undefined;
      recipeId?: string | null | undefined;
    },
  ): { changed: number; skipped: number };
  /** 折叠：只显示标题与已连端口。纯 UI，但存进文件里下次打开还在。 */
  setCollapsed(ids: readonly string[], value: boolean): void;
  renameNode(id: string, title: string | null): void;
  /** 把一条边改接到别的输入端口（#19 拖离输入端后重新落点）。 */
  reconnectEdge(edgeId: string, to: PortRef): ConnectVerdict;
  /** 把一个节点插到一条边中间（#21 / #24 双击连线）。 */
  insertOnEdge(edgeId: string, nodeId: string, inPort: string, outPort: string): boolean;
  /** 自动布局的落点。整段算一条撤销记录（E8）。 */
  applyLayout(moves: readonly { id: string; position: { x: number; y: number } }[]): void;
  /** 打开文件时缺坐标的自动布局（E8）：不记撤销、不算改动 —— 当成文件本来就排成这样（2026-10-04 拍板：
   *  打开时的自动布局不算一步撤销）。顶层的节点；只在刚 loadDoc 完、还没有别的改动时用。 */
  layoutLoaded(moves: readonly { id: string; position: { x: number; y: number } }[]): void;
  /** 原地复制选中节点（Ctrl+D）。keepInputs：副本的输入接到原件的同一个上游、输出空着（Shift+D，并排调两组参数比一比）；
   *  在子图里，从子图入口进来的那几条（不是边，是 inputs[].to）也接上。一条撤销。 */
  duplicateNodes(ids: readonly string[], opts?: { keepInputs?: boolean }): PasteResult;
  /** 把 C++ 给的迁移动作写回 doc（ADR-0008）。返回真正改动的节点数。 */
  /** relayout 给了、迁移又往图里加了节点时，在同一步里按它重排（打开一张一个坐标都没有的图时：加出来的节点按 near 摆，
   *  会压在刚排好的那一列上）。 */
  applyMigrations(
    actions: readonly MigrationAction[],
    relayout?: (doc: GraphDoc) => readonly { id: string; position: { x: number; y: number } }[],
  ): number;

  // -- 子图（ADR-0010）-----------------------------------------------------
  /** 把选中的节点合成一个子图。返回新节点与子图的 id。 */
  composeSubgraph(ids: readonly string[]): ComposeResult | null;
  /** 解散一个子图节点，内容内联回本层。返回内联出来的节点 id。 */
  dissolveSubgraph(nodeId: string): string[];
  /** 把这一层的一个节点换成别的算子（右键「换成别的算子…」）：id、位置、标题、静音照旧，连线、参数、绑定按
   *  lib/replace 的规则能留的留下。一条撤销。换不了（子图出口会断、算子不存在）返回 null 并写 lastRejection。 */
  replaceNodeOp(nodeId: string, opId: string): ReplacePlan | null;
  /** 库算子「展开为内联子图」：def 是 core 给的库定义（transport.getLibraryDefinition）。
   *  一条撤销。返回新子图的 id；不是库算子时 null、什么都不改。 */
  inlineLibrary(nodeId: string, def: SubgraphDef): string | null;
  // -- 顶层图参数（param-recipe P1.3）：每个都是一次撤销 ---------------------
  /** 「纳入配方」= 提升为图参数（K2）：当前有效值成为 default，节点上的显式值删除，加一条 bind；
   *  规格从被绑定目标的声明抄（P1.1）。在子图里调就做整条提升链（内参 → 子图参数 → 这个实例上
   *  绑成图参数），同一子图的其它实例以当前值作默认值、行为不变。返回图参数名。 */
  promoteToGraphParam(nodeId: string, paramName: string, at?: SubPath): string | null;
  /** 把当前层的一个参数也绑到已有的图参数上（子图里同样走提升链）。它的值从此取图参数的值。 */
  bindToGraphParam(name: string, nodeId: string, paramName: string): boolean;
  /** 解除一条绑定（bind 是 `节点.参数`）：把图参数当前的有效值写回节点，行为不变。 */
  unbindFromGraphParam(name: string, bind: string): void;
  /** 删掉图参数：当前有效值写回它绑定的每一个目标，行为不变。 */
  removeGraphParam(name: string): void;
  /** 改名。名字规则见 graphParamNameProblem；不合法时返回 false 并写 lastRejection。 */
  renameGraphParam(name: string, next: string): boolean;
  /** 改「基础」值（default）。滑块拖动时在 begin/commit 里合成一条撤销。 */
  setGraphParamDefault(name: string, value: unknown): void;
  /** 改规格（label、限位、单位、group……）。patch 里值为 undefined 的键删掉。 */
  setGraphParamSpec(
    name: string,
    patch: { [K in keyof Omit<ParamSpec, 'type' | 'default'>]?: ParamSpec[K] | undefined },
  ): void;
  /** 在被图参数绑定的那一行上编辑（P1.4 / K6）：选着配方写进配方，选着「基础」写 default。
   *  P1 当前配方恒为「基础」。setParam 命中被绑定的参数时也走这里 —— 不再写成节点上的显式值。 */
  editGraphParamValue(name: string, value: unknown): void;

  // -- 配方（param-recipe P3）：改配方集合的动作都在这里，因为撤销栈在这里（K7）-------------
  /** 在某个配方里写一个值（稀疏：等于基础就删掉这条覆盖）。滑块拖动时在 begin/commit 里合成一条撤销。 */
  setRecipeValue(recipe: string, param: string, value: unknown): void;
  /** 「恢复基础」：删掉这条覆盖（P3.4）。 */
  clearRecipeValue(recipe: string, param: string): void;
  /** 「写回基础」：把这个配方的值写进 default，再删掉这条覆盖（P3.4）。一次撤销。 */
  writeRecipeValueToBase(recipe: string, param: string): void;
  /** 矩阵的「复制选中 → 配方」（P3.5）：目标配方里这些参数的有效值变成给定的值。返回真正改了几格。 */
  copyRecipeCells(cells: readonly { param: string; value: unknown }[], target: string): number;
  /** 新建配方：空的，或复制 copyFrom 的值（P3.6）。名字不合法返回 false 并写 lastRejection。 */
  createRecipe(name: string, copyFrom?: string | null): boolean;
  renameRecipe(name: string, next: string): boolean;
  deleteRecipe(name: string): void;
  /** 设为默认（index.json 的 default；打开图时选它）。null = 取消默认。 */
  setDefaultRecipe(name: string | null): void;
  /** 导入一个外部配方（已经读好、名字已经定好）。存盘时写进配方目录。 */
  addImportedRecipe(entry: RecipeEntry): boolean;
  /** 按失配报告的建议修（单条或整份，P3.7）。一次撤销。 */
  fixRecipe(name: string, items: readonly Mismatch[]): void;
  /** 用磁盘上的版本替换这几个配方（存盘前发现文件被外部修改、用户选「重新载入」）。一次撤销。 */
  replaceRecipes(label: string, next: RecipeSet): void;
  /** K6 ② 的「改为只在本配方生效」：刚才在基础上的那次改动撤回、这个参数纳入配方（default = 改之前的值）、
   *  新值写进当前配方。整个是一次撤销。返回新图参数名。 */
  moveBaseEditToRecipe(key: string): string | null;

  /** 把当前子图里某个内参提升成对外参数（F4）。返回外参名。 */
  promoteParam(nodeId: string, paramName: string, at?: SubPath): string | null;
  /** 取消提升。内参回到可编辑，值保持提升时的那个。at 同 setParam。 */
  unpromoteParam(paramName: string, at?: SubPath): void;
  renameSubgraph(subgraphId: string, name: string): void;

  // -- 图级输出（ADR-0017）-------------------------------------------------
  /** 把一个端口标成图级命名输出。名字重了自动加后缀，返回最终用的名字；拓扑锁着时返回空串。 */
  markGraphOutput(ref: PortRef, name?: string): string;
  removeGraphOutput(name: string): void;

  // -- 历史 ---------------------------------------------------------------
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;

  // -- 文档 ---------------------------------------------------------------
  newDoc(): void;
  loadDoc(doc: GraphDoc, path: string | null): void;
  /** 存盘成功。doc 是真正写下去的那一份（存盘是异步的，期间用户可能又改了）；不给就是当前的。 */
  markSaved(path: string, doc?: GraphDoc): void;
  /** 从自动备份恢复出来的图：内容不在盘上，算没保存（标题带 *、关窗口会问）。保存点清空 —— 撤销回不到「已保存」。 */
  markUnsaved(): void;
  setName(name: string): void;
  clearRejection(): void;
}

/** 提交了一步：记进撤销栈的那一下（单步动作、拖动松手的 commit、batch），或者撤销 / 重做 / 跳到历史里某一步。
 *  before / after 是这一步前后的 doc 与配方集合（after 时配方已经应用好了）。拖动的中间帧、没改动的 commit、
 *  换图都不算。自动运行（lib/preview 的 autoRunOnCommit）靠它知道「改完了一处参数」。 */
export interface CommittedChange {
  kind: 'edit' | 'undo' | 'redo' | 'travel';
  before: { doc: GraphDoc; recipes: RecipeSet };
  after: { doc: GraphDoc; recipes: RecipeSet };
}
