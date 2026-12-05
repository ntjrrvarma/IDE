import { LOCAL_PROVIDER_DEFAULTS, type ModelDescriptor } from '@ide/ai-protocol';
import { z } from 'zod';
import { getModelContextWindow } from './pricing.js';
import { toSafeError } from './redact.js';
import {
  iterNdjson,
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

const OllamaTagsResponseSchema = z.object({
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

interface OllamaChatChunk {
  error?: string;
  message?: {
    content?: string;
  };
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

function resolveBaseUrl(auth: AdapterAuth): string {
  return auth.baseUrl?.trim()
    ? normalizeBaseUrl(auth.baseUrl)
    : LOCAL_PROVIDER_DEFAULTS.ollama;
}

export function createOllamaAdapter(
  fetchFn: typeof fetch = fetch
): ProviderAdapter {
  return {
    provider: 'ollama',

    async testConnection(auth: AdapterAuth): Promise<TestConnectionResult> {
      try {
        const baseUrl = resolveBaseUrl(auth);
        const response = await fetchFn(`${baseUrl}/api/tags`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });

        if (!response.ok) {
          throw await readHttpError(response, [auth.apiKey]);
        }

        const payload: unknown = await response.json();
        const parsed = OllamaTagsResponseSchema.parse(payload);
        const models: ModelDescriptor[] = parsed.models.map((entry) => {
          const id = (entry.name ?? entry.model) as string;
          return {
            id,
            provider: 'ollama',
            displayName: id,
            contextWindow: getModelContextWindow('ollama', id),
            isLocal: true,
          };
        });

        return { ok: true, models };
      } catch (err) {
        return safeTestConnectionError(err, [auth.apiKey]);
      }
    },

    async *streamChat(input: StreamChatInput): AsyncIterable<StreamChunk> {
      try {
        const baseUrl = resolveBaseUrl(input.auth);
        const response = await fetchFn(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: input.modelId,
            messages: input.messages,
            stream: true,
          }),
          signal: input.signal,
        });

        if (!response.ok) {
          throw await readHttpError(response, [input.auth.apiKey]);
        }
        if (!response.body) {
          throw new Error('Ollama returned an empty response body');
        }

        for await (const chunk of iterNdjson<OllamaChatChunk>(response.body)) {
          if (chunk.error) {
            throw new Error(chunk.error);
          }

          const content = chunk.message?.content;
          if (typeof content === 'string' && content.length > 0) {
            yield { textDelta: content };
          }

          if (
            chunk.done === true &&
            (typeof chunk.prompt_eval_count === 'number' ||
              typeof chunk.eval_count === 'number')
          ) {
            const inputTokens = Number(chunk.prompt_eval_count ?? 0);
            const outputTokens = Number(chunk.eval_count ?? 0);
            if (
              Number.isFinite(inputTokens) &&
              Number.isFinite(outputTokens)
            ) {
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
