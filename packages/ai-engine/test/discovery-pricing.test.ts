import { describe, expect, it } from 'vitest';
import { LOCAL_PROVIDER_DEFAULTS } from '@ide/ai-protocol';
import { discoverLocalProviders } from '../src/providers/discovery.js';
import {
  estimateCostUsd,
  getModelContextWindow,
} from '../src/providers/pricing.js';

describe('discoverLocalProviders', () => {
  it('discovers Ollama, LM Studio, and llama.cpp concurrently with isLocal: true', async () => {
    const requestedUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);

      if (url === `${LOCAL_PROVIDER_DEFAULTS.ollama}/api/tags`) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'qwen2.5-coder:7b' },
              { name: 'llama3.2:3b' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === `${LOCAL_PROVIDER_DEFAULTS.lmstudio}/v1/models`) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'lmstudio-community/Qwen2.5-Coder-7B-GGUF' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === `${LOCAL_PROVIDER_DEFAULTS.llamacpp}/v1/models`) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'deepseek-r1-distill-qwen-7b' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const result = await discoverLocalProviders({ fetchFn: fetchMock });

    expect(requestedUrls).toHaveLength(3);
    expect(requestedUrls).toEqual(
      expect.arrayContaining([
        `${LOCAL_PROVIDER_DEFAULTS.ollama}/api/tags`,
        `${LOCAL_PROVIDER_DEFAULTS.lmstudio}/v1/models`,
        `${LOCAL_PROVIDER_DEFAULTS.llamacpp}/v1/models`,
      ])
    );

    expect(result.models).toEqual([
      {
        id: 'qwen2.5-coder:7b',
        provider: 'ollama',
        displayName: 'qwen2.5-coder:7b',
        contextWindow: 32768,
        isLocal: true,
      },
      {
        id: 'llama3.2:3b',
        provider: 'ollama',
        displayName: 'llama3.2:3b',
        contextWindow: 32768,
        isLocal: true,
      },
      {
        id: 'lmstudio-community/Qwen2.5-Coder-7B-GGUF',
        provider: 'lmstudio',
        displayName: 'lmstudio-community/Qwen2.5-Coder-7B-GGUF',
        contextWindow: 32768,
        isLocal: true,
      },
      {
        id: 'deepseek-r1-distill-qwen-7b',
        provider: 'llamacpp',
        displayName: 'deepseek-r1-distill-qwen-7b',
        contextWindow: 32768,
        isLocal: true,
      },
    ]);

    expect(result.statuses).toEqual([
      {
        provider: 'ollama',
        baseUrl: LOCAL_PROVIDER_DEFAULTS.ollama,
        reachable: true,
        modelCount: 2,
      },
      {
        provider: 'lmstudio',
        baseUrl: LOCAL_PROVIDER_DEFAULTS.lmstudio,
        reachable: true,
        modelCount: 1,
      },
      {
        provider: 'llamacpp',
        baseUrl: LOCAL_PROVIDER_DEFAULTS.llamacpp,
        reachable: true,
        modelCount: 1,
      },
    ]);
  });

  it('isolates connection refused, timeout, and malformed JSON while returning healthy providers', async () => {
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();

      // Ollama: connection refused
      if (url.endsWith('/api/tags')) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
      }

      // LM Studio: hangs past timeoutMs (respects AbortSignal)
      if (url.startsWith('http://127.0.0.1:1234')) {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')),
            { once: true }
          );
        });
      }

      // llama.cpp: malformed JSON
      if (url.startsWith('http://127.0.0.1:8080')) {
        return new Response('{not valid json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      throw new Error(`Unexpected URL: ${url}`);
    };

    const failedAll = await discoverLocalProviders({
      timeoutMs: 30,
      fetchFn: fetchMock,
    });

    expect(failedAll.models).toEqual([]);
    expect(failedAll.statuses).toHaveLength(3);
    expect(failedAll.statuses[0]).toMatchObject({
      provider: 'ollama',
      reachable: false,
      modelCount: 0,
    });
    expect(failedAll.statuses[0]?.error).toContain('ECONNREFUSED');

    expect(failedAll.statuses[1]).toMatchObject({
      provider: 'lmstudio',
      reachable: false,
      modelCount: 0,
    });
    expect(failedAll.statuses[1]?.error).toBeTruthy();

    expect(failedAll.statuses[2]).toMatchObject({
      provider: 'llamacpp',
      reachable: false,
      modelCount: 0,
    });
    expect(failedAll.statuses[2]?.error).toBeTruthy();

    // Now make Ollama healthy while LM Studio times out and llama.cpp returns HTTP 500
    const partialFetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'codellama:7b' }] }),
          { status: 200 }
        );
      }
      if (url.startsWith('http://127.0.0.1:1234')) {
        return await new Promise<Response>(() => {
          // Intentionally ignore signal to verify timeout race also holds
          void init;
        });
      }
      return new Response('Internal Server Error', { status: 500 });
    };

    const partial = await discoverLocalProviders({
      endpoints: { ollama: 'http://127.0.0.1:11434/' },
      timeoutMs: 30,
      fetchFn: partialFetchMock,
    });

    expect(partial.models).toEqual([
      {
        id: 'codellama:7b',
        provider: 'ollama',
        displayName: 'codellama:7b',
        contextWindow: 32768,
        isLocal: true,
      },
    ]);
    expect(partial.statuses[0]).toEqual({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      reachable: true,
      modelCount: 1,
    });
    expect(partial.statuses[1]?.reachable).toBe(false);
    expect(partial.statuses[2]).toMatchObject({
      provider: 'llamacpp',
      reachable: false,
      modelCount: 0,
    });
    expect(partial.statuses[2]?.error).toContain('500');
  });

  it('rejects unexpected JSON structure per provider without failing others', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ wrongField: [] }), { status: 200 });
      }
      if (url.startsWith('http://127.0.0.1:1234')) {
        return new Response(JSON.stringify({ data: [{ id: 'mistral-7b' }] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };

    const result = await discoverLocalProviders({ fetchFn: fetchMock });

    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.id).toBe('mistral-7b');
    expect(result.statuses[0]).toMatchObject({
      provider: 'ollama',
      reachable: false,
      modelCount: 0,
    });
    expect(result.statuses[1]).toMatchObject({
      provider: 'lmstudio',
      reachable: true,
      modelCount: 1,
    });
    expect(result.statuses[2]).toMatchObject({
      provider: 'llamacpp',
      reachable: true,
      modelCount: 0,
    });
  });

  it('strips trailing /v1 from custom lmstudio and llamacpp endpoints so /v1/models is not doubled', async () => {
    const requestedUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);

      if (url === 'http://127.0.0.1:11434/api/tags') {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (url === 'http://127.0.0.1:1234/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'lmstudio-model' }] }),
          { status: 200 }
        );
      }
      if (url === 'http://127.0.0.1:8080/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'llamacpp-model' }] }),
          { status: 200 }
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const result = await discoverLocalProviders({
      endpoints: {
        ollama: 'http://127.0.0.1:11434/',
        lmstudio: 'http://127.0.0.1:1234/v1',
        llamacpp: 'http://127.0.0.1:8080/v1/',
      },
      fetchFn: fetchMock,
    });

    expect(requestedUrls).toEqual(
      expect.arrayContaining([
        'http://127.0.0.1:11434/api/tags',
        'http://127.0.0.1:1234/v1/models',
        'http://127.0.0.1:8080/v1/models',
      ])
    );
    expect(requestedUrls.some((url) => url.includes('/v1/v1/'))).toBe(false);
    expect(result.statuses).toEqual([
      {
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        reachable: true,
        modelCount: 0,
      },
      {
        provider: 'lmstudio',
        baseUrl: 'http://127.0.0.1:1234',
        reachable: true,
        modelCount: 1,
      },
      {
        provider: 'llamacpp',
        baseUrl: 'http://127.0.0.1:8080',
        reachable: true,
        modelCount: 1,
      },
    ]);
  });
});

describe('pricing and context window helpers', () => {
  it('returns $0 cost for all local providers', () => {
    expect(estimateCostUsd('ollama', 'qwen2.5-coder:7b', 100_000, 50_000)).toBe(0);
    expect(estimateCostUsd('lmstudio', 'llama-3.1-8b', 100_000, 50_000)).toBe(0);
    expect(estimateCostUsd('llamacpp', 'deepseek-r1', 100_000, 50_000)).toBe(0);
  });

  it('returns positive USD estimates for known cloud models and 0 for unknown custom/openrouter models', () => {
    const openaiMiniCost = estimateCostUsd('openai', 'gpt-4o-mini', 1_000_000, 1_000_000);
    const openaiFullCost = estimateCostUsd('openai', 'gpt-4o', 1_000_000, 1_000_000);
    expect(openaiMiniCost).toBeGreaterThan(0);
    expect(openaiFullCost).toBeGreaterThan(openaiMiniCost);

    const anthropicCost = estimateCostUsd(
      'anthropic',
      'claude-3-5-sonnet-20241022',
      500_000,
      200_000
    );
    expect(anthropicCost).toBeGreaterThan(0);

    const geminiCost = estimateCostUsd('gemini', 'gemini-2.5-flash', 500_000, 200_000);
    expect(geminiCost).toBeGreaterThan(0);

    expect(estimateCostUsd('custom', 'my-private-model', 100_000, 50_000)).toBe(0);
    expect(estimateCostUsd('openrouter', 'unknown/model-x', 100_000, 50_000)).toBe(0);
  });

  it('returns sensible context window defaults per provider', () => {
    expect(getModelContextWindow('openai', 'gpt-4o')).toBe(128_000);
    expect(getModelContextWindow('openrouter', 'meta-llama/llama-3.3-70b')).toBe(128_000);
    expect(getModelContextWindow('custom', 'my-model')).toBe(128_000);
    expect(getModelContextWindow('anthropic', 'claude-3-5-sonnet-20241022')).toBe(200_000);
    expect(getModelContextWindow('gemini', 'gemini-2.5-flash')).toBe(1_000_000);
    expect(getModelContextWindow('ollama', 'qwen2.5-coder:7b')).toBe(32_768);
    expect(getModelContextWindow('lmstudio', 'mistral-7b')).toBe(32_768);
    expect(getModelContextWindow('llamacpp', 'llama-3.1-8b')).toBe(32_768);
  });
});
