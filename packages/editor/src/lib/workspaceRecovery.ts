import { getFlowSnapshots, restoreFlowDocuments, useFlowTabsStore } from '../store/flowTabs';
import { readRecipesOf } from '../store/recipeFiles';
import { useUiStore } from '../store/ui';
import { baseName, loadDocFrom } from './files';
import {
  announceInstance,
  claimFlowBackup,
  clearFlowBackup,
  readStaleFlowBackups,
  releaseFlowBackup,
  writeFlowBackup,
  type FlowTabBackup,
  type FlowWorkspaceBackup,
} from './flowBackup';
import { initialLayout, placeNodes } from './layout';
import { askChoice } from './modal';
import { EMPTY_SET } from './recipes';
import { peekLevel, peekWindowsFrom, storedPeeks } from './peekLayout';

let suspended = false;

export function resumeWorkspaceBackups(): void {
  suspended = false;
  announceInstance();
}

export async function backupWorkspace(): Promise<boolean> {
  if (suspended || useFlowTabsStore.getState().switching) return true;
  const workspace = getFlowSnapshots();
  const tabs = workspace.tabs.map(({ id, title, snapshot }) => ({
    id,
    title,
    doc: snapshot.graph.doc,
    filePath: snapshot.graph.filePath,
    dirty: snapshot.graph.dirty,
    savedDoc: snapshot.graph.savedDoc,
    recipeDirty: snapshot.recipe.set !== snapshot.recipe.saved,
    peek: storedPeeks(snapshot.peek.windows),
    recipe: {
      set: snapshot.recipe.set,
      saved: snapshot.recipe.saved,
      current: snapshot.recipe.current,
      currentId: snapshot.recipe.currentId,
      dir: snapshot.recipe.dir,
      savedFiles: [...snapshot.recipe.savedFiles],
      diskText: [...snapshot.recipe.diskText],
      baseEdits: snapshot.recipe.baseEdits,
    },
  }));
  if (!tabs.some((tab) => tab.dirty || tab.recipeDirty)) return clearFlowBackup();
  return writeFlowBackup({ version: 1, activeId: workspace.activeId, tabs });
}

export { readStaleFlowBackups as readWorkspaceBackups };

/** 备份之后文件可能被别的程序改过，备份时没改过的图和配方都以磁盘上的为准；读不出来才用备份，并标成未保存。 */
async function refreshFromDisk(tab: FlowTabBackup) {
  const recipe = {
    ...tab.recipe,
    savedFiles: new Map(tab.recipe.savedFiles),
    diskText: new Map(tab.recipe.diskText),
  };
  const path = tab.filePath;
  if (!path || (tab.dirty && tab.recipeDirty)) return { tab: { ...tab, recipe }, unread: null };
  // 图文件都读不到时（盘没接上、目录被移走），配方目录会显示为不存在，不能当成配方已被删光
  const doc = await loadDocFrom(path).then(
    (loaded) => loaded.doc,
    () => null,
  );
  const recipes = doc && !tab.recipeDirty ? await readRecipesOf(path).catch(() => null) : null;
  // 备份里有、磁盘上却读不出或解析不了的配方不能当成已被删掉，这时整组配方都用备份
  const known = new Set(recipe.savedFiles.values());
  const broken = recipes?.problems.map(({ file }) => file).filter((file) => known.has(file)) ?? [];
  const graphUnread = !tab.dirty && !doc;
  const recipesUnread = !tab.recipeDirty && (!recipes || broken.length > 0);
  return {
    tab: {
      ...tab,
      ...(!tab.dirty && doc ? { doc: placeNodes(doc, initialLayout(doc)) } : {}),
      ...(graphUnread ? { dirty: true, savedDoc: null } : {}),
      recipe: {
        ...recipe,
        ...(recipesUnread
          ? { saved: EMPTY_SET, problems: recipes?.problems ?? [] }
          : recipes && { ...recipes, baseEdits: {} }),
      },
      recipeDirty: tab.recipeDirty || recipesUnread,
    },
    unread:
      graphUnread || recipesUnread
        ? [baseName(path), ...(doc ? ['的配方', ...broken] : [])].join(' ')
        : null,
  };
}

const refreshTabs = (backup: FlowWorkspaceBackup) => Promise.all(backup.tabs.map(refreshFromDisk));

function openRefreshed(
  activeId: string,
  refreshed: Awaited<ReturnType<typeof refreshTabs>>,
): boolean {
  const restored = restoreFlowDocuments({
    activeId,
    tabs: refreshed.map(({ tab }) => {
      const peek = peekWindowsFrom(tab.peek);
      return { ...tab, peek, path: peekLevel(tab.doc, peek.windows) };
    }),
  });
  const unread = refreshed.flatMap((entry) => entry.unread ?? []);
  if (restored && unread.length > 0)
    useUiStore
      .getState()
      .showToast(
        `读不出 ${unread.join('、')} 在磁盘上的内容，相应的图或整组配方已用备份恢复并标为未保存，请核对后再保存`,
        'warn',
      );
  return restored;
}

export async function restoreWorkspaceBackup(backup: FlowWorkspaceBackup): Promise<boolean> {
  return openRefreshed(backup.activeId, await refreshTabs(backup));
}

/** 逐份询问已经不在的实例留下的备份：丢弃一份接着问下一份，恢复一份就停（工作区不再是空的），其余留到下次启动。 */
export async function offerWorkspaceBackups(
  blank: () => boolean,
): Promise<'none' | 'restored' | 'discarded' | 'deferred'> {
  const { showToast } = useUiStore.getState();
  const stale = await readStaleFlowBackups();
  let discarded = false;
  for (const [at, { id, workspace }] of stale.entries()) {
    const rest = stale.length - at - 1;
    const answer = blank()
      ? await askChoice({
          title: '恢复工作区？',
          message:
            `上次有 ${workspace.tabs.length} 个工作流，包含未保存的改动。是否恢复？` +
            (rest > 0 ? `另有 ${rest} 份备份，这次没处理到的下次启动再问。` : ''),
          choices: [
            { id: 'restore', label: '恢复工作区', tone: 'primary' },
            { id: 'discard', label: '丢弃备份', tone: 'danger' },
            { id: 'cancel', label: '稍后' },
          ],
        })
      : null;
    if (answer === 'discard') {
      await clearFlowBackup(id);
      discarded = true;
      continue;
    }
    if (answer === 'restore') {
      // 先读盘再认领：读盘可能很久，期间正常关窗会清掉本实例名下的备份
      const refreshed = await refreshTabs(workspace);
      if (!(await claimFlowBackup(id))) {
        showToast('这份备份已由另一个编辑器处理，没有重复恢复', 'warn');
        continue;
      }
      if (blank() && openRefreshed(workspace.activeId, refreshed)) {
        await backupWorkspace();
        return 'restored';
      }
      await releaseFlowBackup(id);
      showToast('没有恢复：读取文件期间工作区有了新的操作。备份还在，下次启动会再问', 'warn');
    }
    // 旧备份还没处理，本次就不写新的：否则每异常退出一次就多攒一份
    suspended = true;
    return 'deferred';
  }
  return discarded ? 'discarded' : 'none';
}

export async function clearWorkspaceBackup(): Promise<boolean> {
  suspended = true;
  return clearFlowBackup();
}
