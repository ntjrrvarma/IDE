import { z } from 'zod';

export const ProviderIdSchema = z.enum([
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'custom',
  'ollama',
  'lmstudio',
  'llamacpp',
]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const LocalProviderIdSchema = z.enum([
  'ollama',
  'lmstudio',
  'llamacpp',
]);
export type LocalProviderId = z.infer<typeof LocalProviderIdSchema>;

export const LOCAL_PROVIDER_DEFAULTS: Record<LocalProviderId, string> = {
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234',
  llamacpp: 'http://127.0.0.1:8080',
};

export const TaskRoleSchema = z.enum([
  'default',
  'tab',
  'inline',
  'agent',
  'embeddings',
]);
export type TaskRole = z.infer<typeof TaskRoleSchema>;

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  provider: ProviderIdSchema,
  displayName: z.string().min(1),
  contextWindow: z.number().int().positive().optional(),
  isLocal: z.boolean(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

export const LocalProviderStatusSchema = z.object({
  provider: LocalProviderIdSchema,
  baseUrl: z.string().min(1),
  reachable: z.boolean(),
  modelCount: z.number().int().nonnegative(),
  error: z.string().optional(),
});
export type LocalProviderStatus = z.infer<typeof LocalProviderStatusSchema>;

/**
 * Persisted provider configuration. Intentionally excludes `apiKey`;
 * Zod strips unknown properties by default so secrets are never retained.
 */
export const ProviderConfigSchema = z.object({
  provider: ProviderIdSchema,
  baseUrl: z.string().min(1).optional(),
  enabled: z.boolean(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const RoutingSlotSchema = z.object({
  provider: ProviderIdSchema,
  modelId: z.string().min(1),
});
export type RoutingSlot = z.infer<typeof RoutingSlotSchema>;

export const RoutingConfigSchema = z.object({
  default: RoutingSlotSchema.nullable(),
  tab: RoutingSlotSchema.nullable(),
  inline: RoutingSlotSchema.nullable(),
  agent: RoutingSlotSchema.nullable(),
  embeddings: RoutingSlotSchema.nullable(),
});
export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;
