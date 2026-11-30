// 由 packages/contract/scripts/generate.mjs 从 schema/graph-doc.schema.json 生成，不要手改。

import type { ParamSpec, Semver } from './operator-manifest.js';

/**
 * LyFlow 图文档。唯一真实数据源：前端状态、磁盘文件、传给 C++ 的载荷都是它。
 */
export interface GraphDoc {
  schemaVersion: 1;
  /**
   * ULID。文件重命名后仍可追踪。
   */
  id: string;
  name?: string;
  meta?: {
    createdAt?: string;
    modifiedAt?: string;
    /**
     * 写入方标识，如 lyflow/0.1.0
     */
    app?: string;
    [k: string]: unknown;
  };
  nodes: GraphNode[];
  edges: GraphEdge[];
  /**
   * 预留：节点分组框。
   */
  groups?: GraphGroup[];
  /**
   * 图级命名输出（ADR-0017）。宿主用 lyflow_run_outputs 按名字取值，不认节点 id。子图内部的端口写展开后的路径 id（`outer/inner`）。
   */
  outputs?: {
    [k: string]: GraphOutput;
  };
  /**
   * 顶层图参数（m7-plan J7）。键是参数名，宿主运行时用 --param <名字>=<json> 或 C ABI 的 params_json 按名字传值；不传就用 default。绑定语义与子图 params[].binds 相同：展开期把取值写进被绑定的节点参数，被绑定的参数不得在节点里再显式写值（param_conflict）。
   */
  params?: {
    [k: string]: GraphParam;
  };
  /**
   * 复合算子定义（ADR-0010）。键是 subgraphId，节点用 op: "sub:<subgraphId>" 引用。compile 之前由 C++ 递归展开成平图，执行器/缓存/事件对子图一无所知。
   */
  subgraphs?: {
    [k: string]: SubgraphDef;
  };
  /**
   * 扩展位。读取时保留未知字段，保证向前兼容。
   */
  x?: {
    [k: string]: unknown;
  };
  /**
   * 已废弃：待执行的旧图迁移请求。运行 lyflow migrate <图> --write 迁移后该字段被移除；core 遇到它会报 migration_required。
   */
  contractUpgrade?: unknown;
}

export interface GraphNode {
  id: LocalId;
  /**
   * 对应 OperatorManifest.id；`sub:<subgraphId>` 引用本文档的子图，`lib.<id>` 引用库目录里的子图（ADR-0010）。
   */
  op: string;
  /**
   * 保存时的算子版本，用于迁移提示。
   */
  opVersion?: Semver;
  /**
   * 静音：不调 compute，每个输出取第一个类型兼容且已连线的输入透传。这是执行语义不是 UI 状态，所以不放在 ui 里 —— 一张被 bypass 的图 headless 跑出来必须和 UI 里一样。找不到可透传的源时该输出为空，下游报 bypassed_no_source。
   */
  bypass?: boolean;
  /**
   * 稀疏存储：只记与 manifest 默认值不同的项。
   */
  params?: {
    [k: string]: unknown;
  };
  ui?: NodeUi;
}

/**
 * 纯 UI 状态。后端可整体忽略；缺失时前端自动布局。
 */
export interface NodeUi {
  position?: {
    x: number;
    y: number;
  };
  collapsed?: boolean;
  /**
   * null 表示用 manifest 的 label。
   */
  title?: string | null;
  color?: string | null;
  /**
   * null 表示自适应。
   */
  width?: number | null;
}

export interface GraphEdge {
  id: LocalId;
  /**
   * 源：某节点的输出端口。输出端口可一对多。
   */
  from: PortRef;
  /**
   * 目标：某节点的输入端口。输入端口至多一条边。
   */
  to: PortRef;
}

export interface PortRef {
  node: LocalId;
  /**
   * 端口名，不用序号——增删端口时老图不会错位。
   */
  port: string;
}

export interface GraphGroup {
  id: LocalId;
  label?: string;
  nodes: LocalId[];
  color?: string;
}

export type LocalId = string;

export interface SubgraphDef {
  /**
   * 显示名。合成出来的算子拿它当 label。
   */
  name?: string;
  doc?: string;
  /**
   * 库算子在面板里的分类，前缀 Library/ 由 core 加。
   */
  category?: string;
  version?: Semver;
  keywords?: string[];
  /**
   * 只有存成库文件时才有：算子 id 是 lib.<id>。
   */
  id?: string;
  /**
   * 与顶层同构，可以再引用别的 sub:（深度上限 32）。
   */
  nodes: GraphNode[];
  edges: GraphEdge[];
  inputs?: SubInput[];
  outputs?: SubOutput[];
  /**
   * 提升出来的对外参数（F4）。一个外参可绑多个内参。
   */
  params?: SubParam[];
}

export interface SubInput {
  name: string;
  /**
   * 端口类型名，与 manifest 的 types 表一致。
   */
  type: string;
  label?: string;
  doc?: string;
  /**
   * 内部落点。一个输入可扇出到多个内部端口。
   */
  to?: PortRef[];
}

export interface SubOutput {
  name: string;
  type: string;
  label?: string;
  doc?: string;
  /**
   * 只能来自一个内部端口。
   */
  from: PortRef;
}

/**
 * 一个顶层图参数 = 一份参数规格（与 manifest 的 param 同一套字段，复用 operator-manifest.schema.json 的 paramSpec，param-recipe P1.1）+ binds。老格式 { type?, default, binds, doc? } 是它的子集。给了 type 时 core 先按这份规格校验取值（类型、硬限位 min/max、options），不合法报 bad_param，paramPath 为图参数名；再照旧走被绑定节点的参数规整。
 */
export type GraphParam = ParamSpec &
  Required<Pick<ParamSpec, 'default'>> & {
    /**
     * 被绑定的节点参数。同一目标不能被两个顶层参数绑定（param_conflict）。
     */
    binds: string[];
    doc?: string;
  };

/**
 * 一份 manifest 的 param 声明（name + 同一份 paramSpec，见 operator-manifest.schema.json）加一组绑定。
 */
export type SubParam = ParamSpec &
  Required<Pick<ParamSpec, 'type' | 'default'>> & {
    name: string;
    binds: SubParamBind[];
  };

export interface GraphOutput {
  /**
   * 展开后的节点路径 id。
   */
  node: string;
  /**
   * 该节点的输出端口名；Bundle 端口可以写成 <port>.<field> 指向其中一个字段（m8-plan L3）。
   */
  port: string;
  label?: string;
}

export interface SubParamBind {
  node: LocalId;
  param: string;
}
