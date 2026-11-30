// 由 packages/contract/scripts/generate.mjs 从 schema/snippet.schema.json 生成，不要手改。

import type { Semver } from './operator-manifest.js';

/**
 * 片段文件 *.lyflow-snippet.json（m8-plan L14）：一组节点 + 边 + 对外端口提示。插入就是带自动连线的粘贴，插完是普通节点，没有展开 / 收回。节点与边的写法与 GraphDoc 相同，只是 id 在片段内唯一即可（插入时重新分配）。
 */
export interface LyFlowSnippet {
  schemaVersion: 1;
  /**
   * 全局唯一，用 . 分命名空间，例如 gap.measure_skeleton。
   */
  id: string;
  /**
   * 面板上显示的名字。
   */
  label: string;
  /**
   * 面板里的分组。
   */
  category?: string;
  doc?: string;
  nodes: SnippetNode[];
  edges?: SnippetEdge[];
  ports?: SnippetPorts;
}

export interface SnippetNode {
  id: string;
  op: string;
  opVersion?: Semver;
  /**
   * 稀疏参数，与 GraphDoc 相同。
   */
  params?: {
    [k: string]: unknown;
  };
  ui?: {
    position?: {
      x: number;
      y: number;
    };
    title?: string;
  };
}

export interface SnippetEdge {
  from: SnippetPortRef;
  to: SnippetPortRef;
}

/**
 * 对外端口提示。inputs = 插入时要自动连线的输入（片段里没接边的那些）；outputs = 片段对外给出的输出，只作说明。
 */
export interface SnippetPorts {
  inputs?: SnippetPortHint[];
  outputs?: SnippetPortHint[];
}

export interface SnippetPortRef {
  node: string;
  port: string;
}

export interface SnippetPortHint {
  node: string;
  port: string;
  /**
   * 给人看的一句话。
   */
  hint?: string;
}
