// GraphDoc 的类型由 schema/graph-doc.schema.json 生成（packages/contract），这里只放编辑器自己的常量与派生类型。
// ADR-0002：这是**唯一数据模型**，React Flow 的 Node/Edge 只是渲染派生产物。

import type { GraphEdge, GraphNode } from '@lyflow/contract';

export type {
  GraphDoc,
  GraphEdge,
  GraphGroup,
  GraphNode,
  GraphOutput,
  GraphParam,
  NodeUi,
  PortRef,
  SubInput,
  SubOutput,
  SubParam,
  SubParamBind,
  SubgraphDef,
} from '@lyflow/contract';

export const GRAPH_SCHEMA_VERSION = 1;

/** `sub:` 前缀标记一个引用图内子图定义的节点。 */
export const SUBGRAPH_OP_PREFIX = 'sub:';
/** 库算子的 id 前缀，由 C++ 扫描库目录时注册。 */
export const LIBRARY_OP_PREFIX = 'lib.';

export function subgraphIdOf(opId: string): string | null {
  return opId.startsWith(SUBGRAPH_OP_PREFIX) ? opId.slice(SUBGRAPH_OP_PREFIX.length) : null;
}

/** 图里的一个层级：顶层是 doc 本身，进了子图就是那份定义。 */
export interface GraphLevel {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
