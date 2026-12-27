// 库算子的状态：个数和最近一次扫描的问题。状态栏与工具栏「算子库」共用这一份。

import { create } from 'zustand';

import { errorMessage } from '../lib/errors';
import { holdTransport, type LibraryStatus } from '../transport';
import { LIBRARY_OP_PREFIX } from '../types/graph';
import type { OperatorManifestBundle } from '../types/manifest';
import { schedulePlan } from './cache';
import { useGraphStore } from './graph';
import { useManifestStore } from './manifest';
import { useUiStore } from './ui';
import { scheduleValidate } from './validation';

type LibrarySummary = Pick<LibraryStatus, 'count' | 'problems'>;

interface LibraryState {
  /** null = 后端还没答复：桌面端启动时在后台扫库目录，扫完才答。 */
  status: LibrarySummary | null;
}

export const useLibraryStore = create<LibraryState>(() => ({ status: null }));

export const libraryProblemText = (problems: readonly string[]) =>
  `库算子有 ${problems.length} 个问题：${problems[0]}`;

const libraryOps = (bundle: OperatorManifestBundle | null) =>
  bundle?.operators.filter((op) => op.id.startsWith(LIBRARY_OP_PREFIX)).length ?? 0;

let latest = 0;

async function syncLibrary(initialLoad: boolean): Promise<void> {
  const { host, current: sameHost } = holdTransport();
  const ticket = ++latest;
  const current = () => ticket === latest && sameHost();
  let status: LibrarySummary;
  try {
    status = await host.getLibraryStatus();
  } catch (error) {
    status = {
      count: libraryOps(useManifestStore.getState().bundle),
      problems: [`读取库状态失败：${errorMessage(error)}`],
    };
  }
  if (!current()) return;
  const previous = useLibraryStore.getState().status;
  const known = previous?.problems ?? [];
  useLibraryStore.setState({ status });
  if (status.problems.length > 0 && status.problems.join('\n') !== known.join('\n'))
    useUiStore.getState().showToast(libraryProblemText(status.problems), 'warn');

  // 启动通知可能早于事件订阅。桌面端首次拿到库状态时，Python 节点也可能刚装好。
  const startup = host.kind === 'tauri' && (!previous || initialLoad);
  if (!startup && status.count === libraryOps(useManifestStore.getState().bundle)) return;
  const fresh = await host.getManifest().catch(() => null);
  const manifest = useManifestStore.getState();
  if (!fresh || !current()) return;
  if (
    fresh.operators.length === manifest.bundle?.operators.length &&
    fresh.operators.every((op) => manifest.operatorsById.has(op.id))
  )
    return;
  manifest.replaceBundle(fresh, manifest.coreInfo?.generation ?? 0);
  const graph = useGraphStore.getState();
  schedulePlan(graph.doc, graph.filePath);
  scheduleValidate(graph.doc, graph.filePath);
}

/** 启动、重扫、保存到库、热重载都会换一份 manifest：每换一次就重新问一次库状态。返回停止函数。 */
export function followLibrary(): () => void {
  useLibraryStore.setState({ status: null });
  const stop = useManifestStore.subscribe((state, prev) => {
    if (state.bundle && state.bundle !== prev.bundle)
      void syncLibrary(!prev.coreInfo && !!state.coreInfo);
  });
  return () => {
    latest++;
    stop();
  };
}
