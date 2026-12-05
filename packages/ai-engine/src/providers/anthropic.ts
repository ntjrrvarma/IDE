import type { ModelDescriptor } from '@ide/ai-protocol';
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

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;

const AnthropicModelsResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      display_name: z.string().min(1).optional(),
    })
  ),
});

interface AnthropicSseEvent {
  type?: string;
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
    };
  };
  delta?: {
    type?: string;
    text?: string;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

function resolveRootUrl(auth: AdapterAuth): string {
  const raw = auth.baseUrl?.trim()
    ? normalizeBaseUrl(auth.baseUrl)
    : 'https://api.anthropic.com';
  return raw.endsWith('/v1') ? raw.slice(0, -3) : raw;
}

function buildHeaders(auth: AdapterAuth): Record<string, string> {
  const headers: Record<string, string> = {
    'anthropic-version': ANTHROPIC_VERSION,
  };
  if (auth.apiKey) {
    headers['x-api-key'] = auth.apiKey;
  }
  return headers;
}

export function createAnthropicAdapter(
  fetchFn: typeof fetch = fetch
): ProviderAdapter {
  return {
    provider: 'anthropic',

    async testConnection(auth: AdapterAuth): Promise<TestConnectionResult> {
      try {
        const rootUrl = resolveRootUrl(auth);
        const response = await fetchFn(`${rootUrl}/v1/models`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...buildHeaders(auth),
          },
        });

        if (!response.ok) {
          throw await readHttpError(response, [auth.apiKey]);
        }

        const payload: unknown = await response.json();
        const parsed = AnthropicModelsResponseSchema.parse(payload);
        const models: ModelDescriptor[] = parsed.data.map((entry) => ({
          id: entry.id,
          provider: 'anthropic',
          displayName: entry.display_name ?? entry.id,
          contextWindow: getModelContextWindow('anthropic', entry.id),
          isLocal: false,
        }));

        return { ok: true, models };
      } catch (err) {
        return safeTestConnectionError(err, [auth.apiKey]);
      }
    },

    async *streamChat(input: StreamChatInput): AsyncIterable<StreamChunk> {
      try {
        const rootUrl = resolveRootUrl(input.auth);
        const systemParts = input.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .filter((text) => text.length > 0);
        const systemPrompt = systemParts.join('\n\n');

        const messages = input.messages
          .filter((m) => m.role !== 'system')
          .map((m) => ({
            role: m.role,
            content: m.content,
          }));

        const body: Record<string, unknown> = {
          model: input.modelId,
          max_tokens: DEFAULT_MAX_TOKENS,
          stream: true,
          messages,
        };
        if (systemPrompt.length > 0) {
          body.system = systemPrompt;
        }

        const response = await fetchFn(`${rootUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...buildHeaders(input.auth),
          },
          body: JSON.stringify(body),
          signal: input.signal,
        });

        if (!response.ok) {
          throw await readHttpError(response, [input.auth.apiKey]);
        }
        if (!response.body) {
          throw new Error('Anthropic returned an empty response body');
        }

        let inputTokens = 0;
        let outputTokens = 0;
        let hasUsage = false;
        let emittedUsage = false;

        for await (const data of iterSseData(response.body)) {
          const trimmed = data.trim();
          if (trimmed === '') {
            continue;
          }

          const event = JSON.parse(trimmed) as AnthropicSseEvent;
          if (event.type === 'error' || event.error?.message) {
            throw new Error(event.error?.message ?? 'Anthropic stream error');
          }

          if (event.type === 'message_start') {
            if (typeof event.message?.usage?.input_tokens === 'number') {
              inputTokens = event.message.usage.input_tokens;
              hasUsage = true;
            }
            continue;
          }

          if (event.type === 'content_block_delta') {
            const text = event.delta?.text;
            const deltaType = event.delta?.type;
            if (
              typeof text === 'string' &&
              text.length > 0 &&
              (deltaType === undefined || deltaType === 'text_delta')
            ) {
              yield { textDelta: text };
            }
            continue;
          }

          if (event.type === 'message_delta') {
            if (typeof event.usage?.input_tokens === 'number') {
              inputTokens = event.usage.input_tokens;
              hasUsage = true;
            }
            if (typeof event.usage?.output_tokens === 'number') {
              outputTokens = event.usage.output_tokens;
              hasUsage = true;
            }
            if (hasUsage) {
              yield { usage: { inputTokens, outputTokens } };
              emittedUsage = true;
            }
            continue;
          }

          if (event.type === 'message_stop') {
            break;
          }
        }

        if (hasUsage && !emittedUsage) {
          yield { usage: { inputTokens, outputTokens } };
        }
      } catch (err) {
        throw toSafeError(err, [input.auth.apiKey]);
      }
    },
  };
}
