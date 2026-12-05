import type { ProviderId } from '@ide/ai-protocol';
import { createAnthropicAdapter } from './anthropic.js';
import { createGeminiAdapter } from './gemini.js';
import { createOllamaAdapter } from './ollama.js';
import { createOpenAICompatibleAdapter } from './openai-compatible.js';
import type { ProviderAdapter } from './types.js';

export type {
  AdapterAuth,
  ChatMessage,
  ProviderAdapter,
  StreamChatInput,
  StreamChunk,
  TestConnectionResult,
} from './types.js';
export { redactSecrets } from './redact.js';
export {
  discoverLocalProviders,
  type DiscoverLocalProvidersOptions,
  type DiscoverLocalProvidersResult,
} from './discovery.js';
export { estimateCostUsd, getModelContextWindow } from './pricing.js';

/**
 * Creates a streaming provider adapter for the given provider identifier.
 */
export function createAdapter(
  provider: ProviderId,
  fetchFn: typeof fetch = fetch
): ProviderAdapter {
  switch (provider) {
    case 'openai':
    case 'openrouter':
    case 'custom':
    case 'lmstudio':
    case 'llamacpp':
      return createOpenAICompatibleAdapter(provider, fetchFn);
    case 'anthropic':
      return createAnthropicAdapter(fetchFn);
    case 'gemini':
      return createGeminiAdapter(fetchFn);
    case 'ollama':
      return createOllamaAdapter(fetchFn);
  }
}
