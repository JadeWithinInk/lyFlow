import fs from 'node:fs';
import path from 'node:path';

import type { GraphDoc } from './types.ts';

/** core 校验会把缺失的 schemaVersion / id / nodes / edges 当成默认值放过，必填字段在送出前查。 */
export function checkStructure(doc: Partial<GraphDoc>, where: string): void {
  const missing: string[] = [];
  if (typeof doc['schemaVersion'] !== 'number') missing.push('schemaVersion');
  if (typeof doc['id'] !== 'string') missing.push('id');
  if (!Array.isArray(doc.nodes)) missing.push('nodes');
  if (!Array.isArray(doc['edges'])) missing.push('edges');
  if (missing.length > 0) {
    throw new Error(
      `${where} 缺 GraphDoc 的必填字段：${missing.join('、')}（见 lyflow://schema/graph-doc）`,
    );
  }
}

export function readGraphDoc(file: string): GraphDoc {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`读取 ${file} 失败：${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return JSON.parse(text) as GraphDoc;
  } catch (e) {
    throw new Error(`${file} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
}

export function applySet(doc: GraphDoc, set: Record<string, unknown>): GraphDoc {
  for (const [key, value] of Object.entries(set)) {
    const dot = key.lastIndexOf('.');
    if (dot <= 0 || dot === key.length - 1) {
      throw new Error(`set 的键写法是 <nodeId>.<param>，收到 ${key}`);
    }
    const nodeId = key.slice(0, dot);
    const param = key.slice(dot + 1);
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) throw new Error(`图里没有节点 ${nodeId}`);
    node.params = { ...(node.params ?? {}), [param]: value };
  }
  return doc;
}

interface GraphInput {
  graph?: unknown;
  graphPath?: string | undefined;
  baseDir?: string | undefined;
  set?: Record<string, unknown> | undefined;
  graphParams?: Record<string, unknown> | undefined;
}

export interface ResolvedGraph {
  doc: GraphDoc;
  graphPath: string | null;
}

export function envelopeGraphPath(
  graphPath: string | undefined,
  baseDir: string | undefined,
): string | null {
  if (baseDir) return `${baseDir.replace(/[\\/]+$/, '')}/graph.lyflow.json`;
  if (!graphPath) return null;
  if (path.isAbsolute(graphPath)) return null;
  return graphPath.replace(/\\/g, '/');
}

export function resolveGraph(input: GraphInput): ResolvedGraph {
  const hasGraph = input.graph !== undefined && input.graph !== null;
  if (hasGraph && input.graphPath) {
    throw new Error('graph 与 graphPath 只能给一个');
  }
  let doc: GraphDoc;
  if (hasGraph) {
    doc = structuredClone(input.graph) as GraphDoc;
  } else if (input.graphPath) {
    doc = readGraphDoc(input.graphPath);
  } else {
    throw new Error('给 graph（内联的 GraphDoc）或 graphPath（本地图文件）其中一个');
  }
  checkStructure(doc, hasGraph ? 'graph' : (input.graphPath as string));
  if (input.set) applySet(doc, input.set);
  return { doc, graphPath: envelopeGraphPath(input.graphPath, input.baseDir) };
}
