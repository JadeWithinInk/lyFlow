import type { CoreInfo, OperatorManifestBundle } from '../types/manifest';
import type { GraphDoc, SubgraphDef } from '../types/graph';
import type {
  CacheStats,
  EvictResult,
  ExecutionEvent,
  GraphDiagnostic,
  OutputInfo,
  RunOutputs,
  PlanNode,
} from '../types/execution';
import type {
  BackupStatus,
  CoreReloadFailed,
  LibraryMeta,
  LibraryRefresh,
  LibrarySettings,
  PythonRuntimeConfig,
  PythonSettings,
  PythonRefresh,
  LibraryStatus,
  LoadedGraph,
  ManifestUpdated,
  RecentEntry,
  RecipeDirListing,
  RecipeRulesRequest,
  RenderRequest,
  RecipeRulesResponse,
  RunOptions,
  SnippetScan,
  Transport,
  TransportKind,
  Unlisten,
  RuntimeCapabilities,
  RunBindings,
} from './types';
import { planOrEmpty } from './plan';

/** WebSocket 上除 ExecutionEvent 以外的两种控制帧。见 docs/http-transport.md。 */
const MANIFEST_UPDATED = 'manifest_updated';
const CORE_RELOAD_FAILED = 'core_reload_failed';

/** 断线后的重连退避，毫秒。 */
const RECONNECT_MS = [200, 500, 1000, 2000, 4000];

class HttpStatusError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type Listener = (frame: Record<string, unknown>) => void;

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

/** 走 HTTP/WebSocket 后端的传输。契约见 docs/http-transport.md，
 *  与 C ABI v8 一一对应；阶段 B 的业务服务照它实现即可。 */
export interface HttpTransportOptions {
  /** 事件流的地址。宿主的 WebSocket 不在 HTTP 端口上时给这一项；
   *  缺省是 baseUrl 换成 ws(s) 之后加 `/lyflow/events`。 */
  eventsUrl?: string;
}

export class HttpTransport implements Transport {
  readonly kind: TransportKind = 'http';
  readonly baseUrl: string;
  readonly token: string | undefined;
  readonly eventsUrl: string;

  #socket: WebSocket | null = null;
  /** 值是这个订阅的 onInterrupted。 */
  #listeners = new Map<Listener, (() => void) | undefined>();
  #closed = false;
  #attempt = 0;

  constructor(baseUrl: string, token?: string, options?: HttpTransportOptions) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.eventsUrl =
      options?.eventsUrl ?? joinUrl(this.baseUrl, '/lyflow/events').replace(/^http/, 'ws');
  }

  // ---- 底层 ---------------------------------------------------------------

  #headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.token) h['Authorization'] = `Bearer ${this.token}`;
    return h;
  }

  async #request(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(joinUrl(this.baseUrl, path), {
      ...init,
      headers: this.#headers(init.headers as Record<string, string> | undefined),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let message = text;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (typeof parsed.error === 'string') message = parsed.error;
      } catch {
        /* 不是 JSON 就原样用 */
      }
      throw new HttpStatusError(
        message || `${init.method ?? 'GET'} ${path} 失败（HTTP ${res.status}）`,
        res.status,
      );
    }
    return res;
  }

  async #get<T>(path: string): Promise<T> {
    const res = await this.#request(path);
    return (await res.json()) as T;
  }

  async #send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.#request(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  // ---- 描述 ---------------------------------------------------------------

  getManifest(): Promise<OperatorManifestBundle> {
    return this.#get<OperatorManifestBundle>('/lyflow/manifest');
  }
  getCoreInfo(): Promise<CoreInfo> {
    return this.#get<CoreInfo>('/lyflow/core-info');
  }
  /** 可选路由：后端没实现（404）就是没有任何运行时能力；401、500、断网等错误照实抛出。 */
  async getRuntimeCapabilities(): Promise<RuntimeCapabilities> {
    try {
      return await this.#get<RuntimeCapabilities>('/lyflow/runtime-capabilities');
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 404) return { schemaVersion: 1 };
      throw error;
    }
  }
  getRunBindings(runId: string): Promise<RunBindings> {
    return this.#get<RunBindings>(`/lyflow/runs/${encodeURIComponent(runId)}/bindings`);
  }

  // ---- 校验、计划、执行 -----------------------------------------------------

  validateGraph(
    doc: GraphDoc,
    graphPath: string | null,
    params?: Record<string, unknown>,
  ): Promise<GraphDiagnostic[]> {
    return this.#send<GraphDiagnostic[]>('POST', '/lyflow/validate', {
      doc,
      graphPath,
      params: params ?? null,
    });
  }

  async planGraph(
    doc: GraphDoc,
    graphPath: string | null,
    targets?: string[],
    params?: Record<string, unknown>,
  ): Promise<PlanNode[]> {
    const out = await this.#send<PlanNode[] | GraphDiagnostic[]>('POST', '/lyflow/plan', {
      doc,
      graphPath,
      targets: targets ?? null,
      params: params ?? null,
    });
    return planOrEmpty(out);
  }

  async runGraph(doc: GraphDoc, graphPath: string | null, options?: RunOptions): Promise<string> {
    const out = await this.#send<{ runId: string }>('POST', '/lyflow/run', {
      doc,
      graphPath,
      targets: options?.targets ?? null,
      isolate: options?.isolate ?? null,
      force: options?.force ?? null,
      mode: options?.mode ?? 'full',
      previewMaxPoints: options?.previewMaxPoints ?? null,
      previewBudgetMs: options?.previewBudgetMs ?? null,
      sceneId: options?.sceneId ?? null,
      params: options?.params ?? null,
    });
    return out.runId;
  }

  async cancelRun(runId: string): Promise<void> {
    await this.#send<void>('POST', '/lyflow/cancel', { runId });
  }

  getOutputInfo(runId: string, nodeId: string): Promise<OutputInfo[]> {
    return this.#get<OutputInfo[]>(
      `/lyflow/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/outputs`,
    );
  }

  getRunOutputs(runId: string): Promise<RunOutputs> {
    return this.#get<RunOutputs>(`/lyflow/runs/${encodeURIComponent(runId)}/outputs`);
  }

  async getOutputCloud(
    runId: string,
    nodeId: string,
    port: string,
    maxPoints: number,
  ): Promise<ArrayBuffer> {
    const res = await this.#request(
      `/lyflow/runs/${encodeURIComponent(runId)}/clouds/${encodeURIComponent(nodeId)}/` +
        `${encodeURIComponent(port)}?maxPoints=${maxPoints}`,
    );
    return res.arrayBuffer();
  }

  /** 磁盘上的点云文件（2D 拖框的模板底图，m8-plan L15）。载荷与 getOutputCloud 同一布局。 */
  async loadCloudFile(
    path: string,
    graphPath: string | null,
    maxPoints: number,
  ): Promise<ArrayBuffer> {
    const q = new URLSearchParams({ path, maxPoints: String(maxPoints) });
    if (graphPath) q.set('graphPath', graphPath);
    const res = await this.#request(`/lyflow/files/cloud?${q.toString()}`);
    return res.arrayBuffer();
  }

  /** 服务端目录里的用户片段（m8-plan L14）。 */
  listSnippets(): Promise<SnippetScan> {
    return this.#get<SnippetScan>('/lyflow/snippets');
  }

  async getOutputProfile(runId: string, nodeId: string, port: string): Promise<ArrayBuffer> {
    const response = await this.#request(
      `/lyflow/runs/${encodeURIComponent(runId)}/profiles/${encodeURIComponent(nodeId)}/${encodeURIComponent(port)}`,
    );
    return response.arrayBuffer();
  }

  async getOutputTensor(
    runId: string,
    nodeId: string,
    port: string,
    offset: number,
    count: number,
  ): Promise<ArrayBuffer> {
    const res = await this.#request(
      `/lyflow/runs/${encodeURIComponent(runId)}/tensors/${encodeURIComponent(nodeId)}/` +
        `${encodeURIComponent(port)}?offset=${offset}&count=${count}`,
    );
    return res.arrayBuffer();
  }

  /** 图像（ABI v15）：LYIM 载荷，docs/http-transport.md「图像」。 */
  async getOutputImage(
    runId: string,
    nodeId: string,
    port: string,
    level: number,
    row: number,
    rows: number,
  ): Promise<ArrayBuffer> {
    const res = await this.#request(
      `/lyflow/runs/${encodeURIComponent(runId)}/images/${encodeURIComponent(nodeId)}/` +
        `${encodeURIComponent(port)}?level=${level}&row=${row}&rows=${rows}`,
    );
    return res.arrayBuffer();
  }

  async getOutputIndices(
    runId: string,
    nodeId: string,
    port: string,
    offset: number,
    count: number,
  ): Promise<ArrayBuffer> {
    const res = await this.#request(
      `/lyflow/runs/${encodeURIComponent(runId)}/indices/${encodeURIComponent(nodeId)}/` +
        `${encodeURIComponent(port)}?offset=${offset}&count=${count}`,
    );
    return res.arrayBuffer();
  }

  clearCache(): Promise<void> {
    return this.#send<void>('DELETE', '/lyflow/cache');
  }
  evictCache(
    doc: GraphDoc,
    graphPath: string | null,
    nodeIds: string[],
    downstream: boolean,
    params?: Record<string, unknown>,
  ): Promise<EvictResult> {
    return this.#send<EvictResult>('POST', '/lyflow/cache/evict', {
      doc,
      graphPath,
      nodeIds,
      downstream,
      ...(params ? { params } : {}),
    });
  }
  cacheStats(): Promise<CacheStats> {
    return this.#get<CacheStats>('/lyflow/cache');
  }

  // ---- 事件（WebSocket）----------------------------------------------------

  /** 三个 on* 共用一条连接：后端只暴露一个 `/lyflow/events`。 */
  #ensureSocket(): void {
    if (this.#socket || this.#closed) return;
    // token 走子协议而不是查询串：查询串会进日志和 Referer
    const protocols = this.token ? ['lyflow.v1', `lyflow-token.${this.token}`] : ['lyflow.v1'];
    const socket = new WebSocket(this.eventsUrl, protocols);
    this.#socket = socket;
    socket.addEventListener('open', () => {
      this.#attempt = 0;
      this.#interrupted();
    });
    socket.addEventListener('message', (e: MessageEvent) => {
      if (typeof e.data !== 'string') return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(e.data) as Record<string, unknown>;
      } catch {
        return;
      }
      for (const fn of [...this.#listeners.keys()]) fn(frame);
    });
    socket.addEventListener('close', () => {
      this.#socket = null;
      if (this.#closed || this.#listeners.size === 0) return;
      this.#interrupted();
      const delay = RECONNECT_MS[Math.min(this.#attempt, RECONNECT_MS.length - 1)] ?? 4000;
      this.#attempt += 1;
      setTimeout(() => this.#ensureSocket(), delay);
    });
    socket.addEventListener('error', () => {
      /* close 会紧跟着来，重连逻辑放那里一处 */
    });
  }

  #interrupted(): void {
    for (const notify of [...this.#listeners.values()]) notify?.();
  }

  #subscribe(fn: Listener, onInterrupted?: () => void): Unlisten {
    this.#listeners.set(fn, onInterrupted);
    this.#ensureSocket();
    return () => {
      this.#listeners.delete(fn);
    };
  }

  async onExecutionEvent(
    cb: (e: ExecutionEvent) => void,
    onInterrupted?: () => void,
  ): Promise<Unlisten> {
    return this.#subscribe((frame) => {
      const kind = frame['kind'];
      if (kind === MANIFEST_UPDATED || kind === CORE_RELOAD_FAILED) return;
      cb(frame as unknown as ExecutionEvent);
    }, onInterrupted);
  }

  async onManifestUpdated(cb: (e: ManifestUpdated) => void): Promise<Unlisten> {
    return this.#subscribe((frame) => {
      if (frame['kind'] !== MANIFEST_UPDATED) return;
      cb(frame as unknown as ManifestUpdated);
    });
  }

  async onCoreReloadFailed(cb: (e: CoreReloadFailed) => void): Promise<Unlisten> {
    return this.#subscribe((frame) => {
      if (frame['kind'] !== CORE_RELOAD_FAILED) return;
      cb(frame as unknown as CoreReloadFailed);
    });
  }

  /** 宿主卸载编辑器时调用，停掉重连。 */
  dispose(): void {
    this.#closed = true;
    this.#listeners.clear();
    this.#socket?.close();
    this.#socket = null;
  }

  // ---- 工作区文件 ----------------------------------------------------------

  async saveGraph(path: string, doc: GraphDoc): Promise<void> {
    await this.#send<void>('PUT', `/lyflow/files/graph?path=${encodeURIComponent(path)}`, { doc });
  }
  loadGraph(path: string): Promise<LoadedGraph> {
    return this.#get<LoadedGraph>(`/lyflow/files/graph?path=${encodeURIComponent(path)}`);
  }
  async writeBackup(path: string, doc: GraphDoc): Promise<void> {
    await this.#send<void>('PUT', `/lyflow/files/backup?path=${encodeURIComponent(path)}`, { doc });
  }
  backupStatus(path: string): Promise<BackupStatus> {
    return this.#get<BackupStatus>(`/lyflow/files/backup/status?path=${encodeURIComponent(path)}`);
  }
  readBackup(path: string): Promise<LoadedGraph> {
    return this.#get<LoadedGraph>(`/lyflow/files/backup?path=${encodeURIComponent(path)}`);
  }
  async discardBackup(path: string): Promise<void> {
    await this.#send<void>('DELETE', `/lyflow/files/backup?path=${encodeURIComponent(path)}`);
  }
  async writeFileBytes(path: string, contents: Uint8Array): Promise<void> {
    await this.#request(`/lyflow/files/bytes?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: contents as unknown as BodyInit,
    });
  }
  recipeRules<R extends RecipeRulesRequest>(request: R): Promise<RecipeRulesResponse[R['op']]> {
    return this.#send<RecipeRulesResponse[R['op']]>('POST', '/lyflow/recipes/rules', request);
  }
  async renderSvg(request: RenderRequest): Promise<string> {
    return (await this.#send<{ svg: string }>('POST', '/lyflow/render', request)).svg;
  }
  // 配方文件（param-recipe P3.2）：path / dir 同样是相对工作区根的路径，逃出工作区一律 403
  listRecipeDir(dir: string): Promise<RecipeDirListing> {
    return this.#get<RecipeDirListing>(`/lyflow/files/recipes?dir=${encodeURIComponent(dir)}`);
  }
  async readRecipeFile(path: string): Promise<string> {
    const out = await this.#get<{ text: string }>(
      `/lyflow/files/recipe?path=${encodeURIComponent(path)}`,
    );
    return out.text;
  }
  async writeRecipeFile(path: string, text: string): Promise<void> {
    await this.#send<void>('PUT', `/lyflow/files/recipe?path=${encodeURIComponent(path)}`, {
      text,
    });
  }
  async deleteRecipeFile(path: string): Promise<void> {
    await this.#send<void>('DELETE', `/lyflow/files/recipe?path=${encodeURIComponent(path)}`);
  }
  async renameRecipeFile(from: string, to: string): Promise<void> {
    await this.#send<void>('POST', '/lyflow/files/recipe/rename', { from, to });
  }
  getRecentFiles(): Promise<RecentEntry[]> {
    return this.#get<RecentEntry[]>('/lyflow/recent');
  }
  pushRecentFile(path: string): Promise<RecentEntry[]> {
    return this.#send<RecentEntry[]>('POST', '/lyflow/recent', { path });
  }

  // ---- 库算子与导入 --------------------------------------------------------

  getPythonSettings(): Promise<PythonSettings> {
    return this.#get<PythonSettings>('/lyflow/python/settings');
  }
  setPythonSettings(config: PythonRuntimeConfig): Promise<PythonRefresh> {
    return this.#send<PythonRefresh>('PUT', '/lyflow/python/settings', config);
  }
  refreshPythonNodes(): Promise<PythonRefresh> {
    return this.#send<PythonRefresh>('POST', '/lyflow/python/refresh');
  }
  async getLibraryStatus(): Promise<LibraryStatus> {
    try {
      return await this.#get<LibraryStatus>('/lyflow/library');
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 501)
        return { dirs: [], count: 0, problems: [] };
      throw error;
    }
  }
  getLibrarySettings(): Promise<LibrarySettings> {
    return this.#get<LibrarySettings>('/lyflow/library/settings');
  }
  setLibraryDirs(extraDirs: string[]): Promise<LibraryRefresh> {
    return this.#send<LibraryRefresh>('POST', '/lyflow/library/dirs', { extraDirs });
  }
  getLibraryDefinition(opId: string): Promise<SubgraphDef | null> {
    return this.#get<SubgraphDef | null>(
      `/lyflow/library/definition?op=${encodeURIComponent(opId)}`,
    );
  }
  refreshLibrary(): Promise<LibraryRefresh> {
    return this.#send<LibraryRefresh>('POST', '/lyflow/library/refresh');
  }
  saveAsLibrary(doc: GraphDoc, subgraphId: string, meta: LibraryMeta): Promise<LibraryStatus> {
    return this.#send<LibraryStatus>('POST', '/lyflow/library/save', { doc, subgraphId, meta });
  }
  importGraph(kind: string, text: string, baseDir: string | null): Promise<GraphDoc> {
    return this.#send<GraphDoc>('POST', '/lyflow/import', { kind, text, baseDir });
  }
}
