// OperatorManifest 与片段的类型由 schema 生成（packages/contract），这里只放编辑器自己的类型与小工具。

import type { ManifestSnippet } from '@lyflow/contract';

export type {
  BundleDesc,
  BundleField,
  Capabilities,
  Condition,
  CurveValue,
  EnumOption,
  FileFilter,
  Importer,
  ManifestSnippet,
  OperatorDesc,
  OperatorManifestBundle,
  Param,
  ParamSpec,
  ParamType,
  Port,
  PortContract,
  PortType,
  RoiBackdrop,
  SnippetEdge,
  SnippetNode,
  SnippetPortHint,
  SnippetPorts,
  TransformValue,
} from '@lyflow/contract';

/** `Bundle<k>` → k；不是这种写法返回 null。 */
export function bundleKindOf(type: string): string | null {
  const m = /^Bundle<([^<> ]+)>$/.exec(type);
  return m?.[1] ?? null;
}

/** 片段（`*.lyflow-snippet.json`）。来源两处：manifest 的 snippets（算子包随附）与宿主扫描的用户目录。 */
export interface SnippetDesc extends ManifestSnippet {
  /** 用户目录里的那些：从哪个文件读来的。 */
  source?: string;
}

export interface CoreInfo {
  version: string;
  operatorCount: number;
  typeCount: number;
  /** 热重载换了几代。0 = 启动时加载的那一份（ADR-0009）。 */
  generation?: number;
  /** 开发期才是 true：安装包里没有可盯的 CMake 产物。 */
  hotReload?: boolean;
}
