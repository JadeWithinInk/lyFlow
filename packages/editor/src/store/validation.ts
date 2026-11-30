// 实时校验（m8-plan L16）：doc 一变就 debounce 调一次 core 的 validate（M7 的 OperatorDesc::validate
// 钩子在里面），诊断按节点挂到画布与 Inspector 上。判定全在 C++，这里只存结论 —— 与 stale 同一条路
// （ADR-0007），前端不重新实现任何一条校验。

import { useMemo } from 'react';
import { create } from 'zustand';

import { pathPrefix, type SubPath } from '../lib/subgraph';
import { transport } from '../transport';
import { runParamsOf } from './recipe';
import { useUiStore } from './ui';
import { isMigration, type GraphDiagnostic } from '../types/execution';
import type { GraphDoc } from '../types/graph';

/** 拖框时每帧都改参数，攒一下再问；比 plan 的 150 ms 稍长，拖动停下来之后一眨眼就出结果。 */
const DEBOUNCE_MS = 200;

interface ValidationState {
  /** 事件里的 nodeId 是**路径**（子图内部是 `outer/inner`），键原样。迁移诊断也在里面。 */
  byNode: ReadonlyMap<string, GraphDiagnostic[]>;
  /** 不属于任何节点的那些（nodeId 为空）：图参数的取值不合它自己的规格（param-recipe P1.2，
   *  paramPath 是图参数名）、图级结构问题。Inspector 的图参数简表按 paramPath 挂到对应那一行。 */
  graphLevel: readonly GraphDiagnostic[];
  /** 最近一次校验的时刻（performance.now）。验收脚本拿它量「拖完到标红」的延迟。 */
  at: number;
  set(diags: GraphDiagnostic[]): void;
  reset(): void;
}

const EMPTY: ReadonlyMap<string, GraphDiagnostic[]> = new Map();
const NO_DIAGS: readonly GraphDiagnostic[] = [];

export const useValidationStore = create<ValidationState>((set) => ({
  byNode: EMPTY,
  graphLevel: NO_DIAGS,
  at: 0,
  set(diags) {
    const byNode = new Map<string, GraphDiagnostic[]>();
    const graphLevel: GraphDiagnostic[] = [];
    for (const d of diags) {
      if (!d.nodeId) {
        graphLevel.push(d);
        continue;
      }
      const list = byNode.get(d.nodeId);
      if (list) list.push(d);
      else byNode.set(d.nodeId, [d]);
    }
    set({
      byNode: byNode.size === 0 ? EMPTY : byNode,
      graphLevel: graphLevel.length === 0 ? NO_DIAGS : graphLevel,
      at: performance.now(),
    });
  },
  reset() {
    set({ byNode: EMPTY, graphLevel: NO_DIAGS, at: 0 });
  },
}));

let timer: ReturnType<typeof setTimeout> | null = null;
let ticket = 0;

export function invalidateValidationRequests(): void {
  ticket += 1;
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

/** doc 变了就重新校验。晚发的那次赢，与 schedulePlan 同一套 debounce + ticket。 */
export function scheduleValidate(doc: GraphDoc, graphPath: string | null): void {
  if (transport.kind === 'static') return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void requestValidate(doc, graphPath);
  }, DEBOUNCE_MS);
}

export async function requestValidate(doc: GraphDoc, graphPath: string | null): Promise<void> {
  if (transport.kind === 'static') return;
  const mine = ++ticket;
  try {
    // 校验合并后的有效值（K5）：诊断说的是当前配方下的这张图，不是 doc 里的 default
    const diags = await transport.validateGraph(doc, graphPath, runParamsOf(doc));
    if (mine !== ticket) return;
    useValidationStore.getState().set(diags);
  } catch {
    // 校验本身失败（core 换代中、结构坏了）不是编辑期该弹窗的事：清掉旧结论，别留幽灵红框
    if (mine === ticket) useValidationStore.getState().reset();
  }
}

let cache: {
  path: SubPath;
  byNode: ReadonlyMap<string, GraphDiagnostic[]>;
  result: Map<string, GraphDiagnostic[]>;
} | null = null;

/** 当前层级的「本地 id → 诊断」。子图节点收它内部全部节点的诊断。 */
function validationAt(
  path: SubPath,
  byNode: ReadonlyMap<string, GraphDiagnostic[]>,
): ReadonlyMap<string, GraphDiagnostic[]> {
  if (cache && cache.path === path && cache.byNode === byNode) return cache.result;
  const prefix = pathPrefix(path);
  const result = new Map<string, GraphDiagnostic[]>();
  for (const [id, list] of byNode) {
    if (prefix && !id.startsWith(prefix)) continue;
    const rest = id.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    const local = slash < 0 ? rest : rest.slice(0, slash);
    const merged = result.get(local);
    if (merged) merged.push(...list);
    else result.set(local, [...list]);
  }
  cache = { path, byNode, result };
  return result;
}

const NONE: GraphDiagnostic[] = [];

/** 某节点在**当前层级**的校验诊断（error 与 warning 都在，调用方自己挑）。 */
export function useNodeValidation(localId: string): GraphDiagnostic[] {
  const path = useUiStore((s) => s.path);
  return useValidationStore((s) => validationAt(path, s.byNode).get(localId) ?? NONE);
}

/** 画布上标红的：error，加上迁移诊断。core 把迁移记成 warning，但编辑器不写回，图里仍是旧写法，要用户改。 */
export function errorsOf(diags: readonly GraphDiagnostic[]): GraphDiagnostic[] {
  return diags.filter((d) => d.severity === 'error' || isMigration(d));
}

/** 诊断显示的那句话。迁移诊断的原文说「已从…迁移到…」，编辑器并没有改写，换成要用户做什么。 */
export function diagnosticText(d: GraphDiagnostic): string {
  return isMigration(d) ? `旧版本节点，需手动改成 ${d.op} v${d.opVersion}` : d.message;
}

/** 某个顶层图参数身上的校验诊断（nodeId 为空、paramPath 是它的名字）。 */
export function useGraphParamValidation(name: string): GraphDiagnostic[] {
  const all = useValidationStore((s) => s.graphLevel);
  return useMemo(() => all.filter((d) => d.paramPath === name), [all, name]);
}
