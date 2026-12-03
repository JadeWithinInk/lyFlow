// 文件操作（交互清单 P0 #13）。存盘走传输层，前端拒绝自己写文件 ——
// 校验逻辑放前端就会有一条绕过它的路（docs/graph-doc.md）。

import {
  transport,
  type BackupStatus,
  type ExampleInfo,
  type LoadedGraph,
  type RecentEntry,
} from '../transport';
import type { GraphDoc } from '../types/graph';
import { dialogs } from './dialogs';

/** 返回 null 表示用户取消。 */
export async function pickOpenPath(): Promise<string | null> {
  return dialogs().pickOpenPath();
}

export async function pickSavePath(suggested: string): Promise<string | null> {
  return dialogs().pickSavePath(suggested);
}

export async function saveDocTo(path: string, doc: GraphDoc): Promise<void> {
  await transport.saveGraph(path, doc);
}

export async function loadDocFrom(path: string): Promise<LoadedGraph> {
  return transport.loadGraph(path);
}

// ---- 最近文件与自动备份（交互清单 2.5）

/** 每 30 秒写一次 `<file>~`。间隔再短就成了每次敲键都写盘。 */
export const BACKUP_INTERVAL_MS = 30_000;

export async function recentFiles(): Promise<RecentEntry[]> {
  try {
    return await transport.getRecentFiles();
  } catch {
    return [];
  }
}

/** 打开/保存成功后记一笔。失败不上报 —— 最近文件坏了不该打断正事。 */
export async function rememberFile(path: string): Promise<void> {
  try {
    await transport.pushRecentFile(path);
  } catch {
    /* 忽略 */
  }
}

/** 宿主不提供示例时是空列表。 */
export async function listExamples(): Promise<ExampleInfo[]> {
  return (await transport.listExamples?.()) ?? [];
}

export async function copyExample(id: string, reset: boolean): Promise<string> {
  if (!transport.openExample) throw new Error('当前宿主不提供示例');
  return transport.openExample(id, reset);
}

export async function writeBackup(path: string, doc: GraphDoc): Promise<void> {
  await transport.writeBackup(path, doc);
}

export async function backupStatus(path: string): Promise<BackupStatus> {
  try {
    return await transport.backupStatus(path);
  } catch {
    return { exists: false, newer: false, backupModified: null, fileModified: null };
  }
}

export async function readBackup(path: string): Promise<LoadedGraph> {
  return transport.readBackup(path);
}

export async function discardBackup(path: string): Promise<void> {
  try {
    await transport.discardBackup(path);
  } catch {
    /* 忽略：备份删不掉最多下次再问一遍 */
  }
}

/** 备份比正文新时问一句。返回 true 表示用户要恢复。 */
export async function confirmRestore(path: string): Promise<boolean> {
  const message =
    `${baseName(path)} 有一份比正文更新的自动备份，` +
    `上次可能是异常退出的。要恢复备份吗？（选否则丢弃备份）`;
  return dialogs().confirmRestore(path, message);
}

/** 上级目录的名字：不同目录下的同名文件（demo.lyflow.json）在最近文件里靠它分清。没有上级时空串。 */
export function parentName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? (parts[parts.length - 2] ?? '') : '';
}

export function baseName(path: string): string {
  // Windows 的路径是反斜杠（对话框给的就是）：两种都认，否则工具栏上显示的是整条路径
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** 从图名推一个默认文件名。 */
export function suggestFileName(doc: GraphDoc): string {
  const base = (doc.name ?? 'untitled').trim() || 'untitled';
  return `${base}.lyflow.json`;
}
