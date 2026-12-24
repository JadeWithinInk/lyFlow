import { useEffect } from 'react';

import { errorMessage } from '../lib/errors';
import { restorePeekLayout, startPeekLayoutSync } from '../lib/peekLayout';
import { autoRunOnCommit } from '../lib/preview';
import { refreshCacheStats, requestPlan, schedulePlan } from '../store/cache';
import {
  cancelCurrentRun,
  startRun,
  subscribeExecutionEvents,
  useExecutionStore,
} from '../store/execution';
import { isRestoringFlow } from '../store/flowTabs';
import { onCommitted, useGraphStore } from '../store/graph';
import { followLibrary } from '../store/library';
import { useManifestStore } from '../store/manifest';
import { useRecipeStore } from '../store/recipe';
import { followGraphPath, loadRecipesFor } from '../store/recipeFiles';
import { useRunHistoryStore } from '../store/runHistory';
import { useUiStore } from '../store/ui';
import { scheduleValidate } from '../store/validation';
import { useTransportListener } from './useTransportListener';

export function useWorkspaceSync(): void {
  // 连线被 store 拒绝时冒泡成提示
  const rejection = useGraphStore((s) => s.lastRejection);
  useEffect(() => {
    if (!rejection) return;
    useUiStore.getState().showToast(rejection, 'warn');
    useGraphStore.getState().clearRejection();
  }, [rejection]);

  // -- 执行事件流 -----------------------------------------------------------
  useEffect(() => {
    void subscribeExecutionEvents();
    void refreshCacheStats();
  }, []);

  useEffect(() => followLibrary(), []);

  // -- 热重载（ADR-0009）与库重扫：换 manifest，当前 doc 一个字不动 -------------------
  useTransportListener((host) =>
    host.onManifestUpdated((e) => {
      const { coreInfo } = useManifestStore.getState();
      const reloaded = coreInfo !== null && coreInfo.generation !== e.generation;
      useManifestStore.getState().replaceBundle(e.manifest, e.generation);
      const graph = useGraphStore.getState();
      useUiStore
        .getState()
        .showToast(`${reloaded ? 'core 已热重载' : '算子已更新'}（${e.operatorCount} 个算子）`);
      // 算子可能被删掉了：重新编译一次，缺算子的节点会在画布上变成「算子缺失」
      void schedulePlan(graph.doc, graph.filePath);
      scheduleValidate(graph.doc, graph.filePath);
    }),
  );
  useTransportListener((host) =>
    host.onCoreReloadFailed((e) => {
      useUiStore
        .getState()
        .showToast(
          `core 热重载失败，仍在用第 ${e.generation} 代：${e.problems[0] ?? '未知原因'}`,
          'warn',
        );
    }),
  );

  // -- 自动运行管所有改参数的方式（2026-10-04，修订 ADR-0011）：提交了一步就攒起来补一次正式运行 -------------
  useEffect(() => onCommitted(autoRunOnCommit), []);

  useEffect(() => startPeekLayoutSync(), []);

  // -- 精确 stale（ADR-0007）：doc 每次变就 debounce 重编一次 ------------------
  // 实时校验（m8-plan L16）跟着同一个信号走：错误在拼的时候就标出来，不必等跑完。
  useEffect(() => {
    const graph = useGraphStore.getState();
    void schedulePlan(graph.doc, graph.filePath);
    scheduleValidate(graph.doc, graph.filePath);
    const stopGraph = useGraphStore.subscribe((state, prev) => {
      if (isRestoringFlow()) return;
      if (state.doc === prev.doc && state.filePath === prev.filePath) return;
      if (state.doc !== prev.doc) useExecutionStore.getState().markStale();
      schedulePlan(state.doc, state.filePath);
      scheduleValidate(state.doc, state.filePath);
    });
    // 当前配方的覆盖变了（切配方，或改了当前配方里的值）：doc 没动，但交给 core 的取值变了 ——
    // 计划（stale 与「将重算 N 个」）与诊断跟着重算（K5、P3.8）。切换配方时开着「自动运行」就照常补一次运行
    const stopRecipe = useRecipeStore.subscribe((state, prev) => {
      if (isRestoringFlow()) return;
      if (state.overrides === prev.overrides) return;
      const g = useGraphStore.getState();
      useExecutionStore.getState().markStale();
      schedulePlan(g.doc, g.filePath);
      scheduleValidate(g.doc, g.filePath);
      // 只跟着人切的那一下跑：打开图时选中默认配方、撤销把当前配方撤没了，都不该自己跑起来
      if (state.current === prev.current || state.switchedBy !== 'user') return;
      const ui = useUiStore.getState();
      const exec = useExecutionStore.getState();
      if (!ui.autoRun || exec.runStatus === 'idle' || exec.preview || g.doc.nodes.length === 0)
        return;
      void startRun(g.doc, g.filePath, { auto: true }).catch((e: unknown) => {
        ui.showToast(errorMessage(e), 'warn');
      });
    });
    // 配方跟着图走（P3.1）：换了一张图（打开、新建）就读它旁边的 <图名>.recipes/；同一张图只是换了路径
    // （第一次存盘）就只换目录。放在订阅里而不是 openPath 里：宿主与脚本直接 loadDoc 也一样生效
    void loadRecipesFor(graph.filePath);
    const stopFiles = useGraphStore.subscribe((state, prev) => {
      if (isRestoringFlow()) return;
      if (state.epoch !== prev.epoch) {
        void loadRecipesFor(state.filePath);
        // 换了一张图（打开、新建）：上一张图那次运行的范围不能拿来「↻ 重跑」这一张（节点 id 常常同名）
        // 上一张图的运行结果（节点表、判定计数、「↻ 重跑」的范围）都不属于这一张：节点 id 常常同名，不清掉的话
        // 工具栏的「NG 1」会指到这一张同名的节点上。还在跑的先取消（清掉 runId 之后就没法取消了）
        const exec = useExecutionStore.getState();
        if (exec.runStatus === 'running') void cancelCurrentRun().catch(() => {});
        exec.reset();
        // 调参记录是这张图的：换图就清空，序号从头数
        useRunHistoryStore.getState().clear();
        // 打开之后要适配画布：预览最大化着（画布 0 宽）就先还原
        useUiStore.getState().setViewerMaximized(false);
        if (state.filePath) restorePeekLayout(state.filePath);
      } else if (state.filePath !== prev.filePath) followGraphPath(state.filePath);
    });
    return () => {
      stopGraph();
      stopRecipe();
      stopFiles();
    };
  }, []);

  // 一次正式运行收场就立刻重编一次（修订一 V5）：plan 的 cached 是「现在点下去会不会真算」的
  // 依据，只随 doc 变化重编的话，刚跑完的节点仍被当成「没缓存」，按钮上的预告就是错的
  useEffect(
    () =>
      useExecutionStore.subscribe((state, prev) => {
        if (prev.runStatus !== 'running' || state.runStatus === 'running' || state.preview) return;
        const graph = useGraphStore.getState();
        void requestPlan(graph.doc, graph.filePath);
      }),
    [],
  );
}
