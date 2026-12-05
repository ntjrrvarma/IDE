import {
  ProviderIdSchema,
  RoutingConfigSchema,
  type ProviderId,
  type RoutingConfig,
} from '@ide/ai-protocol';
import { type SecretStoreLike } from '@ide/vscode-ai-contrib';

export interface VscodeSecretStorageLike {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

export interface VscodeMementoLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

const SECRET_PREFIX = 'opencursor.apiKey.';
const CONFIGURED_PROVIDERS_KEY = 'opencursor.configuredProviders.v1';
const BASE_URLS_KEY = 'opencursor.providerBaseUrls.v1';
const ROUTING_KEY = 'opencursor.routingConfig.v1';

/**
 * Implements `SecretStoreLike` on top of VS Code's native OS-keychain
 * `context.secrets` (Windows DPAPI / macOS Keychain). Only non-secret provider
 * identifiers are tracked in `globalState`.
 */
export class VscodeSecretStore implements SecretStoreLike {
  readonly #secrets: VscodeSecretStorageLike;
  readonly #globalState: VscodeMementoLike;

  constructor(
    secrets: VscodeSecretStorageLike,
    globalState: VscodeMementoLike
  ) {
    this.#secrets = secrets;
    this.#globalState = globalState;
  }

  async setKey(provider: ProviderId, apiKey: string): Promise<void> {
    const validProvider = ProviderIdSchema.parse(provider);
    await this.#secrets.store(`${SECRET_PREFIX}${validProvider}`, apiKey);
    const existing = await this.listConfiguredProviders();
    if (!existing.includes(validProvider)) {
      await this.#globalState.update(CONFIGURED_PROVIDERS_KEY, [
        ...existing,
        validProvider,
      ]);
    }
  }

  async getKey(provider: ProviderId): Promise<string | null> {
    const validProvider = ProviderIdSchema.parse(provider);
    const value = await this.#secrets.get(`${SECRET_PREFIX}${validProvider}`);
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  async deleteKey(provider: ProviderId): Promise<void> {
    const validProvider = ProviderIdSchema.parse(provider);
    await this.#secrets.delete(`${SECRET_PREFIX}${validProvider}`);
    const existing = await this.listConfiguredProviders();
    const next = existing.filter((p) => p !== validProvider);
    await this.#globalState.update(CONFIGURED_PROVIDERS_KEY, next);
  }

  async listConfiguredProviders(): Promise<ProviderId[]> {
    const raw = this.#globalState.get<unknown>(CONFIGURED_PROVIDERS_KEY);
    if (!Array.isArray(raw)) {
      return [];
    }
    const result: ProviderId[] = [];
    for (const item of raw) {
      const parsed = ProviderIdSchema.safeParse(item);
      if (parsed.success && !result.includes(parsed.data)) {
        result.push(parsed.data);
      }
    }
    return result;
  }

  getSavedBaseUrls(): Partial<Record<ProviderId, string>> {
    const raw = this.#globalState.get<unknown>(BASE_URLS_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const out: Partial<Record<ProviderId, string>> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const parsed = ProviderIdSchema.safeParse(k);
      if (parsed.success && typeof v === 'string' && v.trim().length > 0) {
        out[parsed.data] = v.trim();
      }
    }
    return out;
  }

  async saveBaseUrl(provider: ProviderId, baseUrl?: string): Promise<void> {
    const validProvider = ProviderIdSchema.parse(provider);
    const current = this.getSavedBaseUrls();
    const trimmed = baseUrl?.trim();
    if (trimmed) {
      current[validProvider] = trimmed;
    } else {
      delete current[validProvider];
    }
    await this.#globalState.update(BASE_URLS_KEY, current);
  }

  getSavedRouting(): RoutingConfig | null {
    const raw = this.#globalState.get<unknown>(ROUTING_KEY);
    if (!raw) {
      return null;
    }
    const parsed = RoutingConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveRouting(config: RoutingConfig): Promise<void> {
    const validated = RoutingConfigSchema.parse(config);
    await this.#globalState.update(ROUTING_KEY, validated);
  }
}
