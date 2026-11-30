// 由 packages/contract/scripts/generate.mjs 从 schema/operator-manifest.schema.json 生成，不要手改。

import type { SnippetEdge, SnippetNode, SnippetPorts } from './snippet.js';

/**
 * C++ 算子注册表导出的全量描述。前端据此生成节点面板、参数表单与类型校验，不硬编码任何算子。
 */
export interface OperatorManifestBundle {
  schemaVersion: 1;
  /**
   * 生成方标识，如 lyflow-core/0.1.0
   */
  generatedBy?: string;
  /**
   * 端口类型表。V1 规则：精确匹配 + Any 通配 + castableTo 显式转换。不做泛型。
   */
  types: PortType[];
  /**
   * Bundle 声明（m8-plan L1/L2）：一根线带一组有名字的字段。端口类型写作 Bundle<kind>，类型检查只认 kind 相等；执行器在算子写出这种端口时按 fields 查字段齐不齐、类型对不对，不符报 contract_violation。没有包声明时整段不出现。
   */
  bundles?: BundleDesc[];
  operators: OperatorDesc[];
  /**
   * 注册了的「文本 → 图」导入器（ADR-0017）。前端据此列出「导入…」，不硬编码格式名。没有任何导入器时这一项不出现。
   */
  importers?: Importer[];
  /**
   * 算子包随附的片段（m8-plan L14）：一组节点 + 边 + 对外端口提示，插入就是带自动连线的粘贴。节点与边的写法与 GraphDoc 相同，文件格式见 schema/snippet.schema.json。没有任何片段时这一项不出现。
   */
  snippets?: ManifestSnippet[];
}

export interface BundleDesc {
  /**
   * 全局唯一，用 . 分命名空间，例如 gap.ScanPair。
   */
  kind: string;
  label?: string;
  doc?: string;
  /**
   * 声明它的算子包，与 operator.pack 同一口径。
   */
  pack?: string;
  /**
   * 有序字段表。结果仓、C ABI、事件、summary 与图输出按 <port>.<field> 寻址。
   */
  fields: BundleField[];
}

export interface PortType {
  name: string;
  /**
   * 端口与连线着色。零成本的可读性提升，M0 就做。
   */
  color: string;
  /**
   * 可隐式转换到的类型。
   */
  castableTo?: string[];
  doc?: string;
}

export interface OperatorDesc {
  /**
   * 全局唯一，用 . 分命名空间，如 filter.voxel_grid
   */
  id: string;
  version: Semver;
  /**
   * 算子来自哪个算子包，「名字」或「名字@版本」。core 自带的算子没有这一项。前端不解释它（ADR-0014）。
   */
  pack?: string;
  /**
   * 旧 id，用于重命名后自动重定向。
   */
  aliases?: string[];
  label: string;
  /**
   * 用 / 分层，决定搜索面板的树形结构。
   */
  category: string;
  keywords?: string[];
  doc?: string;
  inputs: Port[];
  outputs: Port[];
  params: Param[];
  capabilities?: Capabilities;
}

export interface Port {
  name: string;
  /**
   * 必须出现在 types 表中，或写成 Bundle<kind>（kind 在 bundles 里声明；裸的 Bundle 不能当端口类型）。
   */
  type: string;
  label?: string;
  doc?: string;
  /**
   * 仅对 inputs 有意义。
   */
  required?: boolean;
  /**
   * 仅对 inputs 有意义（ADR-0016）。上游失败时本节点不被连坐成 cancelled，而是在这个端口上收到一个 Error 值。
   */
  acceptsError?: boolean;
  /**
   * 仅对 inputs 有意义（ADR-0016）。这个端口的上游闭包不进初始计划，算子 compute 返回 Demand 时才被调度。
   */
  lazy?: boolean;
  contract?: PortContract;
  /**
   * 一份样例值（m6-plan H8），任意 JSON。Record 端口尤其需要：只有 type 字串的话，「data.inlierCount 到底存不存在」得翻算子实现才知道。不是 JSON Schema，也不参与任何校验 —— 它只回答「这里长什么样」。
   */
  example?: unknown;
}

/**
 * 端口契约（ADR-0024）。**只有四种键**，刻意不做表达式语言 —— 与 condition 同一条原则：需要更复杂的判断通常说明这个算子该拆了。执行器在**输入绑定时**检查（bypass 透传与 Error 值不检查），违反报 contract_violation 并进 run summary 的 contractViolations。没声明契约的端口一行检查都不跑。
 */
export interface PortContract {
  /**
   * 元素数：点云 = 点数，Indices = 下标个数，Tensor = 元素总数，Image = 像素数，其余 = 1。eq 与 min/max 只能选一种写法。
   */
  elementCount?: {
    eq?: number;
    min?: number;
    max?: number;
  };
  /**
   * PointCloud 的坐标 / Tensor 的元素 / Image 的像素（只有 f32 才可能不有限）/ Measurement 的值必须全是有限的。只能写 true —— `false` 读起来像「这里允许 NaN」，而那是**没有契约**。O(n) 一遍，只在声明了它的端口上跑。
   */
  finite?: true;
  /**
   * 张量形状，-1 表示这一维随便。只对 Tensor 与 Image 端口有意义；图像按 [高, 宽, 通道] 读，「要灰度图」写 [-1, -1, 1]。
   */
  shape?: number[];
  /**
   * Record 的 type 字串。只对 Record 端口有意义。
   */
  recordType?: string;
}

export interface Importer {
  /**
   * 传给 lyflow_import 的第一个参数。
   */
  kind: string;
  label: string;
  doc?: string;
  /**
   * 来自哪个算子包。core 自带的没有这一项。
   */
  pack?: string;
}

/**
 * 算子的一个参数：名字 + 一份参数规格。规格那一半（paramSpec）也是 GraphDoc 顶层图参数的声明格式（param-recipe P1.1），两处共用一份定义。
 */
export type Param = ParamSpec &
  Required<Pick<ParamSpec, 'type' | 'default'>> & {
    name: string;
  };

/**
 * 参数规格（不含 name，全部字段可选）。算子参数与顶层图参数共用；哪些字段必填由引用方决定。
 */
export interface ParamSpec {
  /**
   * 决定前端渲染哪个控件。新增类型 = 前端加一个 case。
   */
  type?: ParamType;
  label?: string;
  doc?: string;
  /**
   * 任意 JSON 值，需与 type 匹配。GraphDoc 稀疏存储时以此为基准。
   */
  default?: unknown;
  /**
   * 参数分组标题。
   */
  group?: string;
  /**
   * 默认收进折叠区。
   */
  advanced?: boolean;
  min?: number;
  /**
   * 硬边界，超出即非法。
   */
  max?: number;
  softMin?: number;
  /**
   * 滑块范围，可手输超出。
   */
  softMax?: number;
  step?: number;
  unit?: string;
  /**
   * 调参角色；input/geometry/acceptance 默认固定，detection 可搜索。
   */
  tuningRole?: 'input' | 'geometry' | 'detection' | 'acceptance';
  /**
   * 运行期单位来源；非空时不把 unit 当作固定单位。
   */
  unitSource?: string;
  /**
   * 只对 unit = px 有意义：这是一个绝对的像素尺寸（例如输出图的宽高），不是输入图上的距离。预览缩小图像时不跟着换算；它生效（visibleWhen 成立）时，本算子输出的图像回到原图比例（ADR-0028）。
   */
  absolute?: boolean;
  /**
   * vecNf 的分量名，默认 X/Y/Z/W。
   */
  componentLabels?: string[];
  /**
   * enum / flags 的选项。
   */
  options?: EnumOption[];
  placeholder?: string;
  /**
   * string 的校验正则。
   */
  pattern?: string;
  /**
   * text 的行数。
   */
  rows?: number;
  /**
   * path 的文件类型过滤。
   */
  filters?: FileFilter[];
  /**
   * path 的选择模式。
   */
  mode?: 'open' | 'save' | 'dir';
  /**
   * 仅用于 path：允许空路径；依赖输入连线的必填规则仍由算子校验。
   */
  allowEmptyPath?: boolean;
  /**
   * color 是否带 alpha 通道。
   */
  alpha?: boolean;
  visibleWhen?: Condition;
  enabledWhen?: Condition;
  /**
   * 语义标记（m8-plan L15），只有编辑器读。roi = vec4f 的 [xMin, yMin, xMax, yMax]，XY 平面上的一个框，单位按 unit；编辑器在 2D 剖面视图里把它画成可拖、可拉伸的框。unit = px 时是图像上的像素框（左上角原点、y 向下），画在本算子输入的那张图上：算子要有 Image 输入、不另给 roiBackdrop。
   */
  semantic?: 'roi';
  /**
   * 只对 semantic=roi 有意义：框画在 <dir 参数的目录>/<files 参数的每个文件名> 拼起来的云上，或画在 inputs 这几个输入端口上游的结果上（框在那片云的坐标系里，例如模板坐标系）。两种二选一。不给 = 画在节点显示的那片数据云上。
   */
  roiBackdrop?: RoiBackdrop;
}

/**
 * transform 参数的值（docs/operator-manifest.md「transform 与 curve 的值」）：4×4 刚体变换的 16 个数，行主序，与 core 的 Transform 数据类型同一布局 —— 平移在第 4、8、12 个（m[3]、m[7]、m[11]），最后一行 0 0 0 1。编辑器显示成平移 xyz + 旋转 xyz（度，内旋 X→Y→Z，R = Rz·Ry·Rx），可切成 4×4 矩阵。
 */
export type TransformValue = number[];

/**
 * curve 参数的值：控制点 + 插值方式。x 在 [0, 1] 内严格递增、至少两个点（严格递增这一条 schema 表达不了，core 的 checkCurveValue 查）；y 是有限数，声明了 min/max 时 y 也要落在里面。linear = 折线，smooth = 单调三次 Hermite（Fritsch–Carlson）；x 落在首尾控制点之外取端点的 y。取值用 core 的 evaluateCurve（lyflow/manifest.h），编辑器画的是同一条线。
 */
export interface CurveValue {
  points: [number, number][];
  interp?: 'linear' | 'smooth';
}

/**
 * 算子包随附的片段（m8-plan L14），即包目录 snippets/ 下的 *.lyflow-snippet.json（schema/snippet.schema.json），构建时编进包里。
 */
export interface ManifestSnippet {
  id: string;
  label: string;
  category?: string;
  doc?: string;
  pack?: string;
  nodes: SnippetNode[];
  edges?: SnippetEdge[];
  ports?: SnippetPorts;
}

/**
 * 有意做得很弱：只支持对同节点其他参数的等值/包含判断，不是通用表达式引擎。需要复杂逻辑说明算子该拆了。
 */
export interface Condition {
  param: string;
  eq?: unknown;
  ne?: unknown;
  in?: unknown[];
}

export interface Capabilities {
  /**
   * 支持中途取消 → 可用于 live preview。协作式：算子要在自己的循环里轮询。PCL 之类第三方算法一旦进去就出不来，这类算子必须如实填 false，否则前端会承诺一个做不到的 Esc。
   */
  cancellable?: boolean;
  /**
   * 支持降级质量的快速预览。
   */
  previewable?: boolean;
  /**
   * 同输入同输出 → 可参与缓存。
   */
  deterministic?: boolean;
}

export type Semver = string;

export interface BundleField {
  /**
   * 不能含 '.'：<port>.<field> 靠它分隔。
   */
  name: string;
  /**
   * types 表里的具体类型；不能是 Any、Error，也不能是另一个 Bundle（L1 不嵌套）。
   */
  type: string;
  doc?: string;
}

/**
 * 决定前端渲染哪个控件。新增类型 = 前端加一个 case。
 */
export type ParamType =
  | 'bool'
  | 'int'
  | 'float'
  | 'vec2f'
  | 'vec3f'
  | 'vec4f'
  | 'enum'
  | 'flags'
  | 'string'
  | 'text'
  | 'path'
  | 'color'
  | 'transform'
  | 'curve';

export interface EnumOption {
  value: string | number;
  label: string;
  doc?: string;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

/**
 * 只对 semantic=roi 有意义：框画在 <dir 参数的目录>/<files 参数的每个文件名> 拼起来的云上，或画在 inputs 这几个输入端口上游的结果上（框在那片云的坐标系里，例如模板坐标系）。两种二选一。不给 = 画在节点显示的那片数据云上。
 */
export interface RoiBackdrop {
  /**
   * 本算子一个 path 参数的名字。
   */
  dir?: string;
  /**
   * 本算子PointCloud/Profile输入端口或已声明Bundle的一层采样字段路径（如templates.left）：底图取实际上游运行结果。与dir/files二选一。
   */
  inputs?: string[];
  /**
   * 本算子 string / path 参数的名字。
   */
  files?: string[];
  /**
   * 同一底图的这组框在编辑器切换条上的名字（m8-plan L20），例如「模板 2」。
   */
  label?: string;
  /**
   * 本算子一个 string 参数的名字：切换条上的名字后面接上它的当前值（「模板 2 · f2」）。
   */
  labelParam?: string;
}
