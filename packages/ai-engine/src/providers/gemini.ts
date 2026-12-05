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

const GeminiModelsResponseSchema = z.object({
  models: z.array(
    z.object({
      name: z.string().min(1),
      displayName: z.string().min(1).optional(),
      inputTokenLimit: z.number().int().positive().optional(),
    })
  ),
});

interface GeminiStreamEvent {
  error?: { message?: string };
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

function resolveRootUrl(auth: AdapterAuth): string {
  const raw = auth.baseUrl?.trim()
    ? normalizeBaseUrl(auth.baseUrl)
    : 'https://generativelanguage.googleapis.com';
  return raw.endsWith('/v1beta') ? raw.slice(0, -7) : raw;
}

function buildHeaders(auth: AdapterAuth): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth.apiKey) {
    headers['x-goog-api-key'] = auth.apiKey;
  }
  return headers;
}

function stripModelsPrefix(modelId: string): string {
  return modelId.replace(/^models\//, '');
}

export function createGeminiAdapter(
  fetchFn: typeof fetch = fetch
): ProviderAdapter {
  return {
    provider: 'gemini',

    async testConnection(auth: AdapterAuth): Promise<TestConnectionResult> {
      try {
        const rootUrl = resolveRootUrl(auth);
        const response = await fetchFn(`${rootUrl}/v1beta/models`, {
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
        const parsed = GeminiModelsResponseSchema.parse(payload);
        const models: ModelDescriptor[] = parsed.models.map((entry) => {
          const id = stripModelsPrefix(entry.name);
          return {
            id,
            provider: 'gemini',
            displayName: entry.displayName ?? id,
            contextWindow:
              entry.inputTokenLimit ?? getModelContextWindow('gemini', id),
            isLocal: false,
          };
        });

        return { ok: true, models };
      } catch (err) {
        return safeTestConnectionError(err, [auth.apiKey]);
      }
    },

    async *streamChat(input: StreamChatInput): AsyncIterable<StreamChunk> {
      try {
        const rootUrl = resolveRootUrl(input.auth);
        const cleanModelId = stripModelsPrefix(input.modelId);
        const url = `${rootUrl}/v1beta/models/${encodeURIComponent(
          cleanModelId
        )}:streamGenerateContent?alt=sse`;

        const systemParts = input.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .filter((text) => text.length > 0);
        const systemPrompt = systemParts.join('\n\n');

        const contents = input.messages
          .filter((m) => m.role !== 'system')
          .map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          }));

        const body: Record<string, unknown> = { contents };
        if (systemPrompt.length > 0) {
          body.systemInstruction = {
            parts: [{ text: systemPrompt }],
          };
        }

        const response = await fetchFn(url, {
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
          throw new Error('Gemini returned an empty response body');
        }

        let latestUsage:
          | { inputTokens: number; outputTokens: number }
          | undefined;

        for await (const data of iterSseData(response.body)) {
          const trimmed = data.trim();
          if (trimmed === '') {
            continue;
          }

          const event = JSON.parse(trimmed) as GeminiStreamEvent;
          if (event.error?.message) {
            throw new Error(event.error.message);
          }

          const parts = event.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (typeof part?.text === 'string' && part.text.length > 0) {
                yield { textDelta: part.text };
              }
            }
          }

          if (event.usageMetadata && typeof event.usageMetadata === 'object') {
            const inputTokens = Number(
              event.usageMetadata.promptTokenCount ?? 0
            );
            const outputTokens = Number(
              event.usageMetadata.candidatesTokenCount ?? 0
            );
            if (
              Number.isFinite(inputTokens) &&
              Number.isFinite(outputTokens)
            ) {
              latestUsage = { inputTokens, outputTokens };
            }
          }
        }

        if (latestUsage) {
          yield { usage: latestUsage };
        }
      } catch (err) {
        throw toSafeError(err, [input.auth.apiKey]);
      }
    },
  };
}
