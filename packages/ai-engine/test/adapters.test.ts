import { describe, expect, it } from 'vitest';
import { LOCAL_PROVIDER_DEFAULTS } from '@ide/ai-protocol';
import {
  createAdapter,
  discoverLocalProviders,
  estimateCostUsd,
  getModelContextWindow,
  redactSecrets,
  type StreamChunk,
} from '../src/providers/index.js';

function createChunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function collectChunks(
  iterable: AsyncIterable<StreamChunk>
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

describe('redactSecrets', () => {
  it('redacts explicit secrets and common key patterns', () => {
    const input =
      'Failed auth with my$pecial.key+1, sk-proj-abc123456789, AIzaSyDummyKey123456, Bearer tok_999, https://host/v1?key=secret_val';
    const redacted = redactSecrets(input, ['my$pecial.key+1', '']);

    expect(redacted).not.toContain('my$pecial.key+1');
    expect(redacted).not.toContain('sk-proj-abc123456789');
    expect(redacted).not.toContain('AIzaSyDummyKey123456');
    expect(redacted).not.toContain('tok_999');
    expect(redacted).not.toContain('secret_val');
    expect(redacted).toContain('[REDACTED]');
  });
});

describe('OpenAI-compatible adapters', () => {
  it('streams chunked SSE frames split across buffer boundaries and emits text + usage', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fetchFn: typeof fetch = async (input, init) => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedInit = init;

      const sseBody = createChunkedStream([
        'data: {"choices":[{"delta":{"con',
        'tent":"Hi"}}]}\n\ndata: {"choices":[{"delta":{"content":" there"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5}}\n\n',
        'data: [DONE]\n\n',
      ]);

      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const adapter = createAdapter('openai', fetchFn);
    const chunks = await collectChunks(
      adapter.streamChat({
        modelId: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Hello' },
        ],
        auth: { apiKey: 'sk-test-1234567890' },
      })
    );

    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(capturedInit?.method).toBe('POST');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test-1234567890');
    const sentBody = JSON.parse(String(capturedInit?.body));
    expect(sentBody).toMatchObject({
      model: 'gpt-4o-mini',
      stream: true,
      stream_options: { include_usage: true },
    });

    expect(chunks).toEqual([
      { textDelta: 'Hi' },
      { textDelta: ' there' },
      { usage: { inputTokens: 12, outputTokens: 5 } },
    ]);
  });

  it('routes openrouter, custom, lmstudio, and llamacpp to expected endpoints', async () => {
    const requested: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requested.push({ url, body });

      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'test-model' }] }),
          { status: 200 }
        );
      }

      return new Response(
        createChunkedStream([
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        ]),
        { status: 200 }
      );
    };

    const openrouter = createAdapter('openrouter', fetchFn);
    const orConn = await openrouter.testConnection({ apiKey: 'sk-or-1234567890' });
    expect(orConn.ok).toBe(true);
    expect(orConn.models[0]).toMatchObject({
      id: 'test-model',
      provider: 'openrouter',
      isLocal: false,
    });

    const custom = createAdapter('custom', fetchFn);
    const missingBase = await custom.testConnection({});
    expect(missingBase.ok).toBe(false);
    expect(missingBase.error).toBeTruthy();

    await collectChunks(
      custom.streamChat({
        modelId: 'my-model',
        messages: [{ role: 'user', content: 'ping' }],
        auth: { baseUrl: 'https://proxy.example.com/v1/', apiKey: 'custom-key' },
      })
    );

    const lmstudio = createAdapter('lmstudio', fetchFn);
    await collectChunks(
      lmstudio.streamChat({
        modelId: 'local-qwen',
        messages: [{ role: 'user', content: 'ping' }],
        auth: {},
      })
    );

    const llamacpp = createAdapter('llamacpp', fetchFn);
    const llamaConn = await llamacpp.testConnection({});
    expect(llamaConn.ok).toBe(true);
    expect(llamaConn.models[0]?.isLocal).toBe(true);

    expect(requested.map((r) => r.url)).toEqual([
      'https://openrouter.ai/api/v1/models',
      'https://proxy.example.com/v1/chat/completions',
      `${LOCAL_PROVIDER_DEFAULTS.lmstudio}/v1/chat/completions`,
      `${LOCAL_PROVIDER_DEFAULTS.llamacpp}/v1/models`,
    ]);
    // Local providers should not send OpenAI cloud stream_options
    expect(requested[2]?.body?.stream_options).toBeUndefined();
  });
});

describe('Anthropic adapter', () => {
  it('sends top-level system field and required headers, and parses SSE text and usage', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fetchFn: typeof fetch = async (input, init) => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedInit = init;

      if (capturedUrl.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'claude-3-5-sonnet-20241022', display_name: 'Claude 3.5 Sonnet' }],
          }),
          { status: 200 }
        );
      }

      const sseBody = createChunkedStream([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":21,"output_tokens":1}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);

      return new Response(sseBody, { status: 200 });
    };

    const adapter = createAdapter('anthropic', fetchFn);
    const conn = await adapter.testConnection({ apiKey: 'sk-ant-secret-123456' });
    expect(conn.ok).toBe(true);
    expect(conn.models[0]).toMatchObject({
      id: 'claude-3-5-sonnet-20241022',
      provider: 'anthropic',
      displayName: 'Claude 3.5 Sonnet',
      isLocal: false,
    });

    const chunks = await collectChunks(
      adapter.streamChat({
        modelId: 'claude-3-5-sonnet-20241022',
        messages: [
          { role: 'system', content: 'Rule 1' },
          { role: 'user', content: 'Hi' },
        ],
        auth: { apiKey: 'sk-ant-secret-123456' },
      })
    );

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('x-api-key')).toBe('sk-ant-secret-123456');
    expect(headers.get('anthropic-version')).toBe('2023-06-01');

    const sentBody = JSON.parse(String(capturedInit?.body));
    expect(sentBody.system).toBe('Rule 1');
    expect(sentBody.messages).toEqual([{ role: 'user', content: 'Hi' }]);
    expect(sentBody.stream).toBe(true);

    expect(chunks).toEqual([
      { textDelta: 'Hello' },
      { textDelta: ' world' },
      { usage: { inputTokens: 21, outputTokens: 9 } },
    ]);
  });
});

describe('Gemini adapter', () => {
  it('passes API key via x-goog-api-key header (never URL) and parses SSE text + usageMetadata', async () => {
    const requestedUrls: string[] = [];
    let streamHeaders: Headers | undefined;
    let streamBody: Record<string, unknown> | undefined;
    const apiKey = 'AIzaSyTestSecretKey987654';

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);

      if (url.endsWith('/v1beta/models')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                inputTokenLimit: 1000000,
              },
            ],
          }),
          { status: 200 }
        );
      }

      streamHeaders = new Headers(init?.headers);
      streamBody = JSON.parse(String(init?.body));

      const sseBody = createChunkedStream([
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"stream"}]}}],"usageMetadata":{"promptTokenCount":15,"candidatesTokenCount":7}}\n\n',
      ]);

      return new Response(sseBody, { status: 200 });
    };

    const adapter = createAdapter('gemini', fetchFn);
    const conn = await adapter.testConnection({ apiKey });
    expect(conn.ok).toBe(true);
    expect(conn.models[0]).toMatchObject({
      id: 'gemini-2.5-flash',
      provider: 'gemini',
      displayName: 'Gemini 2.5 Flash',
      contextWindow: 1000000,
      isLocal: false,
    });

    const chunks = await collectChunks(
      adapter.streamChat({
        modelId: 'gemini-2.5-flash',
        messages: [
          { role: 'system', content: 'Be accurate' },
          { role: 'user', content: 'Say hi' },
          { role: 'assistant', content: 'Hi' },
        ],
        auth: { apiKey },
      })
    );

    expect(requestedUrls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    ]);
    for (const url of requestedUrls) {
      expect(url).not.toContain(apiKey);
      expect(url).not.toContain('key=');
    }

    expect(streamHeaders?.get('x-goog-api-key')).toBe(apiKey);
    expect(streamBody?.systemInstruction).toEqual({
      parts: [{ text: 'Be accurate' }],
    });
    expect(streamBody?.contents).toEqual([
      { role: 'user', parts: [{ text: 'Say hi' }] },
      { role: 'model', parts: [{ text: 'Hi' }] },
    ]);

    expect(chunks).toEqual([
      { textDelta: 'Gemini ' },
      { textDelta: 'stream' },
      { usage: { inputTokens: 15, outputTokens: 7 } },
    ]);
  });
});

describe('Ollama adapter', () => {
  it('parses chunked NDJSON stream and /api/tags discovery', async () => {
    const requestedUrls: string[] = [];

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);

      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }] }),
          { status: 200 }
        );
      }

      const sent = JSON.parse(String(init?.body));
      expect(sent.stream).toBe(true);

      const ndjsonBody = createChunkedStream([
        '{"message":{"content":"Hi"},"done":fa',
        'lse}\n{"message":{"content":"!"},"done":false}\n',
        '{"message":{"content":""},"done":true,"prompt_eval_count":30,"eval_count":10}\n',
      ]);

      return new Response(ndjsonBody, { status: 200 });
    };

    const adapter = createAdapter('ollama', fetchFn);
    const conn = await adapter.testConnection({});
    expect(conn.ok).toBe(true);
    expect(conn.models[0]).toMatchObject({
      id: 'qwen2.5-coder:7b',
      provider: 'ollama',
      isLocal: true,
    });

    const chunks = await collectChunks(
      adapter.streamChat({
        modelId: 'qwen2.5-coder:7b',
        messages: [{ role: 'user', content: 'Hello' }],
        auth: {},
      })
    );

    expect(requestedUrls).toEqual([
      `${LOCAL_PROVIDER_DEFAULTS.ollama}/api/tags`,
      `${LOCAL_PROVIDER_DEFAULTS.ollama}/api/chat`,
    ]);
    expect(chunks).toEqual([
      { textDelta: 'Hi' },
      { textDelta: '!' },
      { usage: { inputTokens: 30, outputTokens: 10 } },
    ]);
  });
});

describe('Secret redaction in adapter errors', () => {
  it('redacts raw API keys from provider error messages', async () => {
    const secret = 'sk-live-super-secret-999';
    const fetchFn: typeof fetch = async () =>
      new Response(`Unauthorized key: ${secret}`, { status: 401 });
    const adapter = createAdapter('openai', fetchFn);
    const res = await adapter.testConnection({ apiKey: secret });
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain(secret);
    expect(res.error).toContain('[REDACTED]');
  });

  it('redacts raw API keys from streamChat HTTP and network errors across cloud adapters', async () => {
    const secret = 'custom-raw-secret-token-xyz';

    for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
      const httpErrorFetch: typeof fetch = async () =>
        new Response(`Upstream rejected ${secret}`, { status: 403 });
      const adapter1 = createAdapter(provider, httpErrorFetch);

      await expect(
        collectChunks(
          adapter1.streamChat({
            modelId: 'test-model',
            messages: [{ role: 'user', content: 'hi' }],
            auth: { apiKey: secret },
          })
        )
      ).rejects.toThrow(/\[REDACTED\]/);

      try {
        await collectChunks(
          adapter1.streamChat({
            modelId: 'test-model',
            messages: [{ role: 'user', content: 'hi' }],
            auth: { apiKey: secret },
          })
        );
      } catch (err) {
        expect((err as Error).message).not.toContain(secret);
      }

      const thrownErrorFetch: typeof fetch = async () => {
        throw new Error(`Network failure using ${secret}`);
      };
      const adapter2 = createAdapter(provider, thrownErrorFetch);

      try {
        await collectChunks(
          adapter2.streamChat({
            modelId: 'test-model',
            messages: [{ role: 'user', content: 'hi' }],
            auth: { apiKey: secret },
          })
        );
        expect.unreachable('Expected streamChat to throw');
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain(secret);
        expect(msg).toContain('[REDACTED]');
      }
    }
  });
});

describe('providers barrel exports', () => {
  it('re-exports discovery and pricing helpers', () => {
    expect(typeof discoverLocalProviders).toBe('function');
    expect(typeof estimateCostUsd).toBe('function');
    expect(typeof getModelContextWindow).toBe('function');
  });
});
