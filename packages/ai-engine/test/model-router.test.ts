import { describe, expect, it, vi } from 'vitest';
import type {
  LocalProviderStatus,
  ModelDescriptor,
  ProviderId,
} from '@ide/ai-protocol';
import type {
  AdapterAuth,
  ProviderAdapter,
  TestConnectionResult,
} from '../src/providers/index.js';
import { ModelRouter } from '../src/router/model-router.js';

function createStubAdapter(
  provider: ProviderId,
  onTestConnection?: (auth: AdapterAuth) => Promise<TestConnectionResult>
): ProviderAdapter {
  return {
    provider,
    async testConnection(auth: AdapterAuth): Promise<TestConnectionResult> {
      if (onTestConnection) {
        return onTestConnection(auth);
      }
      return { ok: true, models: [] };
    },
    async *streamChat() {
      yield { textDelta: '' };
    },
  };
}

describe('ModelRouter', () => {
  describe('routing and role resolution', () => {
    it('falls back to default slot when a task-specific role is null', () => {
      const adapters = new Map<ProviderId, ProviderAdapter>();
      const router = new ModelRouter({
        adapterFactory: (provider) => {
          const adapter = createStubAdapter(provider);
          adapters.set(provider, adapter);
          return adapter;
        },
      });

      router.setCredentials('openai', 'sk-openai-test-1234567890');
      router.setRouting({
        default: { provider: 'openai', modelId: 'gpt-4o' },
      });

      for (const role of ['default', 'tab', 'inline', 'agent', 'embeddings'] as const) {
        const resolved = router.resolveModelForRole(role);
        expect(resolved.provider).toBe('openai');
        expect(resolved.modelId).toBe('gpt-4o');
        expect(resolved.adapter).toBe(adapters.get('openai'));
        expect(resolved.auth).toEqual({ apiKey: 'sk-openai-test-1234567890' });
      }
    });

    it('uses role-specific override when configured (ollama for tab, anthropic for agent)', () => {
      const router = new ModelRouter({
        adapterFactory: (provider) => createStubAdapter(provider),
      });

      router.setCredentials('openai', 'sk-openai-default-12345');
      router.setCredentials('anthropic', 'sk-ant-agent-12345');
      router.setCredentials('ollama', null, 'http://127.0.0.1:11434');

      router.setRouting({
        default: { provider: 'openai', modelId: 'gpt-4o-mini' },
        tab: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
        agent: { provider: 'anthropic', modelId: 'claude-sonnet-4-20250514' },
      });

      const tabResolved = router.resolveModelForRole('tab');
      expect(tabResolved.provider).toBe('ollama');
      expect(tabResolved.modelId).toBe('qwen2.5-coder:7b');
      expect(tabResolved.auth).toEqual({ baseUrl: 'http://127.0.0.1:11434' });

      const agentResolved = router.resolveModelForRole('agent');
      expect(agentResolved.provider).toBe('anthropic');
      expect(agentResolved.modelId).toBe('claude-sonnet-4-20250514');
      expect(agentResolved.auth).toEqual({ apiKey: 'sk-ant-agent-12345' });

      const inlineResolved = router.resolveModelForRole('inline');
      expect(inlineResolved.provider).toBe('openai');
      expect(inlineResolved.modelId).toBe('gpt-4o-mini');
    });

    it('throws an actionable error when neither requested role nor default is configured', () => {
      const router = new ModelRouter({
        adapterFactory: (provider) => createStubAdapter(provider),
      });

      expect(() => router.resolveModelForRole('agent')).toThrow(
        "No model configured for role 'agent' or default"
      );
      expect(() => router.resolveModelForRole('default')).toThrow(
        "No model configured for role 'default' or default"
      );

      router.setRouting({
        tab: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
      });

      expect(router.resolveModelForRole('tab').modelId).toBe('qwen2.5-coder:7b');
      expect(() => router.resolveModelForRole('inline')).toThrow(
        "No model configured for role 'inline' or default"
      );
    });

    it('returns defensive copies from getRouting and setRouting', () => {
      const router = new ModelRouter();
      const initial = router.getRouting();
      expect(initial).toEqual({
        default: null,
        tab: null,
        inline: null,
        agent: null,
        embeddings: null,
      });

      const updated = router.setRouting({
        default: { provider: 'openai', modelId: 'gpt-4o' },
      });
      updated.default = null;

      expect(router.getRouting().default).toEqual({
        provider: 'openai',
        modelId: 'gpt-4o',
      });

      const cleared = router.setRouting({ default: null });
      expect(cleared.default).toBeNull();
    });
  });

  describe('credential security and exportSafeConfig', () => {
    it('never exposes in-memory API keys in exportSafeConfig() or JSON.stringify(router)', () => {
      const secretOpenAI = 'sk-super-secret-openai-key-99999';
      const secretAnthropic = 'sk-ant-super-secret-key-88888';

      const router = new ModelRouter({
        adapterFactory: (provider) => createStubAdapter(provider),
      });

      router.setCredentials('openai', secretOpenAI, 'https://api.openai.com/v1');
      router.setCredentials('anthropic', secretAnthropic);
      router.setRouting({
        default: { provider: 'openai', modelId: 'gpt-4o' },
        agent: { provider: 'anthropic', modelId: 'claude-sonnet-4-20250514' },
      });

      const safe = router.exportSafeConfig();
      const safeJson = JSON.stringify(safe);
      const routerJson = JSON.stringify(router);

      expect(safeJson).not.toContain(secretOpenAI);
      expect(safeJson).not.toContain(secretAnthropic);
      expect(routerJson).not.toContain(secretOpenAI);
      expect(routerJson).not.toContain(secretAnthropic);
      expect(Object.values(router).join(' ')).not.toContain(secretOpenAI);

      expect(safe).toEqual({
        providers: [
          {
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            enabled: true,
          },
          {
            provider: 'anthropic',
            enabled: true,
          },
        ],
        routing: {
          default: { provider: 'openai', modelId: 'gpt-4o' },
          tab: null,
          inline: null,
          agent: { provider: 'anthropic', modelId: 'claude-sonnet-4-20250514' },
          embeddings: null,
        },
      });

      // Mutating exported config does not mutate internal state
      safe.providers[0].enabled = false;
      safe.routing.default = null;
      expect(router.exportSafeConfig().providers[0].enabled).toBe(true);
      expect(router.exportSafeConfig().routing.default).toEqual({
        provider: 'openai',
        modelId: 'gpt-4o',
      });
    });

    it('clears stored API key cleanly when setCredentials(provider, null) is called', async () => {
      const cloudModels: ModelDescriptor[] = [
        {
          id: 'gpt-4o',
          provider: 'openai',
          displayName: 'gpt-4o',
          contextWindow: 128000,
          isLocal: false,
        },
      ];

      const router = new ModelRouter({
        adapterFactory: (provider) =>
          createStubAdapter(provider, async () => ({
            ok: true,
            models: cloudModels,
          })),
        discoverLocalFn: async () => ({ models: [], statuses: [] }),
      });

      router.setCredentials('openai', 'sk-temp-key-123456');
      router.setRouting({
        default: { provider: 'openai', modelId: 'gpt-4o' },
      });

      await router.testConnection('openai');
      expect((await router.listModels()).models).toHaveLength(1);

      router.setCredentials('openai', null);

      const resolved = router.resolveModelForRole('default');
      expect(resolved.auth.apiKey).toBeUndefined();

      const safe = router.exportSafeConfig();
      expect(safe.providers).toEqual([{ provider: 'openai', enabled: false }]);
      expect((await router.listModels()).models).toEqual([]);
    });
  });

  describe('testConnection and listModels', () => {
    it('caches discovered cloud models into listModels() alongside auto-discovered local models', async () => {
      const openaiModels: ModelDescriptor[] = [
        {
          id: 'gpt-4o',
          provider: 'openai',
          displayName: 'gpt-4o',
          contextWindow: 128000,
          isLocal: false,
        },
        {
          id: 'gpt-4o-mini',
          provider: 'openai',
          displayName: 'gpt-4o-mini',
          contextWindow: 128000,
          isLocal: false,
        },
      ];

      const localModels: ModelDescriptor[] = [
        {
          id: 'qwen2.5-coder:7b',
          provider: 'ollama',
          displayName: 'qwen2.5-coder:7b',
          contextWindow: 32768,
          isLocal: true,
        },
      ];

      const localStatuses: LocalProviderStatus[] = [
        {
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:11435',
          reachable: true,
          modelCount: 1,
        },
        {
          provider: 'lmstudio',
          baseUrl: 'http://127.0.0.1:1234',
          reachable: false,
          modelCount: 0,
          error: 'Connection refused',
        },
        {
          provider: 'llamacpp',
          baseUrl: 'http://127.0.0.1:8080',
          reachable: false,
          modelCount: 0,
          error: 'Connection refused',
        },
      ];

      const testConnectionMock = vi.fn(async (auth: AdapterAuth) => {
        expect(auth).toEqual({ apiKey: 'sk-openai-live-99999' });
        return { ok: true, models: openaiModels };
      });

      const discoverLocalFn = vi.fn(async () => ({
        models: localModels,
        statuses: localStatuses,
      }));

      const router = new ModelRouter({
        adapterFactory: (provider) =>
          createStubAdapter(provider, testConnectionMock),
        discoverLocalFn,
      });

      router.setCredentials('openai', 'sk-openai-live-99999');
      router.setCredentials('ollama', null, 'http://127.0.0.1:11435');

      const connResult = await router.testConnection('openai');
      expect(connResult).toEqual({ ok: true, models: openaiModels });
      expect(testConnectionMock).toHaveBeenCalledTimes(1);

      const listResult = await router.listModels();
      expect(discoverLocalFn).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoints: { ollama: 'http://127.0.0.1:11435' },
        })
      );
      expect(listResult.models).toEqual([...openaiModels, ...localModels]);
      expect(listResult.localStatuses).toEqual(localStatuses);
    });

    it('redacts secrets if adapter.testConnection throws and clears stale cached models on failure', async () => {
      const secret = 'sk-secret-leak-test-77777';
      let shouldFail = false;

      const router = new ModelRouter({
        adapterFactory: (provider) =>
          createStubAdapter(provider, async () => {
            if (shouldFail) {
              throw new Error(`Auth failed for key ${secret}`);
            }
            return {
              ok: true,
              models: [
                {
                  id: 'gpt-4o',
                  provider: 'openai',
                  displayName: 'gpt-4o',
                  isLocal: false,
                },
              ],
            };
          }),
        discoverLocalFn: async () => ({ models: [], statuses: [] }),
      });

      router.setCredentials('openai', secret);
      const first = await router.testConnection('openai');
      expect(first.ok).toBe(true);
      expect((await router.listModels()).models).toHaveLength(1);

      shouldFail = true;
      const second = await router.testConnection('openai');
      expect(second.ok).toBe(false);
      expect(second.models).toEqual([]);
      expect(second.error).toBeDefined();
      expect(second.error).not.toContain(secret);
      expect(second.error).toContain('[REDACTED]');
      expect((await router.listModels()).models).toEqual([]);
    });
  });
});
