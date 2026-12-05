import { z } from 'zod';
import { ProviderIdSchema } from './providers.js';

export const TurnTelemetrySchema = z.object({
  provider: ProviderIdSchema,
  modelId: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  isLocal: z.boolean(),
});
export type TurnTelemetry = z.infer<typeof TurnTelemetrySchema>;
