import { z } from 'zod';
import {
  LocalProviderStatus,
  ModelDescriptor,
  ProviderIdSchema,
  RoutingConfig,
  RoutingConfigSchema,
  TaskRoleSchema,
} from './providers.js';
import { TurnTelemetry, TurnTelemetrySchema } from './telemetry.js';

export const RpcIdSchema = z.union([z.string(), z.number()]);
export type RpcId = z.infer<typeof RpcIdSchema>;

export const AskRequestSchema = z.object({
  requestId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  prompt: z.string(),
  fileMentions: z.array(z.string()),
  role: TaskRoleSchema.optional(),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

const LocalEndpointsSchema = z.object({
  ollama: z.string().min(1).optional(),
  lmstudio: z.string().min(1).optional(),
  llamacpp: z.string().min(1).optional(),
});

export const RpcRequestSchema = z.discriminatedUnion('method', [
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('health.ping'),
    params: z.object({}),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('providers.setCredentials'),
    params: z.object({
      provider: ProviderIdSchema,
      apiKey: z.string().nullable(),
      baseUrl: z.string().min(1).optional(),
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('providers.testConnection'),
    params: z.object({
      provider: ProviderIdSchema,
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('providers.discoverLocal'),
    params: z.object({
      endpoints: LocalEndpointsSchema.optional(),
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('models.list'),
    params: z.object({}),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('routing.setConfig'),
    params: z.object({
      config: RoutingConfigSchema.partial(),
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('routing.getConfig'),
    params: z.object({}),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('chat.ask'),
    params: AskRequestSchema,
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: RpcIdSchema,
    method: z.literal('chat.cancel'),
    params: z.object({
      requestId: z.string().min(1),
    }),
  }),
]);

export type RpcRequest = z.infer<typeof RpcRequestSchema>;
export type RpcMethod = RpcRequest['method'];
export type RpcParams<M extends RpcMethod> = Extract<RpcRequest, { method: M }>['params'];

export interface RpcResultMap {
  'health.ping': { ok: boolean; uptimeMs?: number };
  'providers.setCredentials': { ok: boolean };
  'providers.testConnection': {
    ok: boolean;
    models: ModelDescriptor[];
    error?: string;
  };
  'providers.discoverLocal': {
    models: ModelDescriptor[];
    statuses: LocalProviderStatus[];
  };
  'models.list': {
    models: ModelDescriptor[];
    localStatuses: LocalProviderStatus[];
  };
  'routing.setConfig': { config: RoutingConfig };
  'routing.getConfig': { config: RoutingConfig };
  'chat.ask': { requestId: string; telemetry?: TurnTelemetry };
  'chat.cancel': { cancelled: boolean };
}

export type RpcResult<M extends RpcMethod> = RpcResultMap[M];

export const RpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcError = z.infer<typeof RpcErrorSchema>;

export const RpcSuccessResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema.nullable(),
  result: z.unknown().refine((val) => val !== undefined, {
    message: 'JSON-RPC result must not be undefined',
  }),
});

export const RpcErrorResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema.nullable(),
  error: RpcErrorSchema,
});

export const RpcResponseSchema = z.union([
  RpcSuccessResponseSchema,
  RpcErrorResponseSchema,
]);
export type RpcResponse = z.infer<typeof RpcResponseSchema>;

export const RpcNotificationSchema = z.discriminatedUnion('method', [
  z.object({
    jsonrpc: z.literal('2.0'),
    method: z.literal('chat.delta'),
    params: z.object({
      requestId: z.string().min(1),
      textDelta: z.string(),
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    method: z.literal('chat.warning'),
    params: z.object({
      requestId: z.string().min(1),
      message: z.string(),
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    method: z.literal('chat.done'),
    params: z.object({
      requestId: z.string().min(1),
      telemetry: TurnTelemetrySchema,
    }),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    method: z.literal('chat.error'),
    params: z.object({
      requestId: z.string().min(1),
      message: z.string(),
      code: z.number().int().optional(),
    }),
  }),
]);
export type RpcNotification = z.infer<typeof RpcNotificationSchema>;

export function parseRpcRequest(raw: unknown): RpcRequest {
  return RpcRequestSchema.parse(raw);
}
