import type { BaseEdit } from '../store/recipe';
import type { GraphDoc } from '../types/graph';
import { newDocId } from './ids';
import type { StoredPeek } from './peekLayout';
import type { RecipeSet } from './recipes';

interface FlowRecipeBackup {
  set: RecipeSet;
  saved: RecipeSet;
  current: string | null;
  currentId: string | null;
  dir: string | null;
  savedFiles: [string, string][];
  diskText: [string, string][];
  baseEdits?: Readonly<Record<string, BaseEdit>>;
}

export interface FlowTabBackup {
  id: string;
  title?: string;
  doc: GraphDoc;
  filePath: string | null;
  dirty: boolean;
  savedDoc?: GraphDoc | null;
  recipe: FlowRecipeBackup;
  recipeDirty: boolean;
  /** 逐个窗口在恢复时校验，坏的丢掉，不连累整份备份。 */
  peek?: readonly StoredPeek[];
}

export interface FlowWorkspaceBackup {
  version: 1;
  activeId: string;
  tabs: FlowTabBackup[];
}

/** 每个编辑器实例一份，键是实例 id。 */
interface FlowBackupBackend {
  keys(): Promise<string[]>;
  read(id: string): Promise<unknown>;
  write(id: string, payload: FlowWorkspaceBackup): Promise<void>;
  clear(id: string): Promise<void>;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const nullableText = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

function graphShape(value: unknown): value is GraphDoc {
  if (
    !record(value) ||
    !Number.isInteger(value.schemaVersion) ||
    Number(value.schemaVersion) < 1 ||
    !text(value.id)
  )
    return false;
  if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) return false;
  return (
    value.nodes.every((node) => record(node) && text(node.id) && text(node.op)) &&
    value.edges.every(
      (edge) =>
        record(edge) &&
        text(edge.id) &&
        record(edge.from) &&
        text(edge.from.node) &&
        text(edge.from.port) &&
        record(edge.to) &&
        text(edge.to.node) &&
        text(edge.to.port),
    )
  );
}

function recipeSetShape(value: unknown): value is RecipeSet {
  if (!record(value) || !Array.isArray(value.recipes) || !nullableText(value.defaultName))
    return false;
  return value.recipes.every(
    (recipe) => record(recipe) && text(recipe.id) && text(recipe.name) && record(recipe.values),
  );
}

function entriesShape(value: unknown): value is [string, string][] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'string',
    )
  );
}

function recipeShape(value: unknown): value is FlowRecipeBackup {
  return (
    record(value) &&
    recipeSetShape(value.set) &&
    recipeSetShape(value.saved) &&
    nullableText(value.current) &&
    nullableText(value.currentId) &&
    nullableText(value.dir) &&
    entriesShape(value.savedFiles) &&
    entriesShape(value.diskText) &&
    (value.baseEdits === undefined || record(value.baseEdits))
  );
}

function isFlowWorkspaceBackup(value: unknown): value is FlowWorkspaceBackup {
  if (
    !record(value) ||
    value.version !== 1 ||
    !text(value.activeId) ||
    !Array.isArray(value.tabs) ||
    value.tabs.length === 0
  )
    return false;
  const ids = new Set<string>();
  for (const tab of value.tabs) {
    if (
      !record(tab) ||
      !text(tab.id) ||
      ids.has(tab.id) ||
      (tab.title !== undefined && typeof tab.title !== 'string') ||
      !graphShape(tab.doc) ||
      !nullableText(tab.filePath) ||
      typeof tab.dirty !== 'boolean' ||
      (tab.savedDoc !== undefined && tab.savedDoc !== null && !graphShape(tab.savedDoc)) ||
      !recipeShape(tab.recipe) ||
      typeof tab.recipeDirty !== 'boolean'
    )
      return false;
    ids.add(tab.id);
  }
  return ids.has(value.activeId);
}

const DATABASE = 'lyflow-workspace-backup';
const STORE = 'workspace';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    let settled = false;
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onerror = () => {
      settled = true;
      reject(request.error ?? new Error('无法打开工作区备份'));
    };
    request.onblocked = () => {
      settled = true;
      reject(new Error('工作区备份被其他窗口占用'));
    };
    request.onsuccess = () => {
      if (settled) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transact<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
  followUp?: (store: IDBObjectStore, result: T) => void,
): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const store = transaction.objectStore(STORE);
      const request = operation(store);
      let result: T;
      request.onsuccess = () => {
        result = request.result;
        followUp?.(store, result);
      };
      request.onerror = () => reject(request.error ?? new Error('工作区备份读写失败'));
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error ?? new Error('工作区备份读写失败'));
      transaction.onabort = () => reject(transaction.error ?? new Error('工作区备份事务已中止'));
    });
  } finally {
    database.close();
  }
}

const indexedDbBackend: FlowBackupBackend = {
  keys: async () => (await transact('readonly', (store) => store.getAllKeys())).map(String),
  read: (id) => transact('readonly', (store) => store.get(id)),
  write: async (id, payload) => {
    await transact('readwrite', (store) => store.put(payload, id));
  },
  clear: async (id) => {
    await transact('readwrite', (store) => store.delete(id));
  },
};

// 双开的桌面端、同源的几个浏览器标签页共用一个库，各写各的，只有实例没了它的备份才交给别人处理
const instanceId = newDocId();
const LOCK_PREFIX = `${DATABASE}:`;
const WHO_IS_THERE = '?';
const ANSWER_WAIT_MS = 500;
let announced = false;

/** 让同源的其他编辑器认得出本实例还在，直到页面关闭或崩溃。
 *  Web Locks 只在安全上下文里有，经局域网 http 地址打开时改为应答广播。 */
export function announceInstance(): void {
  if (announced) return;
  announced = true;
  if ('locks' in navigator) {
    navigator.locks.request(LOCK_PREFIX + instanceId, () => new Promise(() => {})).catch(() => {});
    return;
  }
  const channel = new BroadcastChannel(DATABASE);
  channel.onmessage = ({ data }: MessageEvent<string>) => {
    if (data === WHO_IS_THERE) channel.postMessage(instanceId);
  };
}

/** 同源的其他编辑器里还在运行的那些。 */
export async function otherInstances(): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  if ('locks' in navigator) {
    const { held = [] } = await navigator.locks.query();
    for (const { name } of held)
      if (name?.startsWith(LOCK_PREFIX)) found.add(name.slice(LOCK_PREFIX.length));
  } else {
    const channel = new BroadcastChannel(DATABASE);
    channel.onmessage = ({ data }: MessageEvent<string>) => {
      if (data !== WHO_IS_THERE) found.add(data);
    };
    channel.postMessage(WHO_IS_THERE);
    await new Promise((resolve) => setTimeout(resolve, ANSWER_WAIT_MS));
    channel.close();
  }
  found.delete(instanceId);
  return found;
}

const pending = new WeakMap<FlowBackupBackend, Promise<void>>();

function enqueue<T>(backend: FlowBackupBackend, operation: () => Promise<T>): Promise<T> {
  const next = (pending.get(backend) ?? Promise.resolve()).then(operation);
  pending.set(
    backend,
    next.then(
      () => {},
      () => {},
    ),
  );
  return next;
}

export async function writeFlowBackup(
  payload: FlowWorkspaceBackup,
  backend: FlowBackupBackend = indexedDbBackend,
): Promise<boolean> {
  let snapshot: FlowWorkspaceBackup;
  try {
    if (!isFlowWorkspaceBackup(payload)) return false;
    snapshot = structuredClone(payload);
  } catch {
    return false;
  }
  return enqueue(backend, async () => {
    try {
      await backend.write(instanceId, snapshot);
      return true;
    } catch {
      return false;
    }
  });
}

export interface StaleFlowBackup {
  id: string;
  workspace: FlowWorkspaceBackup;
}

/** 已经不在的实例留下的备份，新的在前。坏的恢复不了，留着只会越攒越多，顺手删掉。 */
export function readStaleFlowBackups(
  backend: FlowBackupBackend = indexedDbBackend,
): Promise<StaleFlowBackup[]> {
  return enqueue(backend, async () => {
    try {
      const ids = (await backend.keys()).filter((id) => id !== instanceId);
      if (ids.length === 0) return [];
      // 先列键再看谁还在：反过来的话，两步之间刚启动的实例会被当成已经不在
      const running = await otherInstances();
      const stale: StaleFlowBackup[] = [];
      for (const id of ids.sort().reverse()) {
        if (running.has(id)) continue;
        const workspace = await backend.read(id);
        if (isFlowWorkspaceBackup(workspace))
          stale.push({ id, workspace: structuredClone(workspace) });
        else await backend.clear(id);
      }
      return stale;
    } catch {
      return [];
    }
  });
}

/** 查和改在同一个事务里，几个实例同时来也只有一个得到 true。 */
function moveFlowBackup(from: string, to: string): Promise<boolean> {
  return enqueue(indexedDbBackend, async () => {
    const found = await transact<unknown>(
      'readwrite',
      (store) => store.get(from),
      (store, value) => {
        if (value === undefined) return;
        store.put(value, to);
        store.delete(from);
      },
    );
    return found !== undefined;
  });
}

/** 恢复前把失效实例的备份改挂到本实例名下，已被别的实例处理掉就返回 false。
 *  库出错时照样放行：宁可下次再问一遍，也不拦着这次恢复。 */
export const claimFlowBackup = (id: string): Promise<boolean> =>
  moveFlowBackup(id, instanceId).catch(() => true);

/** 认领了却没恢复成：挂回原来的键，下次启动再问。 */
export const releaseFlowBackup = (id: string): Promise<boolean> =>
  moveFlowBackup(instanceId, id).catch(() => false);

export function clearFlowBackup(
  id: string = instanceId,
  backend: FlowBackupBackend = indexedDbBackend,
): Promise<boolean> {
  return enqueue(backend, async () => {
    try {
      await backend.clear(id);
      return true;
    } catch {
      return false;
    }
  });
}
