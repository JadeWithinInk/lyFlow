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
  ExampleInfo,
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

/** Tauri 壳里的传输：每个方法对应一条 `#[tauri::command]`。 */
export class TauriTransport implements Transport {
  readonly kind: TransportKind = 'tauri';

  /** 调一条 command。Tauri 的 command 返回 Err 时 reject 的是字符串：统一包成 Error，上层按 Error 处理。 */
  async #invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      return await invoke<T>(cmd, args);
    } catch (e) {
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  /** 二进制结果：Tauri 的 ipc::Response 在 JS 侧到手是 ArrayBuffer，某些版本给的是 Uint8Array，两种都接住。 */
  async #invokeBytes(cmd: string, args: Record<string, unknown>): Promise<ArrayBuffer> {
    const raw = await this.#invoke<ArrayBuffer | Uint8Array>(cmd, args);
    if (raw instanceof ArrayBuffer) return raw;
    return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
  }

  async getManifest(): Promise<OperatorManifestBundle> {
    return this.#invoke<OperatorManifestBundle>('get_manifest');
  }
  async getCoreInfo(): Promise<CoreInfo> {
    return this.#invoke<CoreInfo>('get_core_info');
  }
  async getRuntimeCapabilities(): Promise<RuntimeCapabilities> {
    return this.#invoke<RuntimeCapabilities>('get_runtime_capabilities');
  }
  async getRunBindings(runId: string): Promise<RunBindings> {
    return this.#invoke<RunBindings>('get_run_bindings', { runId });
  }
  async saveGraph(path: string, doc: GraphDoc): Promise<void> {
    return this.#invoke<void>('save_graph', { path, doc });
  }
  async loadGraph(path: string): Promise<LoadedGraph> {
    return this.#invoke<LoadedGraph>('load_graph', { path });
  }
  async validateGraph(
    doc: GraphDoc,
    graphPath: string | null,
    params?: Record<string, unknown>,
  ): Promise<GraphDiagnostic[]> {
    return this.#invoke<GraphDiagnostic[]>('validate_graph', {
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
    const out = await this.#invoke<PlanNode[] | GraphDiagnostic[]>('plan_graph', {
      doc,
      graphPath,
      targets: targets ?? null,
      params: params ?? null,
    });
    return planOrEmpty(out);
  }
  async clearCache(): Promise<void> {
    return this.#invoke<void>('clear_cache');
  }
  async evictCache(
    doc: GraphDoc,
    graphPath: string | null,
    nodeIds: string[],
    downstream: boolean,
    params?: Record<string, unknown>,
  ): Promise<EvictResult> {
    return this.#invoke<EvictResult>('evict_cache', {
      doc,
      graphPath,
      nodeIds,
      downstream,
      params,
    });
  }
  async cacheStats(): Promise<CacheStats> {
    return this.#invoke<CacheStats>('cache_stats');
  }
  async runGraph(doc: GraphDoc, graphPath: string | null, options?: RunOptions): Promise<string> {
    return this.#invoke<string>('run_graph', {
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
  }
  async cancelRun(runId: string): Promise<void> {
    return this.#invoke<void>('cancel_run', { runId });
  }
  async getOutputInfo(runId: string, nodeId: string): Promise<OutputInfo[]> {
    return this.#invoke<OutputInfo[]>('get_output_info', { runId, nodeId });
  }
  async getRunOutputs(runId: string): Promise<RunOutputs> {
    return this.#invoke<RunOutputs>('get_run_outputs', { runId });
  }
  async getOutputCloud(
    runId: string,
    nodeId: string,
    port: string,
    maxPoints: number,
  ): Promise<ArrayBuffer> {
    return this.#invokeBytes('get_output_cloud', {
      runId,
      nodeId,
      port,
      maxPoints,
    });
  }
  async getOutputProfile(runId: string, nodeId: string, port: string): Promise<ArrayBuffer> {
    return this.#invokeBytes('get_output_profile', {
      runId,
      nodeId,
      port,
    });
  }
  async getOutputTensor(
    runId: string,
    nodeId: string,
    port: string,
    offset: number,
    count: number,
  ): Promise<ArrayBuffer> {
    return this.#invokeBytes('get_output_tensor', {
      runId,
      nodeId,
      port,
      offset,
      count,
    });
  }
  async getOutputImage(
    runId: string,
    nodeId: string,
    port: string,
    level: number,
    row: number,
    rows: number,
  ): Promise<ArrayBuffer> {
    return this.#invokeBytes('get_output_image', {
      runId,
      nodeId,
      port,
      level,
      row,
      rows,
    });
  }
  async getOutputIndices(
    runId: string,
    nodeId: string,
    port: string,
    offset: number,
    count: number,
  ): Promise<ArrayBuffer> {
    return this.#invokeBytes('get_output_indices', {
      runId,
      nodeId,
      port,
      offset,
      count,
    });
  }
  async onExecutionEvent(cb: (e: ExecutionEvent) => void): Promise<Unlisten> {
    const { listen } = await import('@tauri-apps/api/event');
    return listen<ExecutionEvent>('execution-event', (e) => cb(e.payload));
  }
  async onManifestUpdated(cb: (e: ManifestUpdated) => void): Promise<Unlisten> {
    const { listen } = await import('@tauri-apps/api/event');
    return listen<ManifestUpdated>('manifest-updated', (e) => cb(e.payload));
  }
  async onCoreReloadFailed(cb: (e: CoreReloadFailed) => void): Promise<Unlisten> {
    const { listen } = await import('@tauri-apps/api/event');
    return listen<CoreReloadFailed>('core-reload-failed', (e) => cb(e.payload));
  }
  async getRecentFiles(): Promise<RecentEntry[]> {
    return this.#invoke<RecentEntry[]>('get_recent_files');
  }
  async pushRecentFile(path: string): Promise<RecentEntry[]> {
    return this.#invoke<RecentEntry[]>('push_recent_file', { path });
  }
  async writeBackup(path: string, doc: GraphDoc): Promise<void> {
    return this.#invoke<void>('write_backup', { path, doc });
  }
  async backupStatus(path: string): Promise<BackupStatus> {
    return this.#invoke<BackupStatus>('backup_status', { path });
  }
  async readBackup(path: string): Promise<LoadedGraph> {
    return this.#invoke<LoadedGraph>('read_backup', { path });
  }
  async discardBackup(path: string): Promise<void> {
    return this.#invoke<void>('discard_backup', { path });
  }
  async untitledBackupPath(): Promise<string> {
    return this.#invoke<string>('untitled_backup_path');
  }
  async listExamples(): Promise<ExampleInfo[]> {
    return this.#invoke<ExampleInfo[]>('list_examples');
  }
  async openExample(id: string, reset: boolean): Promise<string> {
    return this.#invoke<string>('open_example', { id, reset });
  }
  async recipeRules<R extends RecipeRulesRequest>(
    request: R,
  ): Promise<RecipeRulesResponse[R['op']]> {
    return this.#invoke<RecipeRulesResponse[R['op']]>('recipe_rules', { request });
  }
  async renderSvg(request: RenderRequest): Promise<string> {
    return this.#invoke<string>('render_svg', { request });
  }
  async listRecipeDir(dir: string): Promise<RecipeDirListing> {
    return this.#invoke<RecipeDirListing>('list_recipe_dir', { dir });
  }
  async readRecipeFile(path: string): Promise<string> {
    return this.#invoke<string>('read_recipe_file', { path });
  }
  async writeRecipeFile(path: string, text: string): Promise<void> {
    return this.#invoke<void>('write_recipe_file', { path, text });
  }
  async deleteRecipeFile(path: string): Promise<void> {
    return this.#invoke<void>('delete_recipe_file', { path });
  }
  async renameRecipeFile(from: string, to: string): Promise<void> {
    return this.#invoke<void>('rename_recipe_file', { from, to });
  }
  async writeFileBytes(path: string, contents: Uint8Array): Promise<void> {
    // Tauri 的 command 参数走 JSON，Uint8Array 要拍成普通数组
    return this.#invoke<void>('write_file_bytes', { path, contents: Array.from(contents) });
  }
  async getLibraryDefinition(opId: string): Promise<SubgraphDef | null> {
    return this.#invoke<SubgraphDef | null>('get_library_definition', { opId });
  }
  async getLibrarySettings(): Promise<LibrarySettings> {
    return this.#invoke<LibrarySettings>('get_library_settings');
  }
  async setLibraryDirs(extraDirs: string[]): Promise<LibraryRefresh> {
    return this.#invoke<LibraryRefresh>('set_library_dirs', { extraDirs });
  }
  async getPythonSettings(): Promise<PythonSettings> {
    return this.#invoke<PythonSettings>('get_python_settings');
  }
  async setPythonSettings(config: PythonRuntimeConfig): Promise<PythonRefresh> {
    return this.#invoke<PythonRefresh>('set_python_settings', { config });
  }
  async refreshPythonNodes(): Promise<PythonRefresh> {
    return this.#invoke<PythonRefresh>('refresh_python_nodes');
  }
  async getLibraryStatus(): Promise<LibraryStatus> {
    return this.#invoke<LibraryStatus>('get_library_status');
  }
  async refreshLibrary(): Promise<LibraryRefresh> {
    return this.#invoke<LibraryRefresh>('refresh_library');
  }
  async saveAsLibrary(
    doc: GraphDoc,
    subgraphId: string,
    meta: LibraryMeta,
    overwrite = false,
  ): Promise<LibraryStatus> {
    return this.#invoke<LibraryStatus>('save_as_library', {
      doc,
      subgraphId,
      meta: { ...meta, overwrite },
    });
  }
  async importGraph(kind: string, text: string, baseDir: string | null): Promise<GraphDoc> {
    return this.#invoke<GraphDoc>('import_graph', { kind, text, baseDir });
  }
  async loadCloudFile(
    path: string,
    graphPath: string | null,
    maxPoints: number,
  ): Promise<ArrayBuffer> {
    return this.#invokeBytes('load_cloud_file', {
      path,
      graphPath,
      maxPoints,
    });
  }
  async listSnippets(): Promise<SnippetScan> {
    return this.#invoke<SnippetScan>('list_snippets');
  }
}
