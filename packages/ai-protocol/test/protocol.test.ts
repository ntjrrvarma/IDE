import { describe, expect, it } from 'vitest';
import {
  LOCAL_PROVIDER_DEFAULTS,
  LocalProviderStatusSchema,
  ProviderConfigSchema,
  RoutingConfigSchema,
  RpcNotificationSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  TurnTelemetrySchema,
  parseRpcRequest,
} from '../src/index.js';

describe('ai-protocol schemas', () => {
  it('validates chat.ask request with file mentions and role', () => {
    const req = parseRpcRequest({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'chat.ask',
      params: {
        requestId: 'stream-1',
        workspaceRoot: 'C:/repo',
        prompt: 'Explain auth',
        fileMentions: ['src/auth.ts'],
      },
    });
    expect(req.method).toBe('chat.ask');
  });

  it('strips or rejects apiKey fields from persisted ProviderConfigSchema', () => {
    const parsed = ProviderConfigSchema.parse({
      provider: 'openai',
      enabled: true,
      apiKey: 'sk-should-not-persist',
    });
    expect('apiKey' in parsed).toBe(false);
  });

  it('validates chat.warning notification alongside delta, done, and error', () => {
    const warning = RpcNotificationSchema.parse({
      jsonrpc: '2.0',
      method: 'chat.warning',
      params: { requestId: 'stream-1', message: 'Skipped binary file' },
    });
    expect(warning.method).toBe('chat.warning');

    const delta = RpcNotificationSchema.parse({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId: 'stream-1', textDelta: 'Hello' },
    });
    expect(delta.method).toBe('chat.delta');

    const done = RpcNotificationSchema.parse({
      jsonrpc: '2.0',
      method: 'chat.done',
      params: {
        requestId: 'stream-1',
        telemetry: {
          provider: 'ollama',
          modelId: 'qwen2.5-coder:7b',
          inputTokens: 12,
          outputTokens: 8,
          contextWindow: 32768,
          estimatedCostUsd: 0,
          latencyMs: 42,
          isLocal: true,
        },
      },
    });
    expect(done.method).toBe('chat.done');

    const err = RpcNotificationSchema.parse({
      jsonrpc: '2.0',
      method: 'chat.error',
      params: { requestId: 'stream-1', message: 'Stream aborted' },
    });
    expect(err.method).toBe('chat.error');
  });

  it('validates LocalProviderStatusSchema and LOCAL_PROVIDER_DEFAULTS', () => {
    expect(LOCAL_PROVIDER_DEFAULTS).toEqual({
      ollama: 'http://127.0.0.1:11434',
      lmstudio: 'http://127.0.0.1:1234',
      llamacpp: 'http://127.0.0.1:8080',
    });

    const status = LocalProviderStatusSchema.parse({
      provider: 'ollama',
      baseUrl: LOCAL_PROVIDER_DEFAULTS.ollama,
      reachable: true,
      modelCount: 2,
    });
    expect(status.reachable).toBe(true);
    expect(() =>
      LocalProviderStatusSchema.parse({
        provider: 'openai',
        baseUrl: 'https://api.openai.com',
        reachable: true,
        modelCount: 1,
      })
    ).toThrow();
  });

  it('validates RoutingConfigSchema and all RPC request/response methods', () => {
    const routing = RoutingConfigSchema.parse({
      default: { provider: 'openai', modelId: 'gpt-4o' },
      tab: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
      inline: null,
      agent: null,
      embeddings: null,
    });
    expect(routing.tab?.provider).toBe('ollama');

    expect(
      parseRpcRequest({ jsonrpc: '2.0', id: 1, method: 'health.ping', params: {} }).method
    ).toBe('health.ping');
    expect(
      parseRpcRequest({
        jsonrpc: '2.0',
        id: '2',
        method: 'providers.setCredentials',
        params: { provider: 'openai', apiKey: 'sk-123' },
      }).method
    ).toBe('providers.setCredentials');
    expect(
      parseRpcRequest({
        jsonrpc: '2.0',
        id: '3',
        method: 'providers.testConnection',
        params: { provider: 'openai' },
      }).method
    ).toBe('providers.testConnection');
    expect(
      parseRpcRequest({
        jsonrpc: '2.0',
        id: '4',
        method: 'providers.discoverLocal',
        params: {},
      }).method
    ).toBe('providers.discoverLocal');
    expect(
      parseRpcRequest({ jsonrpc: '2.0', id: '5', method: 'models.list', params: {} }).method
    ).toBe('models.list');
    expect(
      parseRpcRequest({
        jsonrpc: '2.0',
        id: '6',
        method: 'routing.setConfig',
        params: { config: { tab: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' } } },
      }).method
    ).toBe('routing.setConfig');
    expect(
      parseRpcRequest({ jsonrpc: '2.0', id: '7', method: 'routing.getConfig', params: {} }).method
    ).toBe('routing.getConfig');
    expect(
      parseRpcRequest({
        jsonrpc: '2.0',
        id: '8',
        method: 'chat.cancel',
        params: { requestId: 'stream-1' },
      }).method
    ).toBe('chat.cancel');

    const okResp = RpcResponseSchema.parse({
      jsonrpc: '2.0',
      id: '1',
      result: { ok: true },
    });
    expect('result' in okResp).toBe(true);

    const errResp = RpcResponseSchema.parse({
      jsonrpc: '2.0',
      id: '1',
      error: { code: -32601, message: 'Method not found' },
    });
    expect('error' in errResp).toBe(true);
  });

  it('rejects unknown RPC methods and malformed telemetry', () => {
    expect(() =>
      RpcRequestSchema.parse({ jsonrpc: '2.0', id: '1', method: 'evil.exec', params: {} })
    ).toThrow();
    expect(() =>
      TurnTelemetrySchema.parse({
        provider: 'ollama',
        modelId: 'qwen2.5-coder:7b',
        inputTokens: -1,
        outputTokens: 10,
        contextWindow: 32768,
        estimatedCostUsd: 0,
        latencyMs: 50,
        isLocal: true,
      })
    ).toThrow();
  });
});
