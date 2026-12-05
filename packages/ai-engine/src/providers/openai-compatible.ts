import {
  LOCAL_PROVIDER_DEFAULTS,
  type ModelDescriptor,
  type ProviderId,
} from '@ide/ai-protocol';
import { z } from 'zod';
import { getModelContextWindow } from './pricing.js';
import { toSafeError } from './redact.js';
import {
  iterSseData,
  normalizeBaseUrl,
  readHttpError,
  safeTestConnectionError,
} from './stream.js';
import type {
  AdapterAuth,
  ProviderAdapter,
  StreamChatInput,
  StreamChunk,
  TestConnectionResult,
} from './types.js';

export type OpenAICompatibleProviderId =
  | 'openai'
  | 'openrouter'
  | 'custom'
  | 'lmstudio'
  | 'llamacpp';

const OpenAIModelsResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1).optional(),
      context_length: z.number().int().positive().optional(),
    })
  ),
});

interface OpenAIChatStreamEvent {
  error?: { message?: string };
  choices?: Array<{
    delta?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  } | null;
}

function isLocalOpenAICompatible(provider: OpenAICompatibleProviderId): boolean {
  return provider === 'lmstudio' || provider === 'llamacpp';
}

function resolveBaseUrl(
  provider: OpenAICompatibleProviderId,
  auth: AdapterAuth
): string {
  const customUrl = auth.baseUrl?.trim();

  switch (provider) {
    case 'openai':
      return normalizeBaseUrl(customUrl || 'https://api.openai.com/v1');
    case 'openrouter':
      return normalizeBaseUrl(customUrl || 'https://openrouter.ai/api/v1');
    case 'custom': {
      if (!customUrl) {
        throw new Error('Base URL is required for custom provider');
      }
      return normalizeBaseUrl(customUrl);
    }
    case 'lmstudio':
    case 'llamacpp': {
      if (customUrl) {
        const normalized = normalizeBaseUrl(customUrl);
        return normalized.endsWith('/v1') ? normalized : `${normalized}/v1`;
      }
      return `${LOCAL_PROVIDER_DEFAULTS[provider]}/v1`;
    }
  }
}

function buildAuthHeaders(auth: AdapterAuth): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth.apiKey) {
    headers.Authorization = `Bearer ${auth.apiKey}`;
  }
  return headers;
}

export function createOpenAICompatibleAdapter(
  provider: OpenAICompatibleProviderId,
  fetchFn: typeof fetch = fetch
): ProviderAdapter {
  const isLocal = isLocalOpenAICompatible(provider);

  return {
    provider: provider as ProviderId,

    async testConnection(auth: AdapterAuth): Promise<TestConnectionResult> {
      try {
        const baseUrl = resolveBaseUrl(provider, auth);
        const response = await fetchFn(`${baseUrl}/models`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...buildAuthHeaders(auth),
          },
        });

        if (!response.ok) {
          throw await readHttpError(response, [auth.apiKey]);
        }

        const payload: unknown = await response.json();
        const parsed = OpenAIModelsResponseSchema.parse(payload);
        const models: ModelDescriptor[] = parsed.data.map((entry) => ({
          id: entry.id,
          provider,
          displayName: entry.name ?? entry.id,
          contextWindow:
            entry.context_length ?? getModelContextWindow(provider, entry.id),
          isLocal,
        }));

        return { ok: true, models };
      } catch (err) {
        return safeTestConnectionError(err, [auth.apiKey]);
      }
    },

    async *streamChat(input: StreamChatInput): AsyncIterable<StreamChunk> {
      try {
        const baseUrl = resolveBaseUrl(provider, input.auth);
        const body: Record<string, unknown> = {
          model: input.modelId,
          messages: input.messages,
          stream: true,
        };
        if (!isLocal) {
          body.stream_options = { include_usage: true };
        }

        const response = await fetchFn(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...buildAuthHeaders(input.auth),
          },
          body: JSON.stringify(body),
          signal: input.signal,
        });

        if (!response.ok) {
          throw await readHttpError(response, [input.auth.apiKey]);
        }
        if (!response.body) {
          throw new Error('Provider returned an empty response body');
        }

        for await (const data of iterSseData(response.body)) {
          const trimmed = data.trim();
          if (trimmed === '' || trimmed === '[DONE]') {
            if (trimmed === '[DONE]') {
              return;
            }
            continue;
          }

          const event = JSON.parse(trimmed) as OpenAIChatStreamEvent;
          if (event.error?.message) {
            throw new Error(event.error.message);
          }

          const content = event.choices?.[0]?.delta?.content;
          if (typeof content === 'string' && content.length > 0) {
            yield { textDelta: content };
          }

          const usage = event.usage;
          if (
            usage &&
            typeof usage === 'object' &&
            (typeof usage.prompt_tokens === 'number' ||
              typeof usage.completion_tokens === 'number' ||
              typeof usage.input_tokens === 'number' ||
              typeof usage.output_tokens === 'number')
          ) {
            const inputTokens = Number(
              usage.prompt_tokens ?? usage.input_tokens ?? 0
            );
            const outputTokens = Number(
              usage.completion_tokens ?? usage.output_tokens ?? 0
            );
            if (Number.isFinite(inputTokens) && Number.isFinite(outputTokens)) {
              yield { usage: { inputTokens, outputTokens } };
            }
          }
        }
      } catch (err) {
        throw toSafeError(err, [input.auth.apiKey]);
      }
    },
  };
}
