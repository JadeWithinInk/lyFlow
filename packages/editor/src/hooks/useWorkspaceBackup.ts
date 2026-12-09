import type { ReactFlowInstance } from '@lyflow/react-flow';
import { useEffect, useRef } from 'react';

import {
  autosaveTick,
  discardUntitledBackup,
  findUntitledBackup,
  restoreUntitled,
  askRestoreUntitled,
} from '../lib/autosave';
import { BACKUP_INTERVAL_MS } from '../lib/files';
import { clearFlowBackup } from '../lib/flowBackup';
import { watchInitialWorkspace } from '../lib/flowSession';
import { askChoice } from '../lib/modal';
import { FIT_VIEW_OPTIONS } from '../lib/viewportHandle';
import {
  backupWorkspace,
  readWorkspaceBackup,
  restoreWorkspaceBackup,
  deferWorkspaceBackups,
} from '../lib/workspaceRecovery';
import { useFlowTabsStore } from '../store/flowTabs';
import { useUiStore } from '../store/ui';

export function useWorkspaceBackup({
  manifestStatus,
  activeFlow,
  flowBusy,
  fitView,
  fitMs,
}: {
  manifestStatus: string;
  activeFlow: string;
  flowBusy: boolean;
  fitView: ReactFlowInstance['fitView'];
  fitMs: number;
}): void {
  const backupReady = useRef(false);
  const backupWarning = useRef(false);

  // -- 每 30 秒一次自动备份：存过盘的写 `<file>~`，没存过盘的写到 app data 里（lib/autosave.ts）-------
  useEffect(() => {
    const t = setInterval(() => {
      if (useFlowTabsStore.getState().switching) return;
      void autosaveTick();
      if (!backupReady.current) return;
      void backupWorkspace().then((ok) => {
        if (!ok && !backupWarning.current) {
          backupWarning.current = true;
          useUiStore.getState().showToast('工作区自动备份失败，请及时保存各个工作流', 'warn');
        }
      });
    }, BACKUP_INTERVAL_MS);
    return () => clearInterval(t);
  }, []);

  // -- 开 app 时：上次有一张没存过盘的图没保存就退出了（崩溃、断电、被强杀），问一句要不要恢复 -----------
  const offeredUntitled = useRef(false);
  useEffect(() => {
    if (manifestStatus !== 'ready' || offeredUntitled.current) return;
    offeredUntitled.current = true;
    const initial = watchInitialWorkspace();
    void (async () => {
      let deferred = false;
      const blank = initial.unchanged;
      try {
        const workspace = await readWorkspaceBackup();
        if (workspace && blank()) {
          const answer = await askChoice({
            title: '恢复工作区？',
            message: `上次有 ${workspace.tabs.length} 个工作流，包含未保存的改动。是否恢复？`,
            choices: [
              { id: 'restore', label: '恢复工作区', tone: 'primary' },
              { id: 'discard', label: '丢弃备份', tone: 'danger' },
              { id: 'cancel', label: '稍后' },
            ],
          });
          if (answer === 'restore') {
            if (blank()) restoreWorkspaceBackup(workspace);
            else {
              deferred = true;
              deferWorkspaceBackups();
            }
          }
          if (answer === 'discard') {
            await clearFlowBackup();
            await discardUntitledBackup();
          }
          if (answer !== 'restore' && answer !== 'discard') {
            deferred = true;
            deferWorkspaceBackups();
          }
          return;
        }
        if (workspace) {
          deferred = true;
          deferWorkspaceBackups();
        }
        const backup = await findUntitledBackup();
        // 只在还是那张空白的新图时问：宿主可能一开就载入了别的图，那就不打扰（备份留到下次）
        if (!backup || !blank()) return;
        const answer = await askRestoreUntitled(backup);
        if (answer === 'discard') await discardUntitledBackup();
        if (answer !== 'restore') return;
        if (!blank()) return;
        restoreUntitled(backup);
        setTimeout(() => void fitView({ ...FIT_VIEW_OPTIONS, duration: fitMs }), 50);
        useUiStore
          .getState()
          .showToast(`已恢复上次没存的图（${backup.loaded.doc.nodes.length} 个节点），记得保存`);
      } finally {
        initial.stop();
        backupReady.current = !deferred;
      }
    })();
  }, [manifestStatus, fitView, fitMs]);

  useEffect(() => {
    if (!backupReady.current || flowBusy) return;
    const timer = setTimeout(() => void backupWorkspace(), 250);
    return () => clearTimeout(timer);
  }, [activeFlow, flowBusy]);
}
