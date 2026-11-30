import type { GraphDoc, OutputValue } from '@lyflow/contract';

export type {
  Diagnostic,
  ExecutionEvent,
  GraphDoc,
  GraphNode,
  OperatorManifestBundle,
  OutputValue,
  RunSummary,
} from '@lyflow/contract';

export interface CoreInfo {
  buildIdentity?: string | null;
  version?: string;
  operatorCount?: number;
  typeCount?: number;
  generation?: number;
  hotReload?: boolean;
}

export interface OutputInfo {
  port: string;
  type: string;
  elementCount?: number;
  byteSize?: number;
  value?: OutputValue;
}

export interface RunOutput {
  node: string;
  port: string;
  type: string;
  elementCount?: number;
  byteSize?: number;
  value?: OutputValue;
  missing?: boolean;
}

export type RunOutputs = Record<string, RunOutput>;

export interface CaptureOptions {
  policy: 'all' | 'selected' | 'failures' | 'metrics';
  outputs?: { nodeId: string; port: string }[] | undefined;
  maxBytes?: number | undefined;
}

export interface RunEnvelope {
  capture?: CaptureOptions;
  doc: GraphDoc;
  graphPath: string | null;
  targets?: string[] | null;
  mode?: string;
  previewMaxPoints?: number | null;
  previewBudgetMs?: number | null;
  sceneId?: string | null;
  force?: string[] | null;
  isolate?: string[] | null;
  /** 顶层图参数的取值 `{名字: 值}`（http-transport.md「params」）。带 recipe 的 run_graph 由配方合成。 */
  params?: Record<string, unknown> | null;
}
