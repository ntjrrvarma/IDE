export {
  SecretStore,
  type SafeStorageLike,
  type SecretStoreLike,
  type SecretStoreOptions,
} from './secret-store.js';

export {
  buildSidecarSpawnEnv,
  SidecarRpcError,
  SidecarSupervisor,
  type SidecarClientLike,
  type SidecarState,
  type SidecarSupervisorOptions,
} from './sidecar-supervisor.js';

export {
  ModelsController,
  type ModelsState,
} from './models-controller.js';

export {
  AskController,
  type AskSessionTotals,
  type AskTurn,
} from './ask-controller.js';

export {
  registerAiWorkbenchContribution,
  renderAskSidebarHtml,
  renderModelsDrawerHtml,
  type Disposable,
  type StatusBarEntryHandle,
  type WorkbenchHostAdapter,
  type WorkbenchViewHandle,
} from './workbench-registration.js';
