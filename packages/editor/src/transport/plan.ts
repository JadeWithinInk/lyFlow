import type { GraphDiagnostic, PlanNode } from '../types/execution';

/** 校验没过时后端返回的是诊断数组而不是计划数组（ADR-0007），两者靠 cacheKey 区分：诊断里永远没有它。
 *  没过就当作空计划。 */
export function planOrEmpty(out: PlanNode[] | GraphDiagnostic[]): PlanNode[] {
  const items = out as { cacheKey?: unknown }[];
  if (items.some((n) => typeof n.cacheKey !== 'string')) return [];
  return out as PlanNode[];
}
