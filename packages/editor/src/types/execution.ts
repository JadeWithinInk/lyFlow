// ExecutionEvent 的类型由 schema/execution-event.schema.json 生成（packages/contract）。
// 这里放 C ABI 其余接口（校验、计划、缓存、取输出）的返回类型和二进制载荷的解码。

import type { Diagnostic, OutputValue, PortRef } from '@lyflow/contract';
import { profileDescriptor as sharedProfileDescriptor } from '@lyflow/visualization';

export type {
  ContractViolation,
  Diagnostic,
  ExecutionEvent,
  GraphOutputRef,
  LogEvent,
  NodeProgressEvent,
  NodeState,
  NodeStateEvent,
  NodeStats,
  OutputStat,
  OutputState,
  OutputValue,
  Phase,
  PlanExtendedEvent,
  RunDiagnostic,
  RunFinishedEvent,
  RunPlanNode,
  RunStartedEvent,
  RunStatus,
  RunSummary,
  StatValue,
  SummaryDecision,
  SummaryNode,
  SummaryOutput,
  SummaryStatus,
} from '@lyflow/contract';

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
