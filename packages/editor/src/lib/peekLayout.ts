// 连线查看窗口的布局按图文件记在本机：重新打开同一张图时，窗口回到原来的连线、位置、视图和显示选项。
// 只是方便，不进 GraphDoc；读不到、存的形状不对就当没有，坏掉的那一个窗口丢掉，别的照用。

import { flowPathKey, isRestoringFlow, useFlowTabsStore } from '../store/flowTabs';
import { useGraphStore } from '../store/graph';
import {
  PEEK_DEFAULT_OPTS,
  PEEK_MAX_WEBGL,
  PEEK_MAX_WINDOWS,
  isWebglView,
  usePeekStore,
  type PeekOpts,
  type PeekView,
  type PeekWindow,
  type TensorLayout,
} from '../store/peek';
import { useUiStore } from '../store/ui';
import type { GraphDoc } from '../types/graph';
import { newLocalId } from './ids';
import { readStoredJson, writeStoredJson } from './prefs';
import { pathIsValid, type SubPath } from './subgraph';
import { parseViewerPrefs } from './viewPrefs';

export type StoredPeek = Pick<
  PeekWindow,
  'edgeId' | 'path' | 'from' | 'screen' | 'size' | 'view' | 'viewAuto' | 'opts' | 'field'
>;

export const PEEK_LAYOUT_KEY = 'lyflow.peek.layouts';
// localStorage 约 5MB 且与其他偏好共用，只留最近用过的这些图
const LAYOUT_FILES_MAX = 64;
const WRITE_DELAY_MS = 300;

const VIEWS: Record<PeekView, true> = {
  cloud3d: true,
  cloud2d: true,
  tensor: true,
  image: true,
  value: true,
  indices: true,
  fields: true,
};
const LAYOUTS: Record<TensorLayout, true> = {
  auto: true,
  HWC: true,
  CHW: true,
  NHWC: true,
  NCHW: true,
};

type Fields = Record<string, unknown>;

const record = (v: unknown): v is Fields =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const index = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function parseOpts(value: unknown): PeekOpts {
  const v = record(value) ? value : {};
  const d = PEEK_DEFAULT_OPTS;
  const { shading, ramp, pointSize } = parseViewerPrefs(v);
  const range = v.range;
  return {
    maxPoints: index(v.maxPoints) && v.maxPoints > 0 ? v.maxPoints : d.maxPoints,
    shading,
    ramp,
    pointSize,
    layout:
      typeof v.layout === 'string' && Object.hasOwn(LAYOUTS, v.layout)
        ? (v.layout as TensorLayout)
        : d.layout,
    sliceIndex: index(v.sliceIndex) ? v.sliceIndex : d.sliceIndex,
    channel: v.channel === 'rgb' || index(v.channel) ? v.channel : d.channel,
    range:
      Array.isArray(range) && range.length === 2 && finite(range[0]) && finite(range[1])
        ? [range[0], range[1]]
        : d.range,
  };
}

function parsePeek(v: unknown): StoredPeek | null {
  if (!record(v) || !text(v.edgeId) || !record(v.from) || !record(v.screen) || !record(v.size))
    return null;
  const { from, screen, size } = v;
  if (!text(from.node) || !text(from.port)) return null;
  if (!finite(screen.x) || !finite(screen.y) || !finite(size.w) || !finite(size.h)) return null;
  if (!(size.w > 0 && size.h > 0)) return null;
  if (typeof v.view !== 'string' || !Object.hasOwn(VIEWS, v.view)) return null;
  if (
    !Array.isArray(v.path) ||
    !v.path.every((s) => record(s) && text(s.nodeId) && text(s.subgraphId))
  )
    return null;
  return {
    edgeId: v.edgeId,
    path: (v.path as Fields[]).map((s) => ({
      nodeId: s.nodeId as string,
      subgraphId: s.subgraphId as string,
    })),
    from: { node: from.node, port: from.port },
    screen: { x: screen.x, y: screen.y },
    size: { w: size.w, h: size.h },
    view: v.view as PeekView,
    viewAuto: typeof v.viewAuto === 'boolean' ? v.viewAuto : true,
    opts: parseOpts(v.opts),
    field: text(v.field) ? v.field : null,
  };
}

/** 按前后次序（z）排好，恢复时最前面的还在最前面。 */
export function storedPeeks(windows: readonly PeekWindow[]): StoredPeek[] {
  return [...windows]
    .sort((a, b) => a.z - b.z)
    .map(({ edgeId, path, from, screen, size, view, viewAuto, opts, field }) => ({
      edgeId,
      path,
      from,
      screen,
      size,
      view,
      viewAuto,
      opts,
      field,
    }));
}

/** 存着的布局还原成窗口。锁定的那次运行重启后已不在，一律解锁；数量按窗口上限截断。 */
export function peekWindowsFrom(stored: unknown): { windows: PeekWindow[]; topZ: number } {
  const windows: PeekWindow[] = [];
  const taken = new Set<string>();
  let webgl = 0;
  for (const item of Array.isArray(stored) ? stored : []) {
    const peek = parsePeek(item);
    if (!peek || windows.length >= PEEK_MAX_WINDOWS) continue;
    if (isWebglView(peek.view) && ++webgl > PEEK_MAX_WEBGL) continue;
    const id = newLocalId('peek', taken);
    taken.add(id);
    windows.push({ ...peek, id, z: windows.length + 1, locked: null });
  }
  return { windows, topZ: windows.length };
}

function readLayouts(): Fields {
  const stored = readStoredJson(PEEK_LAYOUT_KEY);
  return record(stored) ? stored : {};
}

export function recallPeekLayout(filePath: string): { windows: PeekWindow[]; topZ: number } {
  return peekWindowsFrom(readLayouts()[flowPathKey(filePath)]);
}

/** 窗口只属于当前层级（换层时别层的窗口会被关掉）：恢复时回到窗口所在的那一层，那层已不存在就留在顶层。 */
export function peekLevel(doc: GraphDoc, windows: readonly PeekWindow[]): SubPath {
  const level = windows[0]?.path ?? [];
  return pathIsValid(doc, level) ? level : [];
}

/** 打开了一张存过盘的图：换上它上次的窗口，并回到它们所在的层级。 */
export function restorePeekLayout(filePath: string): void {
  const restored = recallPeekLayout(filePath);
  useUiStore.getState().setPath(peekLevel(useGraphStore.getState().doc, restored.windows));
  usePeekStore.setState(restored);
}

export function rememberPeekLayout(filePath: string, windows: readonly PeekWindow[]): void {
  const layouts = readLayouts();
  const key = flowPathKey(filePath);
  delete layouts[key];
  if (windows.length > 0) layouts[key] = storedPeeks(windows);
  const keys = Object.keys(layouts);
  for (const old of keys.slice(0, Math.max(0, keys.length - LAYOUT_FILES_MAX))) delete layouts[old];
  writeStoredJson(PEEK_LAYOUT_KEY, layouts);
}

/** 窗口或图路径变了就记下来。切换、打开工作流的过程中不记：那时两个 store 可能分属不同的图，
 *  等过程结束（switching 复位）再按当时的图记一次；另存为换了路径也在那时记到新路径下。 */
export function startPeekLayoutSync(): () => void {
  let lastPath = useGraphStore.getState().filePath;
  let lastWindows = usePeekStore.getState().windows;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { path: string; windows: readonly PeekWindow[] } | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (pending) rememberPeekLayout(pending.path, pending.windows);
    pending = null;
  };
  const check = () => {
    if (isRestoringFlow() || useFlowTabsStore.getState().switching) return;
    const path = useGraphStore.getState().filePath;
    const windows = usePeekStore.getState().windows;
    if (path === lastPath && windows === lastWindows) return;
    if (path !== lastPath) flush();
    lastPath = path;
    lastWindows = windows;
    if (!path) return;
    pending = { path, windows };
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, WRITE_DELAY_MS);
  };
  const stops = [
    usePeekStore.subscribe(check),
    useGraphStore.subscribe(check),
    useFlowTabsStore.subscribe(check),
  ];
  return () => {
    stops.forEach((stop) => stop());
    flush();
  };
}
