// 由 packages/contract/scripts/generate.mjs 从 schema/execution-event.schema.json 生成，不要手改。

/**
 * C++ → Rust → 前端 的流式执行事件。每次节点状态变化推一条。
 */
export type ExecutionEvent =
  | PlanExtendedEvent
  | RunStartedEvent
  | NodeStateEvent
  | NodeProgressEvent
  | RunFinishedEvent
  | LogEvent;

/**
 * 一次运行的结构化收尾（ADR-0022）。由执行器产出——只有它同时握着全部节点状态、声明输出与结果仓。消费方不得从 node_state 事件重建这份对象。
 */
export interface RunSummary {
  runId: string;
  /**
   * ok = 零个节点 error/cancelled；degraded = 有节点坏了但每个声明输出都是 value 或 inactive；failed = 任一声明输出是 failed，或图没声明 outputs 且有节点 error，或整轮被取消/图没编译过。与 run_finished.status 不是一回事：带 fallback 的图可以 run_finished=ok 而 summary=degraded。
   */
  status: SummaryStatus;
  durationMs?: number;
  /**
   * 节点 id（展开后的路径）-> 它的收尾状态。
   */
  nodes: {
    [k: string]: SummaryNode;
  };
  /**
   * 图级命名输出（ADR-0017）的三态。名字 -> 状态。
   */
  outputs: {
    [k: string]: SummaryOutput;
  };
  /**
   * 全图每一个类型为 FallbackChoice 的 Record 输出（ADR-0022 H4）。按 Record 的 type 收，不按算子 id——任何包的决策算子照这个类型声明就自动进来。键是节点 id（同一节点有第二个时退成 <node>:<port>），值是那份 Record 的字段外加 port 与 type。
   */
  decisions: {
    [k: string]: SummaryDecision;
  };
  /**
   * 端口契约违反（ADR-0024）。执行器在输入绑定时检查 manifest 端口上的 contract，违反时该节点 error、code 是 contract_violation，同时在这里留一条「期望 vs 实际」——Status 只留得下一句话。按拓扑序排，两次运行逐字节一样。没有违反时是空数组，而不是这一项不出现。
   */
  contractViolations: ContractViolation[];
}

export interface RunPlanNode {
  id: string;
  /**
   * 内容寻址键。参数或上游变了它就变。缓存判定的唯一权威在 C++（ADR-0007）。
   */
  cacheKey: string;
  /**
   * 拓扑层号。就绪队列按它再按拓扑序排。
   */
  level: number;
  /**
   * 该节点被静音，不会调 compute。
   */
  bypass?: boolean;
}

/**
 * 节点完成后的产出规模。节点上直接显示「12.3 万点」靠它。
 */
export interface NodeStats {
  /**
   * 第一个输出端口的元素数：点云=点数，Indices=下标个数。
   */
  elementCount?: number;
  /**
   * 全部输出的粗略内存占用，含所有通道。
   */
  byteSize?: number;
  /**
   * state=skipped 的原因是命中缓存。与 bypassed 互斥（ADR-0007）。
   */
  cached?: boolean;
  /**
   * state=skipped 的原因是节点被静音，输出由输入透传而来。
   */
  bypassed?: boolean;
  /**
   * 该节点的输出由宿主经 lyflow_run_options.inputs 注入，compute 没有被调用（ADR-0017）。
   */
  provided?: boolean;
  /**
   * 该节点的输出此刻可取。done / cached / bypassed / provided 为 true；skipped 且 reason=not_demanded 为 false。消费方应认它而不是认 state==done。
   */
  outputsAvailable: boolean;
  /**
   * state=skipped 的机器可读原因。目前只有 not_demanded：这个节点只被惰性端口依赖，而那条端口没被 demand（ADR-0016）。前端把它画成半透明。
   */
  reason?: string;
  outputs?: OutputStat[];
}

export interface Diagnostic {
  phase: Phase;
  /**
   * 机器可读短码。当前取值集合：unknown_op | unknown_port | type_mismatch | missing_input | multi_input | unknown_param | bad_param | bad_input | unknown_node | duplicate_id | version_mismatch | migration | migration_required | bypassed_no_source | output_not_written | contract_violation | recursive_subgraph | cycle | io | cancelled | upstream_failed | upstream_not_ready | internal。upstream_not_ready 只出现在单节点运行里（node-run R2）：上游还没有当前 cacheKey 的结果。前端不得穷举它做逻辑分支——未知 code 一律按通用错误显示。
   */
  code: string;
  message: string;
  /**
   * 出错的参数名。让前端把红框直接标到那个输入框上。
   */
  paramPath?: string;
  portName?: string;
}

/**
 * 非点云输出的可读值（core 的 Data::valueJson）：kind 等于端口类型名，其余字段随类型而定，下面列出各类型会写的字段。坐标一律是米，图像算子产出的 2D 几何是像素（unit = px）。点云与 Indices 走二进制通道，没有这个对象。
 */
export interface OutputValue {
  /**
   * 端口类型名；Bundle 端口是 Bundle<kind>。
   */
  kind: string;
  /**
   * Box2D 的一角 [x, y]；Tensor 的最小值；Image 的逐通道最小值。
   */
  min?: StatValue;
  /**
   * Box2D 的另一角 [x, y]；Tensor 的最大值；Image 的逐通道最大值。
   */
  max?: StatValue;
  /**
   * Tensor 的均值；Image 的逐通道均值。
   */
  mean?: StatValue;
  /**
   * Line2D 过的一点。
   */
  point?: [number, number];
  /**
   * Line2D 的单位方向。
   */
  dir?: [number, number];
  /**
   * Line2D 是线段（带 start / end）还是无限长直线。
   */
  hasSegment?: boolean;
  start?: [number, number];
  end?: [number, number];
  /**
   * Circle2D 的圆心。
   */
  center?: [number, number];
  radius?: number;
  /**
   * Point2D 的坐标。
   */
  p?: [number, number];
  /**
   * Measurement 的数值；null 表示没测出来（非有限值）。
   */
  value?: number | null;
  ok?: boolean;
  /**
   * Measurement 的单位；2D 几何上只有 px 一种写法，缺省是米。
   */
  unit?: string;
  message?: string;
  /**
   * Measurement 的判定：ok、margin、fail、high、low 等，空串表示没判定。
   */
  verdict?: string;
  nominal?: number;
  upper?: number;
  lower?: number;
  /**
   * Record 的类型字串。
   */
  type?: string;
  /**
   * Record 的内容。
   */
  data?: {
    [k: string]: unknown;
  };
  /**
   * Plane 的法向。
   */
  normal?: number[];
  /**
   * Plane 方程的常数项。
   */
  d?: number;
  /**
   * Transform 的 4×4 矩阵，行主序。
   */
  m?: number[];
  /**
   * Tensor 的形状。
   */
  shape?: number[];
  /**
   * Tensor 的元素数；Profile 的采样槽数。
   */
  count?: number;
  width?: number;
  height?: number;
  channels?: number;
  /**
   * Image 每通道的位深。
   */
  depth?: 'u8' | 'u16' | 'f32';
  /**
   * 预览时源头缩小过的图（ADR-0028）：一个像素对应原图 scale × scale 个像素，只在大于 1 时出现。
   */
  scale?: number;
  /**
   * Profile 的几何描述，结构见 @lyflow/visualization 的 ProfileDescriptor。
   */
  descriptor?: {
    [k: string]: unknown;
  };
  /**
   * Profile 的有效采样数。
   */
  validCount?: number;
  /**
   * Bundle 的字段，按声明顺序（Bundle 值另带 bundleKind）。
   */
  fields?: BundleFieldValue[];
}

/**
 * Box2D 的两角是 [x, y]，Tensor 的统计量是一个数，Image 的统计量逐通道（非有限值写成 null）。
 */
export type StatValue = (number | null)[] | number | null;

export interface PlanExtendedEvent {
  schemaVersion: 1;
  /**
   * 一次运行的 id。前端据此丢弃过期运行的事件。
   */
  runId: string;
  /**
   * 单调递增，用于检测丢包与乱序。
   */
  seq: number;
  at?: string;
  kind: 'plan_extended';
  /**
   * 是哪个节点的 compute 返回了 Demand。
   */
  demandedBy?: string;
  /**
   * 被 demand 的惰性输入端口名。
   */
  port?: string;
  /**
   * 追加进计划的节点，结构与 run_started.nodes 完全相同（ADR-0016）。前端把它们并进本次运行的节点表。
   */
  nodes: RunPlanNode[];
}

export interface RunStartedEvent {
  schemaVersion: 1;
  /**
   * 一次运行的 id。前端据此丢弃过期运行的事件。
   */
  runId: string;
  /**
   * 单调递增，用于检测丢包与乱序。
   */
  seq: number;
  at?: string;
  kind: 'run_started';
  nodeCount?: number;
  /**
   * 本次实际用了几个 worker。默认 min(4, 核数)。
   */
  maxParallel?: number;
  /**
   * 拓扑序的节点 id 列表。子图展开后是路径 `outer/inner/leaf`（ADR-0010）。
   */
  plan?: string[];
  /**
   * Run to node 的目标集。全图运行时为空数组。给了 isolate 时与 isolate 相同。
   */
  targets?: string[];
  /**
   * 单节点运行（docs/node-run-plan.md R1–R5）：只运行这些节点（子图节点按路径前缀展开），不在里面的上游只取缓存，下游不进计划。它们自己照常查缓存（修订一 V1），要真跑一遍看 force。普通运行时为空数组。mode 仍是 full —— 预览与它不组合。
   */
  isolate: string[];
  /**
   * 强制重算的节点（修订一 V1）：跳过缓存查找、真跑、结果覆盖同 cacheKey 的旧结果。可与 targets、isolate、preview 组合。空数组 = 都照常查缓存。
   */
  force: string[];
  /**
   * 编译结果，与 plan 同序。M3 的精确 stale 标记与「将重算 N 个节点」提示靠它。只惰性可达的节点不在这里，被 demand 时经 plan_extended 追加（ADR-0016）。
   */
  nodes?: RunPlanNode[];
  /**
   * GraphDoc 顶层 outputs 的编译结果（ADR-0017）。宿主 run_finished 之后按名字取值。
   */
  outputs?: GraphOutputRef[];
  /**
   * preview 时无输入的源算子输出先抽稀，结果进独立的缓存命名空间（ADR-0011）。
   */
  mode?: 'full' | 'preview';
  /**
   * preview 模式下源算子输出的点数上限。默认 200000。
   */
  previewMaxPoints?: number;
}

export interface GraphOutputRef {
  name: string;
  node: string;
  port: string;
}

export interface NodeStateEvent {
  schemaVersion: 1;
  /**
   * 一次运行的 id。前端据此丢弃过期运行的事件。
   */
  runId: string;
  /**
   * 单调递增，用于检测丢包与乱序。
   */
  seq: number;
  at?: string;
  kind: 'node_state';
  /**
   * **展开后**的节点路径，用 / 分隔：`outer/inner/leaf`。前端按当前所在层级的前缀聚合到那一层的节点上（F2）。
   */
  nodeId: string;
  /**
   * skipped = 命中缓存未重算，必须与 done 区分显示，否则用户以为没跑。因上游失败而未执行的节点是 cancelled + errors[0].code=upstream_failed，不是 skipped。
   */
  state: NodeState;
  durationMs?: number;
  stats?: NodeStats;
  /**
   * errors[0] 的快捷方式。只读一条错误的老代码不至于瞎。
   */
  error?: Diagnostic;
  /**
   * 该节点的全部诊断（D5）。前端一次把所有红框标出来，用户不用挤牙膏。
   */
  errors?: Diagnostic[];
}

/**
 * skipped = 命中缓存未重算，必须与 done 区分显示，否则用户以为没跑。因上游失败而未执行的节点是 cancelled + errors[0].code=upstream_failed，不是 skipped。
 */
export type NodeState = 'idle' | 'pending' | 'running' | 'done' | 'error' | 'cancelled' | 'skipped';

export interface NodeProgressEvent {
  schemaVersion: 1;
  /**
   * 一次运行的 id。前端据此丢弃过期运行的事件。
   */
  runId: string;
  /**
   * 单调递增，用于检测丢包与乱序。
   */
  seq: number;
  at?: string;
  kind: 'node_progress';
  /**
   * **展开后**的节点路径，用 / 分隔：`outer/inner/leaf`。前端按当前所在层级的前缀聚合到那一层的节点上（F2）。
   */
  nodeId: string;
  progress: number;
  message?: string;
}

export type RunFinishedEvent = (
  | {
      /**
       * 只在带 targets 的运行（运行到此、智能运行、isolate；run_started.targets 非空）时出现（node-run R7，修订一 V2）：这次没有执行、也没有任何事件，但结果仓里有它们当前 cacheKey 的结果、已挂进这次运行的节点（下游、兄弟支路；开跑前就失败时是整张图里有结果的那些）。它们的输出可以按这次的 runId 取。不在这里、这次也没有收场事件的节点，按这次的 runId 取不到输出。
       */
      attached: string[];
      /**
       * 与 attached 同时出现（node-run 修订二）：计划外、当前 cacheKey 的结果不在仓里（上游改过了），但宿主还留着上一次顺利完成的正式运行，于是把它们**旧的**结果挂进了这次运行。输出按这次的 runId 取得到，但对不上当前的图 —— 编辑器保持它们的 done 并按精确 stale 画过期虚线框（「过期但还能看」）。与 attached 不相交；不计入 summary。没有上一次运行（CLI、第一次运行）时是空数组。
       */
      attachedStale: string[];
    }
  | {
      attached?: never;
      attachedStale?: never;
    }
) & {
  schemaVersion: 1;
  /**
   * 一次运行的 id。前端据此丢弃过期运行的事件。
   */
  runId: string;
  /**
   * 单调递增，用于检测丢包与乱序。
   */
  seq: number;
  at?: string;
  kind: 'run_finished';
  status: RunStatus;
  durationMs?: number;
  error?: Diagnostic;
  /**
   * run 级、但各自指着一个节点的诊断。目前只有单节点运行的 upstream_not_ready（node-run R2）：每个缺当前 cacheKey 结果的上游一条，nodeId 指它。这些节点并没有失败，所以不发 node_state；error 是第一条的快捷方式。
   */
  diagnostics?: RunDiagnostic[];
  /**
   * 结构化的运行收尾（ADR-0022）。与 lyflow_run_summary(runId) 返回的是同一个对象。宿主的成败判定读 summary.status，不要自己从 node_state 重建。
   */
  summary?: RunSummary;
};

export type RunStatus = 'ok' | 'error' | 'cancelled';

export interface RunDiagnostic {
  nodeId: string;
  severity: 'error' | 'warning';
  phase: Phase;
  code: string;
  message: string;
}

export interface LogEvent {
  schemaVersion: 1;
  /**
   * 一次运行的 id。前端据此丢弃过期运行的事件。
   */
  runId: string;
  /**
   * 单调递增，用于检测丢包与乱序。
   */
  seq: number;
  at?: string;
  kind: 'log';
  level: 'debug' | 'info' | 'warn' | 'error';
  /**
   * **展开后**的节点路径，用 / 分隔：`outer/inner/leaf`。前端按当前所在层级的前缀聚合到那一层的节点上（F2）。
   */
  nodeId?: string;
  message: string;
}

/**
 * ok = 零个节点 error/cancelled；degraded = 有节点坏了但每个声明输出都是 value 或 inactive；failed = 任一声明输出是 failed，或图没声明 outputs 且有节点 error，或整轮被取消/图没编译过。与 run_finished.status 不是一回事：带 fallback 的图可以 run_finished=ok 而 summary=degraded。
 */
export type SummaryStatus = 'ok' | 'degraded' | 'failed';

export interface SummaryNode {
  state: 'done' | 'error' | 'cancelled' | 'skipped';
  /**
   * state=error/cancelled 时 errors[0].code。
   */
  code?: string;
  /**
   * state=skipped 的机器可读原因，目前只有 not_demanded。
   */
  reason?: string;
  durationMs?: number;
  cached?: boolean;
  bypassed?: boolean;
  provided?: boolean;
  /**
   * 这个节点的输出此刻可取。消费方应认它而不是认 state==done。
   */
  outputsAvailable?: boolean;
}

export interface SummaryOutput {
  /**
   * value = 有结果；inactive = 这一维本来就没有（上游没被 demand，或静音节点找不到可透传的源）；failed = 本该有、崩了。「没有」和「崩了」是两件事。
   */
  state: OutputState;
  node: string;
  port: string;
  /**
   * state=value 时的端口类型名。
   */
  type?: string;
  elementCount?: number;
  /**
   * 非点云输出的可读值，与 node_state.stats.outputs[].value 同一份（Data::valueJson）。带 kind 字段，等于端口类型名。
   */
  value?: OutputValue;
  /**
   * state=inactive 的原因：not_demanded | bypassed_no_source | not_run。
   */
  reason?: string;
  /**
   * state=failed 时沿边回溯到的最近的出错节点；同一跳距多个候选时取拓扑序最早的那个。
   */
  from?: string;
  /**
   * state=failed 时 from 那个节点的错误码。
   */
  code?: string;
  /**
   * 根因（m6-plan §10 第 4 条）。从 from 继续沿**失败链**（只穿过 error/cancelled 的节点）往上游走，取拓扑序最早的那个 error 节点。实测里 from 常常是 fallback 自己（1 跳），根因在 2 跳外；两个都给，消费者按需取。整条链只有一个节点时 root == from。
   */
  root?: string;
  /**
   * root 那个节点的错误码。
   */
  rootCode?: string;
  sourceCloudId?: string;
}

/**
 * value = 有结果；inactive = 这一维本来就没有（上游没被 demand，或静音节点找不到可透传的源）；failed = 本该有、崩了。「没有」和「崩了」是两件事。
 */
export type OutputState = 'value' | 'inactive' | 'failed';

export interface SummaryDecision {
  type: string;
  port: string;
  /**
   * FallbackChoice 选中的那一路。
   */
  choice?: string;
  /**
   * 选这一路的原因，空串表示没写。
   */
  reason?: string;
  [k: string]: unknown;
}

export interface ContractViolation {
  node: string;
  /**
   * 违反发生在哪个端口上：输入端口（端口契约，ADR-0024），或 Bundle 输出端口（字段缺失 / 类型不符，m8-plan L2）。同一个 node_state 事件的 error.portName 指向同一个它。
   */
  port: string;
  /**
   * 被违反的那一条契约，原样来自 manifest，例如 {"elementCount":{"eq":1280}}。
   */
  expected: {
    [k: string]: unknown;
  };
  /**
   * 实际收到的那一面，例如 {"elementCount":1230}、{"shape":[2,8,640]}、{"nonFiniteCoords":12}。
   */
  actual: {
    [k: string]: unknown;
  };
}

export interface OutputStat {
  /**
   * 端口名。Bundle 端口的那一项之后紧跟它的每个字段，port 写成 <port>.<field>（m8-plan L3）。
   */
  port: string;
  /**
   * 端口类型名，与 manifest 的 types 表一致；Bundle 是 Bundle<kind>，它的字段项是字段自己的类型。
   */
  type: string;
  elementCount: number;
  value?: OutputValue;
  sourceCloudId?: string;
}

export type Phase = 'validate' | 'compile' | 'execute';

export interface BundleFieldValue {
  name: string;
  type: string;
  elementCount?: number;
  value?: OutputValue;
}
