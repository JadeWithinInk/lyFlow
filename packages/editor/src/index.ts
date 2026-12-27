export { LyFlowEditor, type LyFlowEditorProps } from './LyFlowEditor';
export type { FlowWindowChrome } from './components/FlowTabs';

export * from './transport';
export {
  browserDialogs,
  NoDialogError,
  type EditorDialogs,
  type PathPickRequest,
} from './lib/dialogs';
export { resolveUnsaved } from './lib/unsaved';
export {
  commitActiveField,
  flowsDirty,
  resolveAllUnsaved,
  useFlowTabsStore,
} from './store/flowTabs';
export {
  backupWorkspace,
  readWorkspaceBackups,
  restoreWorkspaceBackup,
  clearWorkspaceBackup,
} from './lib/workspaceRecovery';
export { modalHostReady } from './lib/modal';

export type * from './types/graph';
export type * from './types/manifest';
export type * from './types/execution';
export { decodeCloud, CLOUD_MAGIC } from './types/execution';
export {
  decodeProfile,
  parseProfileDescriptor,
  profileToCloudPayload,
  PROFILE_MAGIC,
  PROFILE_HEADER_BYTES,
} from './types/execution';
export { decodeTensor, decodeIndices, TENSOR_MAGIC, INDICES_MAGIC } from './types/execution';
export {
  GRAPH_SCHEMA_VERSION,
  LIBRARY_OP_PREFIX,
  SUBGRAPH_OP_PREFIX,
  subgraphIdOf,
} from './types/graph';

// 宿主要自己搭工具栏或验收桥时用得到的内部件。语义化动作永远走 store。
export { useGraphStore, currentSubgraph, emptyDoc } from './store/graph';
export { useUiStore } from './store/ui';
export { usePeekStore, type PeekWindow, type PeekView } from './store/peek';
export { useCompareStore, type CompareSlot, type CompareSnapshot } from './store/compare';
export { peekSourceOf, type PeekSource } from './lib/peekSource';
export {
  useManifestStore,
  missingOperators,
  useOperator,
  allSnippets,
  findSnippet,
} from './store/manifest';
export { useValidationStore, requestValidate, scheduleValidate } from './store/validation';
export {
  useRecipeStore,
  runParamsOf,
  currentOverrides,
  selectRecipe,
  recipeSet,
  recipesDirty,
  useRecipesDirty,
} from './store/recipe';
export {
  loadRecipesFor,
  recipesLoaded,
  importRecipeFrom,
  exportRecipeTo,
  writeRecipeAutosave,
  restoreRecipeAutosave,
} from './store/recipeFiles';
// 配方（param-recipe P3）：规则只在后端（Rust）实现，serializeRecipes 经 transport 调；这里导出类型与文件名约定
export { serializeRecipes } from './lib/recipeRules';
export {
  recipeFileName,
  type RecipeEntry,
  type RecipeSet,
  type RecipeReport,
  type Mismatch,
  type MismatchKind,
} from './lib/recipes';
export {
  effectiveGraphValues,
  graphParamBoundTo,
  joinBind,
  resolveGraphBinding,
  splitBind,
  type GraphBinding,
} from './lib/graphParams';
export { planAutoConnect, type AutoConnectPlan } from './lib/autoconnect';
export { addNodeWithAutoConnect, insertSnippet, insertSnippetById } from './lib/insert';
export {
  useExecutionStore,
  onNodeTransition,
  startRun,
  restartRun,
  runControlsOf,
  cancelCurrentRun,
  subscribeExecutionEvents,
  setRunSceneId,
  type RunRequest,
  type StateTransition,
} from './store/execution';
export {
  useCacheStore,
  requestPlan,
  schedulePlan,
  refreshCacheStats,
  formatBytes,
} from './store/cache';
export { levelOf, pathPrefix, fullId } from './lib/subgraph';
export { layoutGraph, needsInitialLayout } from './lib/layout';
export {
  autosaveTick,
  discardUntitledBackup,
  findUntitledBackup,
  restoreUntitled,
  untitledBackupPath,
  type UntitledBackup,
} from './lib/autosave';
export { viewportHandle, type Viewport } from './lib/viewportHandle';
