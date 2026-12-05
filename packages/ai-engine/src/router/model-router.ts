import {
  LocalProviderIdSchema,
  type LocalProviderId,
  type LocalProviderStatus,
  type ModelDescriptor,
  type ProviderConfig,
  ProviderConfigSchema,
  type ProviderId,
  type RoutingConfig,
  RoutingConfigSchema,
  type TaskRole,
  TaskRoleSchema,
} from '@ide/ai-protocol';
import {
  type AdapterAuth,
  type ProviderAdapter,
  createAdapter,
  discoverLocalProviders,
  redactSecrets,
} from '../providers/index.js';

export interface ModelRouterOptions {
  fetchFn?: typeof fetch;
  adapterFactory?: (provider: ProviderId) => ProviderAdapter;
  discoverLocalFn?: typeof discoverLocalProviders;
}

export interface SafeRouterConfig {
  providers: ProviderConfig[];
  routing: RoutingConfig;
}

export interface ResolvedRoleModel {
  provider: ProviderId;
  modelId: string;
  adapter: ProviderAdapter;
  auth: AdapterAuth;
}

const LOCAL_PROVIDER_SET = new Set<string>(LocalProviderIdSchema.options);

function isLocalProvider(provider: ProviderId): provider is LocalProviderId {
  return LOCAL_PROVIDER_SET.has(provider);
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

function formatSafeErrorMessage(err: unknown, apiKey?: string): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  return redactSecrets(raw, apiKey ? [apiKey] : []);
}

/**
 * Manages in-memory provider credentials, connection checks, model discovery,
 * and per-task model routing with fallback to the `default` slot.
 */
export class ModelRouter {
  readonly #fetchFn: typeof fetch;
  readonly #adapterFactory: (provider: ProviderId) => ProviderAdapter;
  readonly #discoverLocalFn: typeof discoverLocalProviders;

  readonly #keys = new Map<ProviderId, string>();
  readonly #providers = new Map<ProviderId, ProviderConfig>();
  readonly #cachedCloudModels = new Map<ProviderId, ModelDescriptor[]>();
  readonly #adapters = new Map<ProviderId, ProviderAdapter>();
  #routing: RoutingConfig = createEmptyRouting();

  constructor(options: ModelRouterOptions = {}) {
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#adapterFactory =
      options.adapterFactory ??
      ((provider) => createAdapter(provider, this.#fetchFn));
    this.#discoverLocalFn = options.discoverLocalFn ?? discoverLocalProviders;
  }

  /**
   * Stores or clears an in-memory API key and optional base URL for a provider.
   */
  setCredentials(
    provider: ProviderId,
    apiKey: string | null,
    baseUrl?: string
  ): void {
    const trimmedKey = apiKey?.trim();
    if (trimmedKey) {
      this.#keys.set(provider, trimmedKey);
    } else {
      this.#keys.delete(provider);
    }

    const existing = this.#providers.get(provider);
    let nextBaseUrl = existing?.baseUrl;
    if (baseUrl !== undefined) {
      const trimmedBaseUrl = baseUrl.trim();
      nextBaseUrl = trimmedBaseUrl.length > 0 ? trimmedBaseUrl : undefined;
    }

    const hasLocalEndpoint =
      (isLocalProvider(provider) || provider === 'custom') &&
      baseUrl !== undefined &&
      nextBaseUrl !== undefined;
    const enabled = Boolean(trimmedKey) || hasLocalEndpoint;

    if (!trimmedKey && !isLocalProvider(provider)) {
      this.#cachedCloudModels.delete(provider);
    }

    const config: ProviderConfig = ProviderConfigSchema.parse({
      provider,
      ...(nextBaseUrl !== undefined ? { baseUrl: nextBaseUrl } : {}),
      enabled,
    });
    this.#providers.set(provider, config);
  }

  /**
   * Tests connectivity against a provider using its current in-memory auth
   * and caches discovered cloud models when successful.
   */
  async testConnection(
    provider: ProviderId
  ): Promise<{ ok: boolean; models: ModelDescriptor[]; error?: string }> {
    const adapter = this.#getAdapter(provider);
    const auth = this.#buildAuth(provider);

    try {
      const result = await adapter.testConnection(auth);
      if (result.ok) {
        if (!isLocalProvider(provider)) {
          this.#cachedCloudModels.set(
            provider,
            result.models.map((model) => ({ ...model }))
          );
        }
      } else {
        this.#cachedCloudModels.delete(provider);
      }

      const safeError =
        result.error !== undefined
          ? redactSecrets(result.error, auth.apiKey ? [auth.apiKey] : [])
          : undefined;

      return {
        ok: result.ok,
        models: result.models.map((model) => ({ ...model })),
        ...(safeError !== undefined ? { error: safeError } : {}),
      };
    } catch (err) {
      this.#cachedCloudModels.delete(provider);
      return {
        ok: false,
        models: [],
        error: formatSafeErrorMessage(err, auth.apiKey),
      };
    }
  }

  /**
   * Updates one or more task routing slots and returns a defensive copy.
   */
  setRouting(config: Partial<RoutingConfig>): RoutingConfig {
    const candidate: RoutingConfig = cloneRouting(this.#routing);
    for (const role of TaskRoleSchema.options) {
      if (config[role] !== undefined) {
        const slot = config[role];
        candidate[role] = slot ? { ...slot } : null;
      }
    }

    this.#routing = cloneRouting(RoutingConfigSchema.parse(candidate));
    return cloneRouting(this.#routing);
  }

  /**
   * Returns a defensive copy of the current task routing configuration.
   */
  getRouting(): RoutingConfig {
    return cloneRouting(this.#routing);
  }

  /**
   * Exports non-secret provider metadata and routing configuration.
   * Never includes API keys.
   */
  exportSafeConfig(): SafeRouterConfig {
    const providers: ProviderConfig[] = [];
    for (const entry of this.#providers.values()) {
      providers.push(ProviderConfigSchema.parse(entry));
    }
    return {
      providers,
      routing: cloneRouting(this.#routing),
    };
  }

  /**
   * Ensures `JSON.stringify(router)` never exposes in-memory API keys.
   */
  toJSON(): SafeRouterConfig {
    return this.exportSafeConfig();
  }

  /**
   * Resolves the adapter, model ID, and auth for a task role, falling back to `default`.
   */
  resolveModelForRole(role: TaskRole): ResolvedRoleModel {
    const slot = this.#routing[role] ?? this.#routing.default;
    if (!slot) {
      throw new Error(`No model configured for role '${role}' or default`);
    }

    return {
      provider: slot.provider,
      modelId: slot.modelId,
      adapter: this.#getAdapter(slot.provider),
      auth: this.#buildAuth(slot.provider),
    };
  }

  /**
   * Returns cached cloud models alongside live local models discovered on localhost.
   */
  async listModels(): Promise<{
    models: ModelDescriptor[];
    localStatuses: LocalProviderStatus[];
  }> {
    const endpoints: Partial<Record<LocalProviderId, string>> = {};
    for (const localProvider of LocalProviderIdSchema.options) {
      const baseUrl = this.#providers.get(localProvider)?.baseUrl;
      if (baseUrl !== undefined) {
        endpoints[localProvider] = baseUrl;
      }
    }

    const localResult = await this.#discoverLocalFn({
      fetchFn: this.#fetchFn,
      ...(Object.keys(endpoints).length > 0 ? { endpoints } : {}),
    });

    const cloudModels: ModelDescriptor[] = [];
    for (const models of this.#cachedCloudModels.values()) {
      for (const model of models) {
        cloudModels.push({ ...model });
      }
    }

    return {
      models: [
        ...cloudModels,
        ...localResult.models.map((model) => ({ ...model })),
      ],
      localStatuses: localResult.statuses.map((status) => ({ ...status })),
    };
  }

  #getAdapter(provider: ProviderId): ProviderAdapter {
    let adapter = this.#adapters.get(provider);
    if (!adapter) {
      adapter = this.#adapterFactory(provider);
      this.#adapters.set(provider, adapter);
    }
    return adapter;
  }

  #buildAuth(provider: ProviderId): AdapterAuth {
    const apiKey = this.#keys.get(provider);
    const baseUrl = this.#providers.get(provider)?.baseUrl;
    const auth: AdapterAuth = {};
    if (apiKey !== undefined) {
      auth.apiKey = apiKey;
    }
    if (baseUrl !== undefined) {
      auth.baseUrl = baseUrl;
    }
    return auth;
  }
}
