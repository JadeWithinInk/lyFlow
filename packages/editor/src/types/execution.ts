// ExecutionEvent 的 TypeScript 镜像，契约在 schema/execution-event.schema.json。
// 与 manifest 一样，这里只是给编辑器用的视图；改动顺序永远是 schema → C++ → 这里。

import type { PortRef } from './graph';
import { profileDescriptor as sharedProfileDescriptor } from '@lyflow/visualization';

export type NodeState = 'idle' | 'pending' | 'running' | 'done' | 'error' | 'cancelled' | 'skipped';

export type RunStatus = 'ok' | 'error' | 'cancelled';

export type Phase = 'validate' | 'compile' | 'execute';

export interface Diagnostic {
  phase: Phase;
  /** 机器可读短码。**不要穷举它做逻辑分支** —— core 随时可能加新的 code，
   *  前端把未知 code 当通用错误显示就行（schema 里也是这么写的）。 */
  code: string;
  message: string;
  /** 出错的参数名。红框直接标到那个输入框上（交互清单 P0 #15）。 */
  paramPath?: string;
  portName?: string;
}

/** `lyflow_validate` 返回的诊断，比事件里的多一个 nodeId 和 severity。 */
export interface GraphDiagnostic extends Diagnostic {
  nodeId: string;
  severity: 'error' | 'warning';
  kind: 'diagnostic' | 'migration';
}

/** 迁移动作（ADR-0008）：C++ 只说「该改成什么」，写回 doc 是 applyMigrations 的事。
 *  params 是**完整**的参数对象而不是补丁 —— 改名参数没法用补丁表达。 */
export interface MigrationAction extends GraphDiagnostic {
  kind: 'migration';
  op: string;
  opVersion: string;
  params: Record<string, unknown>;
  notes?: string[];
  /** 端口增删时的连线改写（ADR-0025）。节点 id 已由 core 分配好，照做即可。 */
  edits?: MigrationEdits;
}

export interface MigrationEdits {
  removeEdges: { id?: string; from: PortRef; to: PortRef }[];
  addNodes: {
    id: string;
    op: string;
    opVersion?: string;
    params: Record<string, unknown>;
    title?: string;
    /** 插进来的节点摆在它旁边。 */
    near?: string;
  }[];
  addEdges: { id?: string; from: PortRef; to: PortRef }[];
}

export function isMigration(d: GraphDiagnostic): d is MigrationAction {
  return d.kind === 'migration';
}

/** `plan_graph` 的每节点结果。缓存判定的唯一权威在 C++（ADR-0007）。 */
export interface PlanNode {
  nodeId: string;
  cacheKey: string;
  cached: boolean;
  level: number;
  /** 至少一个直接上游没有缓存 —— 这个节点这次一定得重算。 */
  upstreamMissing: boolean;
  bypass: boolean;
  /** 只被惰性端口依赖（ADR-0016）：主路径成功时它一次都不跑。 */
  lazy: boolean;
}

/** `cache_stats` 的返回。 */
/** `evictCache` 的回包（C ABI v12 `lyflow_cache_evict`）。 */
export interface EvictResult {
  /** 删掉的缓存条目数（一个节点每个输出端口一条）。 */
  removed: number;
  /** 正被运行钉住、没删的条目数。 */
  skippedPinned: number;
  /** 命中的节点 id（完整路径 id；含下游时连同下游）。 */
  nodes: string[];
}

export interface CacheStats {
  entries: number;
  bytes: number;
  budgetBytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

/** 非点云输出的值。`kind` 就是端口类型名，其余字段随类型而定（core 的 Data::valueJson）。
 *  坐标一律是米；Measurement 的 value 带自己的 unit。 */
export interface OutputValue {
  kind: string;
  /** Box2D（两角）。Tensor 复用这两个键，但那里是标量统计量；Image 也用这两个键，是逐通道的数组
   *  （非有限写成 null）—— 类型上不并进来，免得 Box2D 的读法都要多判一种，读 Image 的地方自己断言。 */
  min?: [number, number] | number | null;
  max?: [number, number] | number | null;
  /** Line2D */
  point?: [number, number];
  dir?: [number, number];
  hasSegment?: boolean;
  start?: [number, number];
  end?: [number, number];
  /** Circle2D */
  center?: [number, number];
  radius?: number;
  /** Point2D */
  p?: [number, number];
  /** Measurement。value 为 null 表示没测出来（C++ 侧的非有限值）。 */
  value?: number | null;
  ok?: boolean;
  /** Measurement 的单位字串；四种 2D 几何上只有 "px" 一种写法（图像算子产出的像素坐标），缺省是米。 */
  unit?: string;
  message?: string;
  verdict?: string;
  nominal?: number;
  upper?: number;
  lower?: number;
  /** Record */
  type?: string;
  data?: Record<string, unknown>;
  /** Plane / Transform */
  normal?: number[];
  d?: number;
  m?: number[];
  /** Tensor。张量本身不进 IPC，只有形状与统计量。 */
  shape?: number[];
  count?: number;
  /** Tensor 是标量；Image 是逐通道的数组。 */
  mean?: number | (number | null)[] | null;
  /** Image（docs/image-plan.md）。像素走二进制（getOutputImage），这里只有尺寸与逐通道统计。 */
  width?: number;
  height?: number;
  channels?: number;
  depth?: 'u8' | 'u16' | 'f32';
  /** 预览时源头缩小过的图（ADR-0028）：一个像素对应原图 scale × scale 个像素。只在 > 1 时有。 */
  scale?: number;
  descriptor?: ProfileDescriptor;
  validCount?: number;
}

export interface OutputStat {
  port: string;
  type: string;
  elementCount: number;
  sourceCloudId?: string;
  /** 非点云输出才有。点云与 Indices 走二进制通道（ADR-0006）。 */
  value?: OutputValue;
}

export interface NodeStats {
  elementCount?: number;
  byteSize?: number;
  /** state=skipped 是因为命中缓存。与 bypassed 互斥。 */
  cached?: boolean;
  /** state=skipped 是因为节点被静音，输出由输入透传而来。 */
  bypassed?: boolean;
  /** 输出由宿主注入，compute 没有被调用（ADR-0017）。 */
  provided?: boolean;
  outputsAvailable: boolean;
  /** state=skipped 的机器可读原因。目前只有 `not_demanded`（ADR-0016）：
   *  这个节点只被惰性端口依赖，而那条端口没被 demand。前端画成半透明。 */
  reason?: string;
  outputs?: OutputStat[];
}

/** run_started.nodes 与 plan_extended.nodes 共用的形状。 */
export interface RunPlanNode {
  id: string;
  cacheKey: string;
  level: number;
  bypass?: boolean;
}

/** 图级命名输出的声明（ADR-0017）。 */
export interface GraphOutputRef {
  name: string;
  node: string;
  port: string;
}

interface EventBase {
  schemaVersion: number;
  runId: string;
  seq: number;
  at?: string;
}

export interface RunStartedEvent extends EventBase {
  kind: 'run_started';
  nodeCount?: number;
  /** 本次实际用了几个 worker（E2）。 */
  maxParallel?: number;
  plan?: string[];
  targets?: string[];
  /** 单节点运行（docs/node-run-plan.md R1）：只重算这几个，上游只取缓存。普通运行是空数组。 */
  isolate: string[];
  /** 强制重算的节点（修订一 V1）。普通运行是空数组。 */
  force: string[];
  /** 编译结果。精确 stale 与「将重算 N 个节点」提示靠它（ADR-0007）。
   *  只被惰性端口依赖的节点不在这里，被 demand 时经 plan_extended 追加（ADR-0016）。 */
  nodes?: RunPlanNode[];
  /** GraphDoc 顶层 outputs 的编译结果（ADR-0017）。 */
  outputs?: GraphOutputRef[];
}

/** 惰性闭包被 demand，追加进本次计划（ADR-0016）。nodes 与 run_started.nodes 同构。 */
export interface PlanExtendedEvent extends EventBase {
  kind: 'plan_extended';
  demandedBy?: string;
  port?: string;
  nodes: RunPlanNode[];
}

export interface NodeStateEvent extends EventBase {
  kind: 'node_state';
  nodeId: string;
  state: NodeState;
  durationMs?: number;
  stats?: NodeStats;
  error?: Diagnostic;
  errors?: Diagnostic[];
}

export interface NodeProgressEvent extends EventBase {
  kind: 'node_progress';
  nodeId: string;
  progress: number;
  message?: string;
}

/** summary 里 status 的三态（ADR-0022 H2）。与 `RunStatus` 不是一回事：
 *  带 fallback 的图可以 run_finished=ok 而 summary=degraded。 */
export type SummaryStatus = 'ok' | 'degraded' | 'failed';

/** 图级输出的三态（H3）。`inactive` 是「这一维本来就没有」，
 *  `failed` 是「本该有、崩了」—— 把它们混成一个 missing 是 M5 踩过的坑。 */
export type OutputState = 'value' | 'inactive' | 'failed';

export interface SummaryNode {
  state: NodeState;
  /** state=error/cancelled 时的错误码。 */
  code?: string;
  /** state=skipped 的机器可读原因，目前只有 not_demanded。 */
  reason?: string;
  durationMs?: number;
  cached?: boolean;
  bypassed?: boolean;
  provided?: boolean;
  outputsAvailable?: boolean;
}

export interface SummaryOutput {
  state: OutputState;
  node: string;
  port: string;
  type?: string;
  elementCount?: number;
  value?: OutputValue;
  /** state=inactive 的原因：not_demanded | bypassed_no_source | not_run。 */
  reason?: string;
  /** state=failed 时沿边回溯到的最近的出错节点。 */
  from?: string;
  code?: string;
}

/** 一次决策（H4）：类型为 FallbackChoice 的 Record，外加它来自哪个端口。 */
export interface SummaryDecision {
  type: string;
  port: string;
  choice?: string;
  reason?: string;
  [key: string]: unknown;
}

/** core 产出的 run summary（ADR-0022）。前端不重建它，只显示。 */
export interface RunSummary {
  runId: string;
  status: SummaryStatus;
  durationMs?: number;
  nodes: Record<string, SummaryNode>;
  outputs: Record<string, SummaryOutput>;
  decisions: Record<string, SummaryDecision>;
  contractViolations: unknown[];
}

/** run 级、但各自指着一个节点的诊断。目前只有单节点运行的 upstream_not_ready（node-run R2）。 */
export type RunDiagnostic = Omit<GraphDiagnostic, 'kind'>;

interface RunFinishedBase extends EventBase {
  kind: 'run_finished';
  status: RunStatus;
  durationMs?: number;
  error?: Diagnostic;
  /** 每个缺结果的上游一条。那些节点没有失败，所以不会有它们的 node_state。 */
  diagnostics?: RunDiagnostic[];
  /** ADR-0022。core 发的 run_finished 都带；宿主自己补发的（例如从没开跑就作废的那一条，ADR-0027）没有。 */
  summary?: RunSummary;
}

/** attached 与 attachedStale 同进同出：只有带 targets 的运行（node-run R7，修订一 V2 推广到「运行到此」
 *  与智能运行）、且确实开跑过才有。 */
type RunAttachments =
  | { attached?: undefined; attachedStale?: undefined }
  | {
      /** 没执行、但结果仓里有它们当前 cacheKey 的结果、已挂进这次运行的节点 —— 按这次的 runId 取得到输出。 */
      attached: string[];
      /** 当前 cacheKey 挂不上、从上一次完成的运行挂来**旧**结果的节点（node-run 修订二）：
       *  输出取得到，但已过期 —— 编辑器按精确 stale 画虚线框，不退回 idle。 */
      attachedStale: string[];
    };

export type RunFinishedEvent = RunFinishedBase & RunAttachments;

export interface LogEvent extends EventBase {
  kind: 'log';
  level: 'debug' | 'info' | 'warn' | 'error';
  nodeId?: string;
  message: string;
}

export type ExecutionEvent =
  | RunStartedEvent
  | PlanExtendedEvent
  | NodeStateEvent
  | NodeProgressEvent
  | RunFinishedEvent
  | LogEvent;

/** `lyflow_run_outputs` 的返回：名字 → 该端口的元信息（ADR-0017）。 */
export interface RunOutput {
  node: string;
  port: string;
  type: string;
  elementCount: number;
  byteSize: number;
  sourceCloudId?: string;
  /** 非点云输出才有。点云走二进制通道。 */
  value?: OutputValue;
  /** 该端口没有结果（节点没跑到，或惰性闭包没被 demand）。 */
  missing?: boolean;
}

export type RunOutputs = Record<string, RunOutput>;

/** `get_output_info` 的返回。 */
export interface OutputInfo {
  port: string;
  type: string;
  elementCount: number;
  byteSize: number;
  sourceCloudId?: string;
  value?: OutputValue;
}

// 二进制点云（ADR-0006） ------------------------------------------------------

/** 'LYPC' 小端。 */
export const CLOUD_MAGIC = 0x4350594c;
export const CLOUD_HAS_INTENSITY = 1;
export const CLOUD_HAS_NORMALS = 2;
/** v12：rgb 块，3n 个 0..255，放在所有 float 通道之后、补齐到 4 字节。 */
export const CLOUD_HAS_RGB = 4;

export interface CloudPayload {
  pointCount: number;
  totalPoints: number;
  sourceCloudId?: string;
  sampleStride?: number;
  /** [minX, minY, minZ, maxX, maxY, maxZ]，用**全量**点云算的。 */
  bounds: Float32Array;
  /** 3n 个 float，可以直接喂给 BufferAttribute。 */
  xyz: Float32Array;
  intensity: Float32Array | null;
  /** 3n 个 float，或 null。法线着色靠它（M3 尾巴 c）。 */
  normals: Float32Array | null;
  /** 3n 个 0..255，或 null（C ABI v12）。RGB 着色靠它。 */
  rgb: Uint8Array | null;
  profile?: {
    descriptor: ProfileDescriptor;
    validity: Uint8Array;
    sourceIndices: Uint32Array;
    offset: number;
    validCount: number;
  };
}

/** 解析二进制点云。用视图而不是拷贝：一百万点是 12MB，多拷一次就是多 12MB
 *  和一次明显的卡顿。`buffer` 本身来自 IPC，之后不会有人改它。 */
export function decodeCloud(buffer: ArrayBuffer): CloudPayload {
  if (buffer.byteLength < 40) {
    throw new Error(`点云载荷太短（${buffer.byteLength} 字节），多半不是点云数据`);
  }
  const header = new DataView(buffer);
  const magic = header.getUint32(0, true);
  if (magic !== CLOUD_MAGIC) {
    // magic 不对通常意味着上游返回的是一段错误文本。没有这个检查的话，
    // 那段文本会被当成坐标画出来，然后没人想得到去怀疑 IPC。
    throw new Error(`点云载荷的 magic 不对（0x${magic.toString(16)}），响应不是点云`);
  }
  const pointCount = header.getUint32(4, true);
  const totalPoints = header.getUint32(8, true);
  const flags = header.getUint32(12, true);

  const bounds = new Float32Array(buffer, 16, 6);
  const xyzOffset = 40;
  const xyz = new Float32Array(buffer, xyzOffset, pointCount * 3);
  // 通道按 flags 的位序依次排在坐标后面：先 intensity，再 normals，最后 rgb
  let offset = xyzOffset + pointCount * 12;
  let intensity: Float32Array | null = null;
  if (flags & CLOUD_HAS_INTENSITY) {
    intensity = new Float32Array(buffer, offset, pointCount);
    offset += pointCount * 4;
  }
  let normals: Float32Array | null = null;
  if (flags & CLOUD_HAS_NORMALS) {
    normals = new Float32Array(buffer, offset, pointCount * 3);
    offset += pointCount * 12;
  }
  let rgb: Uint8Array | null = null;
  if (flags & CLOUD_HAS_RGB) {
    rgb = new Uint8Array(buffer, offset, pointCount * 3);
  }

  return { pointCount, totalPoints, bounds, xyz, intensity, normals, rgb };
}

export type ProfileDescriptor = import('@lyflow/visualization').ProfileDescriptor;

export interface ProfilePayload {
  descriptor: ProfileDescriptor;
  cloudId: string;
  pointCount: number;
  totalPoints: number;
  offset: number;
  xyz: Float32Array;
  intensity: Float32Array | null;
  normals: Float32Array | null;
  rgb: Uint8Array | null;
  validity: Uint8Array;
  sourceIndices: Uint32Array;
}

export const PROFILE_MAGIC = 0x5250594c;
export const PROFILE_HEADER_BYTES = 32;

export function parseProfileDescriptor(value: unknown): ProfileDescriptor {
  return sharedProfileDescriptor(value);
}

export function decodeProfile(buffer: ArrayBuffer): ProfilePayload {
  if (buffer.byteLength < PROFILE_HEADER_BYTES) throw new Error('轮廓载荷太短');
  const head = new DataView(buffer);
  const [magic, version, pointCount, totalPoints, offset, flags, metadataBytes, reserved] =
    Array.from({ length: 8 }, (_, i) => head.getUint32(i * 4, true)) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  if (magic !== PROFILE_MAGIC || version !== 1 || reserved !== 0 || (flags & ~7) !== 0)
    throw new Error('轮廓载荷头无效');
  if (
    offset > totalPoints ||
    pointCount > totalPoints - offset ||
    metadataBytes > 16384 ||
    metadataBytes > buffer.byteLength - PROFILE_HEADER_BYTES
  )
    throw new Error('轮廓载荷范围无效');
  const align = (value: number) => Math.ceil(value / 4) * 4;
  const xyzOffset = align(PROFILE_HEADER_BYTES + metadataBytes);
  const intensityOffset = xyzOffset + pointCount * 12;
  const normalsOffset = intensityOffset + (flags & 1 ? pointCount * 4 : 0);
  const rgbOffset = normalsOffset + (flags & 2 ? pointCount * 12 : 0);
  const validityOffset = rgbOffset + (flags & 4 ? align(pointCount * 3) : 0);
  const indicesOffset = align(validityOffset + pointCount);
  if (indicesOffset + pointCount * 4 !== buffer.byteLength) throw new Error('轮廓数组字节数不匹配');
  const envelope: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(
      new Uint8Array(buffer, PROFILE_HEADER_BYTES, metadataBytes),
    ),
  );
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope))
    throw new Error('轮廓元数据无效');
  const metadata = envelope as Record<string, unknown>;
  if (
    Object.keys(metadata).length !== 2 ||
    !('descriptor' in metadata) ||
    !('cloudId' in metadata) ||
    typeof metadata.cloudId !== 'string' ||
    !/^(0|[1-9]\d{0,19})$/.test(metadata.cloudId) ||
    BigInt(metadata.cloudId) > 0xffffffffffffffffn
  )
    throw new Error('轮廓载荷来源标识无效');
  const descriptor = parseProfileDescriptor(metadata.descriptor);
  if (totalPoints > descriptor.sourceCount) throw new Error('轮廓总槽数超出来源范围');
  const xyz = new Float32Array(buffer, xyzOffset, pointCount * 3);
  const validity = new Uint8Array(buffer, validityOffset, pointCount);
  const sourceIndices = new Uint32Array(buffer, indicesOffset, pointCount);
  const seen = descriptor.sampleOrder === 'unknown' ? new Set<number>() : null;
  for (let i = 0; i < pointCount; i++) {
    const index = sourceIndices[i]!;
    if (
      validity[i]! > 1 ||
      index >= descriptor.sourceCount ||
      (seen ? seen.has(index) : i > 0 && index <= sourceIndices[i - 1]!)
    )
      throw new Error('轮廓有效性或来源索引无效');
    seen?.add(index);
    for (let axis = 0; axis < 3; axis++) {
      const value = xyz[i * 3 + axis]!;
      if (
        value === Infinity ||
        value === -Infinity ||
        (validity[i] === 1 && !Number.isFinite(value))
      )
        throw new Error('轮廓有效采样坐标无效');
    }
  }
  return {
    descriptor,
    cloudId: metadata.cloudId,
    pointCount,
    totalPoints,
    offset,
    xyz,
    intensity: flags & 1 ? new Float32Array(buffer, intensityOffset, pointCount) : null,
    normals: flags & 2 ? new Float32Array(buffer, normalsOffset, pointCount * 3) : null,
    rgb: flags & 4 ? new Uint8Array(buffer, rgbOffset, pointCount * 3) : null,
    validity,
    sourceIndices,
  };
}

export function profileToCloudPayload(profile: ProfilePayload): CloudPayload {
  const scale = profile.descriptor.unit === 'mm' ? 0.001 : 1;
  const xyz = new Float32Array(profile.xyz.length);
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  let validCount = 0;
  for (let i = 0; i < profile.pointCount; i++) {
    const valid = profile.validity[i] === 1;
    if (valid) validCount++;
    for (let axis = 0; axis < 3; axis++) {
      const value = valid ? profile.xyz[i * 3 + axis]! * scale : NaN;
      xyz[i * 3 + axis] = value;
      if (valid) {
        minimum[axis] = Math.min(minimum[axis]!, value);
        maximum[axis] = Math.max(maximum[axis]!, value);
      }
    }
  }
  return {
    pointCount: profile.pointCount,
    totalPoints: profile.totalPoints,
    sourceCloudId: profile.cloudId,
    bounds: new Float32Array(validCount ? [...minimum, ...maximum] : [0, 0, 0, 0, 0, 0]),
    xyz,
    intensity: profile.intensity,
    normals: profile.normals,
    rgb: profile.rgb,
    profile: {
      descriptor: profile.descriptor,
      validity: profile.validity,
      sourceIndices: profile.sourceIndices,
      offset: profile.offset,
      validCount,
    },
  };
}

export const TENSOR_MAGIC = 0x4e54594c;
export const INDICES_MAGIC = 0x5849594c;

export interface TensorPayload {
  rank: number;
  count: number;
  offset: number;
  total: number;
  shape: number[];
  data: Float32Array;
}

export function decodeTensor(buffer: ArrayBuffer): TensorPayload {
  if (buffer.byteLength < 32) {
    throw new Error(`张量载荷太短（${buffer.byteLength} 字节），多半不是张量数据`);
  }
  const header = new DataView(buffer);
  const magic = header.getUint32(0, true);
  if (magic !== TENSOR_MAGIC) {
    throw new Error(`张量载荷的 magic 不对（0x${magic.toString(16)}），响应不是张量`);
  }
  const rank = header.getUint32(4, true);
  const count = header.getUint32(12, true);
  const offset = Number(header.getBigUint64(16, true));
  const total = Number(header.getBigUint64(24, true));
  const dataOffset = 32 + rank * 8;
  if (buffer.byteLength < dataOffset + count * 4) {
    throw new Error(
      `张量载荷太短（${buffer.byteLength} 字节），装不下 rank=${rank} 与 count=${count}`,
    );
  }
  const shape = Array.from(new BigInt64Array(buffer, 32, rank), Number);
  const data = new Float32Array(buffer, dataOffset, count);
  return { rank, count, offset, total, shape, data };
}

export const IMAGE_MAGIC = 0x4d49594c;
/** LYIM 帧头 12 个 u32（docs/http-transport.md「图像」）。 */
export const IMAGE_HEADER_BYTES = 48;

export interface ImagePayload {
  /** 这一级的宽高（完整尺寸，不随行切片变）。 */
  width: number;
  height: number;
  channels: number;
  /** 每通道字节数：1 = u8，2 = u16，4 = f32。 */
  depth: 1 | 2 | 4;
  /** 实际给出的级别：2^level 倍块均值缩小。可能与请求的不同（HTTP 桩只给 0）。 */
  level: number;
  fullWidth: number;
  fullHeight: number;
  rowOffset: number;
  rowCount: number;
  rowBytes: number;
  /** rowCount · width · channels 个通道值，零拷贝视图。 */
  pixels: Uint8Array | Uint16Array | Float32Array;
}

export function decodeImage(buffer: ArrayBuffer): ImagePayload {
  if (buffer.byteLength < IMAGE_HEADER_BYTES) {
    throw new Error(`图像载荷太短（${buffer.byteLength} 字节），多半不是图像数据`);
  }
  const h = new DataView(buffer);
  const magic = h.getUint32(0, true);
  if (magic !== IMAGE_MAGIC) {
    throw new Error(`图像载荷的 magic 不对（0x${magic.toString(16)}），响应不是图像`);
  }
  const u = (i: number) => h.getUint32(i * 4, true);
  const width = u(1);
  const height = u(2);
  const channels = u(3);
  const depth = u(4);
  if (depth !== 1 && depth !== 2 && depth !== 4) {
    throw new Error(`图像载荷的位深不认识（${depth} 字节/通道）`);
  }
  const rowCount = u(9);
  const rowBytes = u(10);
  if (buffer.byteLength < IMAGE_HEADER_BYTES + rowCount * rowBytes) {
    throw new Error(
      `图像载荷太短（${buffer.byteLength} 字节），装不下 ${rowCount} 行 × ${rowBytes} 字节`,
    );
  }
  const n = rowCount * width * channels;
  const pixels =
    depth === 1
      ? new Uint8Array(buffer, IMAGE_HEADER_BYTES, n)
      : depth === 2
        ? new Uint16Array(buffer, IMAGE_HEADER_BYTES, n)
        : new Float32Array(buffer, IMAGE_HEADER_BYTES, n);
  return {
    width,
    height,
    channels,
    depth,
    level: u(5),
    fullWidth: u(6),
    fullHeight: u(7),
    rowOffset: u(8),
    rowCount,
    rowBytes,
    pixels,
  };
}

export interface IndicesPayload {
  count: number;
  total: number;
  sourceCloudId: number;
  sourceCloudIdString?: string;
  values: Int32Array;
}

export function decodeIndices(buffer: ArrayBuffer): IndicesPayload {
  if (buffer.byteLength < 24) {
    throw new Error(`下标载荷太短（${buffer.byteLength} 字节），多半不是下标数据`);
  }
  const header = new DataView(buffer);
  const magic = header.getUint32(0, true);
  if (magic !== INDICES_MAGIC) {
    throw new Error(`下标载荷的 magic 不对（0x${magic.toString(16)}），响应不是下标`);
  }
  const count = header.getUint32(4, true);
  const total = header.getUint32(8, true);
  const sourceCloudId = Number(header.getBigUint64(16, true));
  if (buffer.byteLength < 24 + count * 4) {
    throw new Error(`下标载荷太短（${buffer.byteLength} 字节），装不下 count=${count}`);
  }
  const values = new Int32Array(buffer, 24, count);
  return {
    count,
    total,
    sourceCloudId,
    sourceCloudIdString: header.getBigUint64(16, true).toString(),
    values,
  };
}
