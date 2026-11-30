// 主预览的取数（从 Viewer3D 抽出来，docs/compare-plan.md §3.2）：给一个节点（路径 + 局部 id），
// 订阅它的状态与输出统计、决定显示点云还是值、取点云（自己的，或沿输入边借上游的当底图）。
// 普通模式调一次（A）；对比模式调两次（A、B）。B 冻结时给 frozen，原样返回快照，不订阅结果、不发请求。

import { useEffect, useMemo, useState } from 'react';

import {
  cloudPortsOf,
  cloudPortType,
  findBaseCloud,
  firstCloudPort,
  type BaseCloud,
} from '../lib/basecloud';
import { fetchCloudPayload } from '../lib/profileFetch';
import { cacheKey, cloudCache, dropOtherRuns, fetchCloud, putCache } from '../lib/cloudCache';
import { augmentOperators, levelOf, resolveOutput } from '../lib/subgraph';
import { hasPoseScene, viewerContentFor, type ViewerContent } from '../lib/viewRule';
import { transport } from '../transport';
import type { CompareSlot, CompareSnapshot } from '../store/compare';
import { aggregatedNodes, useExecutionStore } from '../store/execution';
import { useGraphStore } from '../store/graph';
import { useManifestStore } from '../store/manifest';
import { useUiStore } from '../store/ui';
import { type CloudPayload, type NodeState, type OutputStat } from '../types/execution';
import type { GraphNode } from '../types/graph';
import type { OperatorDesc } from '../types/manifest';
import { errorMessage } from '../lib/errors';

/** 当前展示的东西。永远一起换：拆成几个 useState 的话，切换节点时会出现「标题是新节点、
 *  点云还是旧节点」的中间态 —— 肉眼看不见，但验收脚本会稳定读到它。 */
export interface Display {
  nodeId: string | null;
  /** 这片云属于哪一次运行。验收脚本用它量「事件到渲染」的延迟。 */
  runId: string | null;
  cloud: CloudPayload | null;
  status: string | null;
  /** 这片云是从上游借来的底图时，借的是谁。自己有云时为 null。 */
  base: BaseCloud | null;
  /** 这片云是节点自己哪个输出端口的（`<port>.<field>` 也算）。借来的底图、没有云时为 null。 */
  port: string | null;
  /** 取数那一刻这次运行是不是预览运行（ADR-0011）。 */
  preview: boolean;
  /** 显示的是哪种内容：重跑时只有同一种内容才留着上一片云。 */
  content?: ViewerContent;
  /** 正在重跑、屏幕上还是上一次的云（状态缩到角上）。 */
  busy?: boolean;
  /** 节点出错了，画面上是它的输入（base 是取自谁）：状态挪到角上，错误原文与「定位」照旧给。 */
  failed?: boolean;
}

function sameBase(a: BaseCloud | null, b: BaseCloud | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.localId === b.localId &&
    a.label === b.label &&
    a.resolved.nodeId === b.resolved.nodeId &&
    a.resolved.port === b.resolved.port &&
    a.direct === b.direct &&
    a.type === b.type
  );
}

/** 取数 effect 随图的每一次改动重跑（拖节点时每帧一次），算出来的展示多半与上一次相同：
 *  沿用旧对象，预览不必再多提交一轮。 */
function keepSame(prev: Display, next: Display): Display {
  const same =
    prev.nodeId === next.nodeId &&
    prev.runId === next.runId &&
    prev.cloud === next.cloud &&
    prev.status === next.status &&
    sameBase(prev.base, next.base) &&
    prev.port === next.port &&
    prev.preview === next.preview &&
    prev.content === next.content &&
    prev.busy === next.busy &&
    prev.failed === next.failed;
  return same ? prev : next;
}

interface ViewerSourceInput {
  /** null = 没有节点可看。 */
  slot: CompareSlot | null;
  /** 没有节点时的提示（「选中一个节点查看它的输出」/「选中了多个节点」）。 */
  idleText: string;
  maxPoints: number;
  /** 手动选的内容（ui.viewerContentPick 里对这个节点的那一条）；null = 按类型自动。 */
  pick: ViewerContent | null;
  /** 手动选的点云输出（ui.viewerPortPick）；null 或不是这个节点的点云口 = 第一个点云输出。 */
  portPick?: string | null | undefined;
  /** 给了就原样返回快照：不订阅这次运行之后的结果，也不再向后端要东西（C3）。 */
  frozen: CompareSnapshot | null;
}

export interface ViewerSource {
  display: Display;
  loading: boolean;
  node: GraphNode | undefined;
  op: OperatorDesc | undefined;
  state: NodeState | undefined;
  outputs: readonly OutputStat[] | undefined;
  /** 实际显示的内容：手动选的优先，否则按类型自动。 */
  content: ViewerContent;
  autoContent: ViewerContent;
  /** 节点的全部点云输出（预览栏多于一个时给个下拉框）。 */
  cloudPorts: readonly string[];
}

export function useViewerSource({
  slot,
  idleText,
  maxPoints,
  pick,
  portPick = null,
  frozen,
}: ViewerSourceInput): ViewerSource {
  const path = slot?.path;
  const nodeId = slot?.nodeId ?? null;
  const doc = useGraphStore((s) => s.doc);
  const node = useMemo(
    () => (path && nodeId ? levelOf(doc, path).nodes.find((n) => n.id === nodeId) : undefined),
    [doc, path, nodeId],
  );
  // 按节点表实际反映的那一次运行取数：带 targets 的运行还在排队时，它的 runId 在 core 里什么都取不到（ADR-0027）
  const runId = useExecutionStore((s) => s.resultRunId);
  const runStatus = useExecutionStore((s) => s.runStatus);
  const isPreview = useExecutionStore((s) => s.preview);
  const previewMaxPoints = useUiStore((s) => s.previewMaxPoints);
  // 只订阅**这一个节点的状态字符串**，不要订阅整张 nodes Map ——
  // 那张 Map 每来一条事件就是新引用，会排起一队几十兆的 IPC（见 README「踩过的坑」）。
  const liveState = useExecutionStore((s) =>
    path && nodeId ? aggregatedNodes(path, s.nodes).get(nodeId)?.state : undefined,
  );
  // 被上游连带取消的（upstream_failed）与出错一样盖住画面：结果已经作废，不是「还在算」
  const liveCode = useExecutionStore((s) =>
    path && nodeId ? aggregatedNodes(path, s.nodes).get(nodeId)?.errors[0]?.code : undefined,
  );
  // 出错时指着哪个输入口（insufficient_points 的 cloud 这类）：画它的输入时先画那个口接的云
  // 子图 / 库算子节点的错误是里面的叶子报的（errorSource）：portName 是叶子的口、不是这个节点的输入口，不用（同 ViewerStatus 对 paramPath）
  const liveErrorPort = useExecutionStore((s) => {
    const exec = path && nodeId ? aggregatedNodes(path, s.nodes).get(nodeId) : undefined;
    return exec && !exec.errorSource ? exec.errors[0]?.portName : undefined;
  });
  // 叠画用的非点云输出（G7）。stats 是事件里那一份，引用稳定，不会每帧新建。
  const liveOutputs = useExecutionStore((s) =>
    path && nodeId ? aggregatedNodes(path, s.nodes).get(nodeId)?.stats?.outputs : undefined,
  );
  const operatorsById = useManifestStore((s) => s.operatorsById);
  const ops = useMemo(
    () => augmentOperators(operatorsById, doc.subgraphs),
    [operatorsById, doc.subgraphs],
  );
  const bundles = useManifestStore((s) => s.bundle?.bundles);
  const op = node ? ops.get(node.op) : undefined;
  const cloudPorts = useMemo(
    () => (node ? cloudPortsOf(ops, node.op, bundles) : []),
    [ops, node, bundles],
  );

  const outputs = frozen ? frozen.outputs : liveOutputs;
  // 显示点云场景还是值的表格（lib/viewRule）。类型取这次运行的实际类型，没跑过就用声明的 ——
  // 不必等运行结束才知道该显示什么。
  const autoContent = useMemo<ViewerContent>(
    () =>
      op
        ? viewerContentFor(
            op.outputs.map((o) => outputs?.find((st) => st.port === o.name)?.type ?? o.type),
            bundles,
            op.inputs.map((i) => i.type),
            outputs,
          )
        : 'cloud',
    [op, outputs, bundles],
  );
  const content: ViewerContent = frozen ? frozen.content : (pick ?? autoContent);

  const [display, setDisplay] = useState<Display>({
    nodeId: null,
    runId: null,
    cloud: null,
    status: '未运行',
    base: null,
    port: null,
    preview: false,
  });
  const [loading, setLoading] = useState(false);
  const notRun = !runId || runStatus === 'idle';

  // -- 取点云 ---------------------------------------------------------------
  useEffect(() => {
    if (frozen) return;
    let cancelled = false;
    const show = (
      status: string | null,
      payload: CloudPayload | null = null,
      base: BaseCloud | null = null,
      port: string | null = null,
    ) => {
      if (cancelled) return;
      setDisplay((prev) =>
        keepSame(prev, {
          nodeId,
          runId: runId ?? null,
          cloud: payload,
          status,
          base,
          port,
          preview: isPreview,
          content,
        }),
      );
    };

    if (!node || !path) {
      setLoading(false);
      show(idleText);
      return;
    }
    if (notRun || !runId) {
      setLoading(false);
      show('未运行');
      return;
    }
    // 取一片云来画（自己的输出，或借来的底图 / 出错节点的输入）。failed 给了就是出错节点的输入：状态一直是它，
    // 取不到（上游这次也没产出）就照旧只写出错
    const fetchAndShow = (
      resolved: { nodeId: string; port: string },
      base: BaseCloud | null,
      port: string | null,
      failed: string | null,
    ) => {
      const statusOf = (p: CloudPayload) =>
        failed ?? (p.pointCount === 0 ? '该节点的点云是空的' : null);
      const shown = (status: string | null, payload: CloudPayload | null) => {
        if (cancelled) return;
        setDisplay((prev) =>
          keepSame(prev, {
            nodeId,
            runId: runId ?? null,
            cloud: payload,
            status,
            base: payload ? base : null,
            port: payload ? port : null,
            preview: isPreview,
            content,
            ...(failed && payload ? { failed: true } : {}),
          }),
        );
      };
      dropOtherRuns(runId);
      const type =
        base?.type ??
        (port && liveOutputs?.find((o) => o.port === port)?.type === 'Profile'
          ? 'Profile'
          : port
            ? cloudPortType(ops, node.op, port, bundles)
            : 'PointCloud');
      const cap =
        type === 'Profile' ? 0 : isPreview ? Math.min(maxPoints, previewMaxPoints) : maxPoints;
      const key = cacheKey(runId, resolved.nodeId, resolved.port, cap);
      const hit = cloudCache.get(key);
      if (hit) {
        // 命中也要 delete+set 一下，否则 LRU 的「最近使用」永远不更新
        putCache(key, hit);
        setLoading(false);
        shown(statusOf(hit), hit);
        return;
      }
      setLoading(true);
      void (async () => {
        try {
          // 预览时没必要拉超过预览点数的量：那条路径上本来就不会有更多点
          const payload = await fetchCloud(key, async () => {
            const [cloud, infos] = await Promise.all([
              fetchCloudPayload(transport, type, runId, resolved.nodeId, resolved.port, cap),
              transport.getOutputInfo(runId, resolved.nodeId).catch(() => []),
            ]);
            const sourceCloudId = infos.find((info) => info.port === resolved.port)?.sourceCloudId;
            return {
              ...cloud,
              ...(sourceCloudId ? { sourceCloudId } : {}),
              sampleStride: cloud.profile
                ? 1
                : cap > 0
                  ? Math.max(1, Math.ceil(cloud.totalPoints / cap))
                  : 1,
            };
          });
          if (cancelled) return;
          shown(statusOf(payload), payload);
        } catch (e) {
          shown(failed ?? errorMessage(e), null);
        } finally {
          // 这里**不看 cancelled**：切换节点会作废旧请求，若那时不放下 loading，
          // 而新节点又不需要发请求（比如没有点云输出），界面就永远停在「正在取点云…」。
          setLoading(false);
        }
      })();
    };

    if (liveState === 'error') {
      // 出错多半是数据的问题（点太少、ROI 里是空的）：把它的输入画出来 —— 报错指着哪个输入口就画那个口接的云，
      // 没指就沿输入边往上找最近的一片。以前整块盖上「该节点运行出错」，要自己去找输入边、开连线查看器
      // 只输出值的量测节点也画（值反正没出来）；图像由 ImagePane 自己管
      const input =
        content !== 'image' ? findBaseCloud(doc, path, node.id, ops, bundles, liveErrorPort) : null;
      if (!input) {
        setLoading(false);
        show('该节点运行出错');
        return;
      }
      fetchAndShow(input.resolved, input, null, '该节点运行出错');
      return () => {
        cancelled = true;
      };
    }
    if (liveState === 'cancelled' && liveCode === 'upstream_failed') {
      setLoading(false);
      show('上游节点出错，这个节点没有执行');
      return;
    }
    if (liveState !== 'done' && liveState !== 'skipped') {
      setLoading(false);
      const text = liveState === 'running' ? '正在计算…' : '该节点尚未产出结果';
      // 同一个节点、同一种内容重跑：留着上一片云（图像模式的 lastGood 同一个意思），状态缩到角上。以前一重跑就摘掉
      // 点、盖上整块「正在计算…」，拖参数时每 30 ms 一次的预览让画面一闪一闪。runId 仍是屏幕上那片云的那次运行
      setDisplay((prev) =>
        keepSame(
          prev,
          prev.nodeId === nodeId && prev.cloud && prev.content === content
            ? { ...prev, status: text, busy: true }
            : {
                nodeId,
                runId: runId ?? null,
                cloud: null,
                status: text,
                base: null,
                port: null,
                preview: isPreview,
                content,
              },
        ),
      );
      return;
    }
    // 显示值时不取云：值就在事件里（stats.outputs），底图也用不上。
    // 图像由 ImagePane 自己按级别取（docs/image-plan.md 阶段 3），这里同样不取云
    if (content === 'value' || content === 'image') {
      setLoading(false);
      show(null);
      return;
    }
    // 自己有云就用自己的；没有就沿输入边往上游借最近的一片当底图，几何叠在它上面 ——
    // 只输出 Box2D/Line2D 的节点若显示成空白，用户就看不出框压在剖面的哪里。
    // Bundle 里的点云字段也算「自己的云」（`<port>.<field>`，m8-plan L3）。
    const port =
      portPick && cloudPorts.includes(portPick)
        ? portPick
        : firstCloudPort(ops, node.op, bundles, liveOutputs);
    let base: BaseCloud | null = null;
    // 子图节点的结果在内部那个叶子上，按路径查结果仓（F2）
    let resolved = port ? resolveOutput(doc, path, node.id, port) : null;
    if (port && !resolved) {
      setLoading(false);
      show('这个算子的内部结果查不到（库算子的定义在库文件里）');
      return;
    }
    if (!port) {
      if (hasPoseScene(liveOutputs)) {
        setLoading(false);
        show(null);
        return;
      }
      base = findBaseCloud(doc, path, node.id, ops, bundles);
      resolved = base?.resolved ?? null;
    }
    if (!resolved) {
      setLoading(false);
      show('该节点无点云输出，上游也没有可当底图的点云');
      return;
    }

    fetchAndShow(resolved, base, port, null);

    return () => {
      cancelled = true;
    };
    // 依赖的是「还没运行」这个布尔值而不是 runStatus 本身：running → ok 不该让取数重来一遍
  }, [
    frozen,
    node,
    nodeId,
    idleText,
    runId,
    notRun,
    liveState,
    liveCode,
    liveErrorPort,
    maxPoints,
    doc,
    path,
    isPreview,
    previewMaxPoints,
    ops,
    bundles,
    liveOutputs,
    content,
    portPick,
    cloudPorts,
  ]);

  const frozenDisplay = useMemo<Display | null>(
    () =>
      frozen
        ? {
            nodeId,
            runId: frozen.runId,
            cloud: frozen.cloud,
            status: null,
            base: frozen.base,
            port: frozen.cloudPort,
            preview: frozen.preview,
          }
        : null,
    [frozen, nodeId],
  );

  return {
    display: frozenDisplay ?? display,
    loading: frozen ? false : loading,
    node,
    op,
    state: frozen ? 'done' : liveState,
    outputs,
    content,
    autoContent,
    cloudPorts,
  };
}
