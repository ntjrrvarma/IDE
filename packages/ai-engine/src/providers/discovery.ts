import {
  LOCAL_PROVIDER_DEFAULTS,
  type LocalProviderId,
  type LocalProviderStatus,
  type ModelDescriptor,
} from '@ide/ai-protocol';
import { z } from 'zod';
import { getModelContextWindow } from './pricing.js';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 1500;
const LOCAL_PROVIDERS: readonly LocalProviderId[] = [
  'ollama',
  'lmstudio',
  'llamacpp',
];

const OllamaTagsSchema = z.object({
  models: z.array(
    z
      .object({
        name: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
      })
      .refine((entry) => Boolean(entry.name || entry.model), {
        message: 'Ollama model entry missing name/model identifier',
      })
  ),
});

const OpenAIModelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
    })
  ),
});

export interface DiscoverLocalProvidersOptions {
  endpoints?: Partial<Record<LocalProviderId, string>>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface DiscoverLocalProvidersResult {
  models: ModelDescriptor[];
  statuses: LocalProviderStatus[];
}

interface ProviderProbeResult {
  models: ModelDescriptor[];
  status: LocalProviderStatus;
}

function normalizeBaseUrl(provider: LocalProviderId, rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (provider === 'lmstudio' || provider === 'llamacpp') {
    return trimmed.replace(/\/v1$/i, '');
  }
  return trimmed;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return String(err);
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<unknown> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = () => {
      reject(new Error(`Request timed out after ${timeoutMs}ms`));
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => {
      controller.signal.removeEventListener('abort', onAbort);
    };
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  });

  const responsePromise = Promise.resolve().then(() =>
    fetchFn(url, { method: 'GET', signal: controller.signal })
  );
  // Prevent unhandled rejection if timeout settles the race before fetchFn rejects.
  responsePromise.catch(() => {});

  try {
    const response = await Promise.race([responsePromise, timeoutPromise]);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }

    const jsonPromise = response.json();
    jsonPromise.catch(() => {});
    return await Promise.race([jsonPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    removeAbortListener?.();
  }
}

function parseProviderModels(
  provider: LocalProviderId,
  payload: unknown
): ModelDescriptor[] {
  if (provider === 'ollama') {
    const parsed = OllamaTagsSchema.parse(payload);
    return parsed.models.map((entry) => {
      const id = (entry.name ?? entry.model) as string;
      return {
        id,
        provider,
        displayName: id,
        contextWindow: getModelContextWindow(provider, id),
        isLocal: true,
      };
    });
  }

  const parsed = OpenAIModelsSchema.parse(payload);
  return parsed.data.map((entry) => ({
    id: entry.id,
    provider,
    displayName: entry.id,
    contextWindow: getModelContextWindow(provider, entry.id),
    isLocal: true,
  }));
}

async function probeLocalProvider(
  provider: LocalProviderId,
  baseUrl: string,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<ProviderProbeResult> {
  const path = provider === 'ollama' ? '/api/tags' : '/v1/models';
  const targetUrl = `${baseUrl}${path}`;

  try {
    const payload = await fetchJsonWithTimeout(targetUrl, timeoutMs, fetchFn);
    const models = parseProviderModels(provider, payload);
    return {
      models,
      status: {
        provider,
        baseUrl,
        reachable: true,
        modelCount: models.length,
      },
    };
  } catch (err) {
    return {
      models: [],
      status: {
        provider,
        baseUrl,
        reachable: false,
        modelCount: 0,
        error: formatErrorMessage(err),
      },
    };
  }
}

/**
 * Concurrently probes Ollama, LM Studio, and llama.cpp endpoints for available models.
 * Faults (connection refused, timeout, HTTP errors, malformed JSON) are isolated per provider.
 */
export async function discoverLocalProviders(
  options: DiscoverLocalProvidersOptions = {}
): Promise<DiscoverLocalProvidersResult> {
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 0
      ? options.timeoutMs
      : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  const results = await Promise.all(
    LOCAL_PROVIDERS.map((provider) => {
      const rawUrl = options.endpoints?.[provider] ?? LOCAL_PROVIDER_DEFAULTS[provider];
      const baseUrl = normalizeBaseUrl(provider, rawUrl);
      return probeLocalProvider(provider, baseUrl, timeoutMs, fetchFn);
    })
  );

  return {
    models: results.flatMap((result) => result.models),
    statuses: results.map((result) => result.status),
  };
}
