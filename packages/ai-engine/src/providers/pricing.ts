import type { ProviderId } from '@ide/ai-protocol';

interface TokenRates {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

type CloudRateEntry = readonly [prefix: string, rates: TokenRates];

/**
 * Prefix-ordered cloud token rates (USD per 1M tokens).
 * More specific prefixes (e.g. `gpt-4o-mini`) precede shorter ones (`gpt-4o`).
 */
const CLOUD_RATE_TABLE: Partial<Record<ProviderId, readonly CloudRateEntry[]>> = {
  openai: [
    ['gpt-4o-mini', { inputPerMillion: 0.15, outputPerMillion: 0.6 }],
    ['gpt-4o', { inputPerMillion: 2.5, outputPerMillion: 10.0 }],
    ['gpt-4.1-mini', { inputPerMillion: 0.4, outputPerMillion: 1.6 }],
    ['gpt-4.1-nano', { inputPerMillion: 0.1, outputPerMillion: 0.4 }],
    ['gpt-4.1', { inputPerMillion: 2.0, outputPerMillion: 8.0 }],
    ['gpt-4-turbo', { inputPerMillion: 10.0, outputPerMillion: 30.0 }],
    ['o1-mini', { inputPerMillion: 1.1, outputPerMillion: 4.4 }],
    ['o1', { inputPerMillion: 15.0, outputPerMillion: 60.0 }],
    ['o3-mini', { inputPerMillion: 1.1, outputPerMillion: 4.4 }],
    ['o3', { inputPerMillion: 2.0, outputPerMillion: 8.0 }],
    ['o4-mini', { inputPerMillion: 1.1, outputPerMillion: 4.4 }],
  ],
  anthropic: [
    ['claude-3-5-sonnet', { inputPerMillion: 3.0, outputPerMillion: 15.0 }],
    ['claude-3.5-sonnet', { inputPerMillion: 3.0, outputPerMillion: 15.0 }],
    ['claude-3-7-sonnet', { inputPerMillion: 3.0, outputPerMillion: 15.0 }],
    ['claude-sonnet-4', { inputPerMillion: 3.0, outputPerMillion: 15.0 }],
    ['claude-3-5-haiku', { inputPerMillion: 0.8, outputPerMillion: 4.0 }],
    ['claude-3.5-haiku', { inputPerMillion: 0.8, outputPerMillion: 4.0 }],
    ['claude-haiku-4', { inputPerMillion: 0.8, outputPerMillion: 4.0 }],
    ['claude-3-haiku', { inputPerMillion: 0.25, outputPerMillion: 1.25 }],
    ['claude-3-opus', { inputPerMillion: 15.0, outputPerMillion: 75.0 }],
    ['claude-opus-4', { inputPerMillion: 15.0, outputPerMillion: 75.0 }],
  ],
  gemini: [
    ['gemini-2.5-flash-lite', { inputPerMillion: 0.1, outputPerMillion: 0.4 }],
    ['gemini-2.5-flash', { inputPerMillion: 0.3, outputPerMillion: 2.5 }],
    ['gemini-2.5-pro', { inputPerMillion: 1.25, outputPerMillion: 10.0 }],
    ['gemini-2.0-flash', { inputPerMillion: 0.1, outputPerMillion: 0.4 }],
    ['gemini-1.5-flash', { inputPerMillion: 0.075, outputPerMillion: 0.3 }],
    ['gemini-1.5-pro', { inputPerMillion: 1.25, outputPerMillion: 5.0 }],
  ],
};

const DEFAULT_CONTEXT_WINDOWS: Record<ProviderId, number> = {
  openai: 128_000,
  openrouter: 128_000,
  custom: 128_000,
  anthropic: 200_000,
  gemini: 1_000_000,
  ollama: 32_768,
  lmstudio: 32_768,
  llamacpp: 32_768,
};

function sanitizeTokenCount(tokens: number): number {
  return Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}

/**
 * Estimates USD cost for a single turn from token counts and known cloud rates.
 * Returns `0` for all local providers and unrecognized custom/openrouter models.
 */
export function estimateCostUsd(
  provider: ProviderId,
  modelId: string,
  inputTokens: number,
  outputTokens: number
): number {
  const entries = CLOUD_RATE_TABLE[provider];
  if (!entries) {
    return 0;
  }

  const normalizedId = modelId.trim().toLowerCase();
  const match = entries.find(([prefix]) => normalizedId.startsWith(prefix));
  if (!match) {
    return 0;
  }

  const rates = match[1];
  const safeInput = sanitizeTokenCount(inputTokens);
  const safeOutput = sanitizeTokenCount(outputTokens);
  return (
    (safeInput / 1_000_000) * rates.inputPerMillion +
    (safeOutput / 1_000_000) * rates.outputPerMillion
  );
}

/**
 * Returns the default context window size (in tokens) for a provider/model pair.
 */
export function getModelContextWindow(
  provider: ProviderId,
  modelId: string
): number {
  void modelId;
  return DEFAULT_CONTEXT_WINDOWS[provider];
}
