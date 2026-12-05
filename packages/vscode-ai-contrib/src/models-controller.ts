import {
  type LocalProviderStatus,
  type ModelDescriptor,
  type ProviderId,
  type RoutingConfig,
  type TaskRole,
} from '@ide/ai-protocol';
import { type SecretStoreLike } from './secret-store.js';
import { type SidecarClientLike } from './sidecar-supervisor.js';

export interface ModelsState {
  models: ModelDescriptor[];
  localStatuses: LocalProviderStatus[];
  routing: RoutingConfig;
  configuredProviders: ProviderId[];
  statusBarLabel: string;
}

function createEmptyRouting(): RoutingConfig {
  return {
    default: null,
    tab: null,
    inline: null,
    agent: null,
    embeddings: null,
  };
}

function cloneRouting(routing: RoutingConfig): RoutingConfig {
  return {
    default: routing.default ? { ...routing.default } : null,
    tab: routing.tab ? { ...routing.tab } : null,
    inline: routing.inline ? { ...routing.inline } : null,
    agent: routing.agent ? { ...routing.agent } : null,
    embeddings: routing.embeddings ? { ...routing.embeddings } : null,
  };
}

function computeStatusBarLabel(
  routing: RoutingConfig,
  models: ModelDescriptor[]
): string {
  const activeSlot =
    routing.agent ??
    routing.default ??
    routing.inline ??
    routing.tab ??
    routing.embeddings;

  if (activeSlot) {
    return `AI: ${activeSlot.provider}/${activeSlot.modelId}`;
  }
  if (models.length > 0) {
    return `AI: Select model (${models.length})`;
  }
  return 'AI: No model configured';
}

function cloneState(state: ModelsState): ModelsState {
  return {
    models: state.models.map((m) => ({ ...m })),
    localStatuses: state.localStatuses.map((s) => ({ ...s })),
    routing: cloneRouting(state.routing),
    configuredProviders: [...state.configuredProviders],
    statusBarLabel: state.statusBarLabel,
  };
}

/**
 * Coordinates encrypted API key storage, in-memory sidecar credential injection,
 * local/cloud model discovery, per-role routing, and status-bar summary state.
 */
export class ModelsController {
  readonly #secretStore: SecretStoreLike;
  readonly #sidecar: SidecarClientLike;
  readonly #listeners = new Set<(state: ModelsState) => void>();
  readonly #providerBaseUrls = new Map<ProviderId, string>();
  #unsubscribeReady: (() => void) | null = null;
  #initialized = false;
  #disposed = false;
  #syncEpoch = 0;

  #state: ModelsState = {
    models: [],
    localStatuses: [],
    routing: createEmptyRouting(),
    configuredProviders: [],
    statusBarLabel: computeStatusBarLabel(createEmptyRouting(), []),
  };

  constructor(secretStore: SecretStoreLike, sidecar: SidecarClientLike) {
    this.#secretStore = secretStore;
    this.#sidecar = sidecar;
    this.#unsubscribeReady =
      sidecar.onDidReady?.(() => {
        if (!this.#initialized || this.#disposed) {
          return;
        }
        void this.#resyncAfterRestart().catch(() => {
          // Isolate background resync failures if the sidecar disconnects mid-sync
        });
      }) ?? null;
  }

  async initialize(): Promise<void> {
    const epoch = ++this.#syncEpoch;
    const configuredProviders = await this.#secretStore.listConfiguredProviders();
    await this.#replayCredentials(configuredProviders);

    const { config } = await this.#sidecar.request('routing.getConfig', {});
    const { models, localStatuses } = await this.#sidecar.request(
      'models.list',
      {}
    );

    if (this.#disposed || epoch !== this.#syncEpoch) {
      return;
    }

    this.#initialized = true;
    this.#updateState({
      models,
      localStatuses,
      routing: config,
      configuredProviders,
    });
  }

  async saveApiKeyAndTest(
    provider: ProviderId,
    apiKey: string,
    baseUrl?: string
  ): Promise<{ ok: boolean; models: ModelDescriptor[]; error?: string }> {
    const trimmedKey = apiKey.trim();
    if (trimmedKey.length === 0) {
      throw new Error('API key must not be empty');
    }

    const trimmedBaseUrl = baseUrl?.trim();
    const normalizedBaseUrl =
      trimmedBaseUrl && trimmedBaseUrl.length > 0 ? trimmedBaseUrl : undefined;

    await this.#secretStore.setKey(provider, trimmedKey);
    if (normalizedBaseUrl !== undefined) {
      this.#providerBaseUrls.set(provider, normalizedBaseUrl);
    }

    await this.#sidecar.request('providers.setCredentials', {
      provider,
      apiKey: trimmedKey,
      ...(normalizedBaseUrl !== undefined
        ? { baseUrl: normalizedBaseUrl }
        : {}),
    });

    const testResult = await this.#sidecar.request('providers.testConnection', {
      provider,
    });

    const [listed, configuredProviders] = await Promise.all([
      this.#sidecar.request('models.list', {}),
      this.#secretStore.listConfiguredProviders(),
    ]);

    this.#updateState({
      models: listed.models,
      localStatuses: listed.localStatuses,
      routing: this.#state.routing,
      configuredProviders,
    });

    return testResult;
  }

  async removeApiKey(provider: ProviderId): Promise<void> {
    await this.#secretStore.deleteKey(provider);
    this.#providerBaseUrls.delete(provider);
    await this.#sidecar.request('providers.setCredentials', {
      provider,
      apiKey: null,
    });

    const [listed, configuredProviders] = await Promise.all([
      this.#sidecar.request('models.list', {}),
      this.#secretStore.listConfiguredProviders(),
    ]);

    this.#updateState({
      models: listed.models,
      localStatuses: listed.localStatuses,
      routing: this.#state.routing,
      configuredProviders,
    });
  }

  async refreshLocalModels(): Promise<LocalProviderStatus[]> {
    const discovered = await this.#sidecar.request(
      'providers.discoverLocal',
      {}
    );
    const cloudModels = this.#state.models.filter((m) => !m.isLocal);

    this.#updateState({
      models: [...cloudModels, ...discovered.models],
      localStatuses: discovered.statuses,
      routing: this.#state.routing,
      configuredProviders: this.#state.configuredProviders,
    });

    return discovered.statuses.map((s) => ({ ...s }));
  }

  async setRoleModel(
    role: TaskRole,
    provider: ProviderId,
    modelId: string
  ): Promise<RoutingConfig> {
    const { config } = await this.#sidecar.request('routing.setConfig', {
      config: {
        [role]: { provider, modelId },
      },
    });

    this.#updateState({
      models: this.#state.models,
      localStatuses: this.#state.localStatuses,
      routing: config,
      configuredProviders: this.#state.configuredProviders,
    });

    return cloneRouting(config);
  }

  getStatusBarLabel(): string {
    return this.#state.statusBarLabel;
  }

  getState(): ModelsState {
    return cloneState(this.#state);
  }

  onDidChange(listener: (state: ModelsState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#unsubscribeReady?.();
    this.#unsubscribeReady = null;
    this.#listeners.clear();
  }

  async #replayCredentials(
    configuredProviders: readonly ProviderId[]
  ): Promise<void> {
    for (const provider of configuredProviders) {
      if (this.#disposed) {
        return;
      }
      const apiKey = await this.#secretStore.getKey(provider);
      if (this.#disposed) {
        return;
      }
      if (apiKey !== null && apiKey.length > 0) {
        const baseUrl = this.#providerBaseUrls.get(provider);
        await this.#sidecar.request('providers.setCredentials', {
          provider,
          apiKey,
          ...(baseUrl !== undefined ? { baseUrl } : {}),
        });
      }
    }
  }

  async #resyncAfterRestart(): Promise<void> {
    const epoch = ++this.#syncEpoch;
    const configuredProviders = await this.#secretStore.listConfiguredProviders();
    if (this.#disposed || epoch !== this.#syncEpoch) {
      return;
    }

    await this.#replayCredentials(configuredProviders);
    if (this.#disposed || epoch !== this.#syncEpoch) {
      return;
    }

    await this.#sidecar.request('routing.setConfig', {
      config: cloneRouting(this.#state.routing),
    });
    if (this.#disposed || epoch !== this.#syncEpoch) {
      return;
    }

    const [listed, latestConfigured] = await Promise.all([
      this.#sidecar.request('models.list', {}),
      this.#secretStore.listConfiguredProviders(),
    ]);
    if (this.#disposed || epoch !== this.#syncEpoch) {
      return;
    }

    this.#updateState({
      models: listed.models,
      localStatuses: listed.localStatuses,
      routing: this.#state.routing,
      configuredProviders: latestConfigured,
    });
  }

  #updateState(next: Omit<ModelsState, 'statusBarLabel'>): void {
    const statusBarLabel = computeStatusBarLabel(next.routing, next.models);
    this.#state = cloneState({
      ...next,
      statusBarLabel,
    });

    const snapshot = cloneState(this.#state);
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures
      }
    }
  }
}
