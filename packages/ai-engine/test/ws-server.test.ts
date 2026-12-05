import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  RpcNotificationSchema,
  RpcResponseSchema,
  type ProviderId,
  type RpcMethod,
  type RpcNotification,
  type RpcParams,
  type RpcResponse,
  type RpcResult,
} from '@ide/ai-protocol';
import {
  AskHandler,
  ModelRouter,
  createAdapter,
  discoverLocalProviders,
  redactSecrets,
  resolveFileMentions,
  startSidecarServer,
  type SidecarServer,
} from '../src/index.js';
import type {
  AdapterAuth,
  ProviderAdapter,
  StreamChatInput,
  StreamChunk,
} from '../src/providers/index.js';

function connectWs(
  port: number,
  headers: Record<string, string>
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    const cleanup = () => {
      ws.removeAllListeners('open');
      ws.removeAllListeners('unexpected-response');
      ws.removeAllListeners('error');
    };
    ws.once('open', () => {
      cleanup();
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      cleanup();
      ws.on('error', () => {});
      res.resume();
      ws.terminate();
      reject(new Error(`Unexpected HTTP response: ${res.statusCode}`));
    });
    ws.once('error', (err) => {
      cleanup();
      reject(err);
    });
  });
}

class RpcTestClient {
  readonly ws: WebSocket;
  readonly notifications: RpcNotification[] = [];
  readonly #pending = new Map<
    string | number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
    }
  >();
  readonly #notificationWaiters: Array<{
    predicate: (n: RpcNotification) => boolean;
    resolve: (n: RpcNotification) => void;
  }> = [];
  #nextId = 1;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as unknown;

      const notif = RpcNotificationSchema.safeParse(parsed);
      if (notif.success) {
        this.notifications.push(notif.data);
        for (let i = this.#notificationWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = this.#notificationWaiters[i];
          if (waiter.predicate(notif.data)) {
            this.#notificationWaiters.splice(i, 1);
            waiter.resolve(notif.data);
          }
        }
        return;
      }

      const resp = RpcResponseSchema.safeParse(parsed);
      if (resp.success && resp.data.id !== null) {
        const entry = this.#pending.get(resp.data.id);
        if (!entry) {
          return;
        }
        this.#pending.delete(resp.data.id);
        if ('error' in resp.data) {
          entry.reject(
            new Error(
              `RPC ${resp.data.error.code}: ${resp.data.error.message}`
            )
          );
        } else {
          entry.resolve(resp.data.result);
        }
      }
    });
  }

  request<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>
  ): Promise<RpcResult<M>> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, {
        resolve: (value) => resolve(value as RpcResult<M>),
        reject,
      });
      this.ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params,
        })
      );
    });
  }

  sendRaw(payload: string): Promise<RpcResponse> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.ws.off('message', onMsg);
        reject(new Error('Timed out waiting for raw RPC response'));
      }, 2000);

      const onMsg = (data: WebSocket.RawData) => {
        const parsed = RpcResponseSchema.safeParse(
          JSON.parse(data.toString('utf8'))
        );
        if (parsed.success) {
          clearTimeout(timeout);
          this.ws.off('message', onMsg);
          resolve(parsed.data);
        }
      };

      this.ws.on('message', onMsg);
      this.ws.send(payload);
    });
  }

  waitForNotification(
    predicate: (n: RpcNotification) => boolean,
    timeoutMs = 3000
  ): Promise<RpcNotification> {
    const existing = this.notifications.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const idx = this.#notificationWaiters.findIndex(
          (w) => w.resolve === wrappedResolve
        );
        if (idx >= 0) {
          this.#notificationWaiters.splice(idx, 1);
        }
        reject(new Error('Timed out waiting for RPC notification'));
      }, timeoutMs);

      const wrappedResolve = (n: RpcNotification) => {
        clearTimeout(timeout);
        resolve(n);
      };

      this.#notificationWaiters.push({
        predicate,
        resolve: wrappedResolve,
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

describe('startSidecarServer', () => {
  const token = 'a'.repeat(64);
  let server: SidecarServer | undefined;
  let workspaceDir: string;
  let localStubServer: http.Server | undefined;
  let localStubPort = 0;

  beforeEach(async () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ws-server-'));
    fs.writeFileSync(
      path.join(workspaceDir, 'notes.ts'),
      'export const answer = 42;\n',
      'utf8'
    );

    localStubServer = http.createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ name: 'qwen2.5-coder:7b' }],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      localStubServer!.listen(0, '127.0.0.1', () => {
        const addr = localStubServer!.address();
        if (addr && typeof addr === 'object') {
          localStubPort = addr.port;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (localStubServer) {
      await new Promise<void>((resolve) => localStubServer!.close(() => resolve()));
      localStubServer = undefined;
    }
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('exports expected library symbols from src/index.ts without auto-starting CLI', () => {
    expect(typeof startSidecarServer).toBe('function');
    expect(typeof ModelRouter).toBe('function');
    expect(typeof AskHandler).toBe('function');
    expect(typeof resolveFileMentions).toBe('function');
    expect(typeof discoverLocalProviders).toBe('function');
    expect(typeof createAdapter).toBe('function');
    expect(typeof redactSecrets).toBe('function');
  });

  it('rejects unauthenticated and browser-origin upgrade requests before WebSocket upgrade', async () => {
    const router = new ModelRouter();
    const askHandler = new AskHandler(router);
    server = await startSidecarServer({
      sessionToken: token,
      router,
      askHandler,
    });

    expect(server.host).toBe('127.0.0.1');
    expect(server.port).toBeGreaterThan(0);

    await expect(connectWs(server.port, {})).rejects.toThrow(/401/);
    await expect(
      connectWs(server.port, { Authorization: 'Bearer wrong' })
    ).rejects.toThrow(/401/);
    await expect(
      connectWs(server.port, { Authorization: `Basic ${token}` })
    ).rejects.toThrow(/401/);
    await expect(
      connectWs(server.port, {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      })
    ).rejects.toThrow(/403/);
  });

  it('handles health, providers, models, and routing RPC methods over authenticated loopback WebSocket', async () => {
    const adapterCalls: Array<{ provider: ProviderId; auth: AdapterAuth }> = [];
    const router = new ModelRouter({
      adapterFactory: (provider) => ({
        provider,
        async testConnection(auth) {
          adapterCalls.push({ provider, auth });
          if (auth.apiKey === 'sk-valid-openai-key-123456') {
            return {
              ok: true,
              models: [
                {
                  id: 'gpt-4o',
                  provider,
                  displayName: 'gpt-4o',
                  contextWindow: 128_000,
                  isLocal: false,
                },
              ],
            };
          }
          return {
            ok: false,
            models: [],
            error: `Unauthorized for key ${auth.apiKey ?? 'none'}`,
          };
        },
        async *streamChat(_input: StreamChatInput): AsyncIterable<StreamChunk> {
          yield { textDelta: 'unused' };
        },
      }),
      discoverLocalFn: async () => ({
        models: [
          {
            id: 'qwen2.5-coder:7b',
            provider: 'ollama',
            displayName: 'qwen2.5-coder:7b',
            contextWindow: 32_768,
            isLocal: true,
          },
        ],
        statuses: [
          {
            provider: 'ollama',
            baseUrl: 'http://127.0.0.1:11434',
            reachable: true,
            modelCount: 1,
          },
        ],
      }),
    });
    const askHandler = new AskHandler(router);
    server = await startSidecarServer({
      sessionToken: token,
      router,
      askHandler,
    });

    const ws = await connectWs(server.port, {
      Authorization: `Bearer ${token}`,
    });
    const client = new RpcTestClient(ws);

    try {
      const ping = await client.request('health.ping', {});
      expect(ping).toEqual({ ok: true });

      const setCreds = await client.request('providers.setCredentials', {
        provider: 'openai',
        apiKey: 'sk-valid-openai-key-123456',
      });
      expect(setCreds).toEqual({ ok: true });

      const testConn = await client.request('providers.testConnection', {
        provider: 'openai',
      });
      expect(testConn.ok).toBe(true);
      expect(testConn.models).toHaveLength(1);
      expect(testConn.models[0]?.id).toBe('gpt-4o');
      expect(adapterCalls[0]?.auth.apiKey).toBe('sk-valid-openai-key-123456');

      const discovered = await client.request('providers.discoverLocal', {
        endpoints: {
          ollama: `http://127.0.0.1:${localStubPort}`,
          lmstudio: 'http://127.0.0.1:1',
          llamacpp: 'http://127.0.0.1:1',
        },
      });
      expect(discovered.models.some((m) => m.id === 'qwen2.5-coder:7b')).toBe(
        true
      );
      expect(
        discovered.statuses.find((s) => s.provider === 'ollama')?.reachable
      ).toBe(true);

      const listed = await client.request('models.list', {});
      expect(listed.models.map((m) => m.id)).toEqual([
        'gpt-4o',
        'qwen2.5-coder:7b',
      ]);
      expect(listed.localStatuses).toHaveLength(1);

      const setRoute = await client.request('routing.setConfig', {
        config: {
          default: { provider: 'openai', modelId: 'gpt-4o' },
          tab: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
        },
      });
      expect(setRoute).toEqual({
        config: {
          default: { provider: 'openai', modelId: 'gpt-4o' },
          tab: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
          inline: null,
          agent: null,
          embeddings: null,
        },
      });

      const getRoute = await client.request('routing.getConfig', {});
      expect(getRoute).toEqual(setRoute);
    } finally {
      await client.close();
    }
  });

  it('streams chat.ask notifications (warning, delta, done) and supports chat.cancel', async () => {
    const abortedRequests: string[] = [];
    let notifyHangStarted: (() => void) | undefined;
    const hangStarted = new Promise<void>((resolve) => {
      notifyHangStarted = resolve;
    });

    const adapter: ProviderAdapter = {
      provider: 'openai',
      async testConnection() {
        return { ok: true, models: [] };
      },
      async *streamChat(input: StreamChatInput): AsyncIterable<StreamChunk> {
        const userText = input.messages[input.messages.length - 1]?.content ?? '';
        if (userText.includes('HANG_FOREVER')) {
          notifyHangStarted?.();
          notifyHangStarted = undefined;
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) {
              abortedRequests.push('aborted');
              resolve();
              return;
            }
            input.signal?.addEventListener(
              'abort',
              () => {
                abortedRequests.push('aborted');
                resolve();
              },
              { once: true }
            );
          });
          return;
        }

        yield { textDelta: 'Hello ' };
        yield { textDelta: 'world' };
        yield { usage: { inputTokens: 120, outputTokens: 12 } };
      },
    };

    const router = new ModelRouter({
      adapterFactory: () => adapter,
    });
    router.setCredentials('openai', 'sk-stream-key-999999');
    router.setRouting({
      default: { provider: 'openai', modelId: 'gpt-4o' },
    });

    const askHandler = new AskHandler(router);
    server = await startSidecarServer({
      sessionToken: token,
      router,
      askHandler,
    });

    const ws = await connectWs(server.port, {
      Authorization: `Bearer ${token}`,
    });
    const client = new RpcTestClient(ws);

    try {
      const askAck = await client.request('chat.ask', {
        requestId: 'req-stream-1',
        workspaceRoot: workspaceDir,
        prompt: 'Explain notes.ts',
        fileMentions: ['notes.ts', 'missing.ts'],
      });
      expect(askAck).toEqual({ requestId: 'req-stream-1' });

      const done = await client.waitForNotification(
        (n) =>
          n.method === 'chat.done' && n.params.requestId === 'req-stream-1'
      );
      expect(done.method).toBe('chat.done');

      const warnings = client.notifications.filter(
        (n) =>
          n.method === 'chat.warning' && n.params.requestId === 'req-stream-1'
      );
      expect(warnings).toHaveLength(1);

      const deltas = client.notifications
        .filter(
          (n): n is Extract<RpcNotification, { method: 'chat.delta' }> =>
            n.method === 'chat.delta' && n.params.requestId === 'req-stream-1'
        )
        .map((n) => n.params.textDelta);
      expect(deltas.join('')).toBe('Hello world');

      // Test chat.cancel on an in-flight stream
      const slowAck = await client.request('chat.ask', {
        requestId: 'req-cancel-1',
        workspaceRoot: workspaceDir,
        prompt: 'HANG_FOREVER',
        fileMentions: [],
      });
      expect(slowAck).toEqual({ requestId: 'req-cancel-1' });
      await hangStarted;

      const cancelRes = await client.request('chat.cancel', {
        requestId: 'req-cancel-1',
      });
      expect(cancelRes).toEqual({ cancelled: true });
      expect(abortedRequests).toEqual(['aborted']);

      const cancelAgain = await client.request('chat.cancel', {
        requestId: 'req-cancel-1',
      });
      expect(cancelAgain).toEqual({ cancelled: false });
    } finally {
      await client.close();
    }
  });

  it('returns JSON-RPC error responses for invalid payloads without crashing and redacts API keys', async () => {
    const customSecret = 'custom-raw-secret-xyz-98765';
    const router = new ModelRouter({
      adapterFactory: (provider) => ({
        provider,
        async testConnection() {
          throw new Error(`Upstream failed with ${customSecret} and sk-secret-abcdef12345`);
        },
        async *streamChat() {
          yield { textDelta: '' };
          throw new Error(`Stream exploded using ${customSecret}`);
        },
      }),
    });
    const askHandler = new AskHandler(router);
    server = await startSidecarServer({
      sessionToken: token,
      router,
      askHandler,
    });

    const ws = await connectWs(server.port, {
      Authorization: `Bearer ${token}`,
    });
    const client = new RpcTestClient(ws);

    try {
      const badJsonResp = await client.sendRaw('{not valid json');
      expect('error' in badJsonResp).toBe(true);
      if ('error' in badJsonResp) {
        expect(badJsonResp.id).toBeNull();
        expect([-32600, -32700]).toContain(badJsonResp.error.code);
      }

      const unknownMethodResp = await client.sendRaw(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bad-1',
          method: 'evil.exec',
          params: {},
        })
      );
      expect('error' in unknownMethodResp).toBe(true);
      if ('error' in unknownMethodResp) {
        expect(unknownMethodResp.id).toBe('bad-1');
        expect(unknownMethodResp.error.code).toBe(-32600);
      }

      const badParamsResp = await client.sendRaw(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'bad-2',
          method: 'providers.setCredentials',
          params: { provider: 'openai', apiKey: 12345 },
        })
      );
      expect('error' in badParamsResp).toBe(true);
      if ('error' in badParamsResp) {
        expect(badParamsResp.id).toBe('bad-2');
        expect(badParamsResp.error.code).toBe(-32602);
      }

      // Server remains healthy and redacts secrets in testConnection + chat.error
      await client.request('providers.setCredentials', {
        provider: 'custom',
        apiKey: customSecret,
        baseUrl: 'https://example.invalid/v1',
      });
      const testConn = await client.request('providers.testConnection', {
        provider: 'custom',
      });
      expect(testConn.ok).toBe(false);
      expect(testConn.error).not.toContain(customSecret);
      expect(testConn.error).not.toContain('sk-secret-abcdef12345');

      await client.request('routing.setConfig', {
        config: { default: { provider: 'custom', modelId: 'my-model' } },
      });
      await client.request('chat.ask', {
        requestId: 'req-err-1',
        workspaceRoot: workspaceDir,
        prompt: 'Trigger error',
        fileMentions: [],
      });
      const chatErr = await client.waitForNotification(
        (n) =>
          n.method === 'chat.error' && n.params.requestId === 'req-err-1'
      );
      expect(chatErr.method).toBe('chat.error');
      if (chatErr.method === 'chat.error') {
        expect(chatErr.params.message).not.toContain(customSecret);
        expect(chatErr.params.message).toContain('[REDACTED]');
      }
    } finally {
      await client.close();
    }
  });

  it('aborts active chat.ask streams when socket closes or server closes', async () => {
    const abortEvents: string[] = [];
    let notifyStreamStarted: (() => void) | undefined;
    const waitForNextStreamStart = () =>
      new Promise<void>((resolve) => {
        notifyStreamStarted = resolve;
      });

    const router = new ModelRouter({
      adapterFactory: (provider) => ({
        provider,
        async testConnection() {
          return { ok: true, models: [] };
        },
        async *streamChat(input: StreamChatInput): AsyncIterable<StreamChunk> {
          notifyStreamStarted?.();
          notifyStreamStarted = undefined;
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) {
              abortEvents.push('aborted');
              resolve();
              return;
            }
            input.signal?.addEventListener(
              'abort',
              () => {
                abortEvents.push('aborted');
                resolve();
              },
              { once: true }
            );
          });
        },
      }),
    });
    router.setRouting({
      default: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
    });
    const askHandler = new AskHandler(router);
    server = await startSidecarServer({
      sessionToken: token,
      router,
      askHandler,
    });

    // Empty Origin header is permitted; socket close aborts active stream
    const ws1 = await connectWs(server.port, {
      Authorization: `Bearer ${token}`,
      Origin: '',
    });
    const client1 = new RpcTestClient(ws1);
    const stream1Started = waitForNextStreamStart();
    await client1.request('chat.ask', {
      requestId: 'req-close-socket',
      workspaceRoot: workspaceDir,
      prompt: 'Wait',
      fileMentions: [],
    });
    await stream1Started;
    await client1.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(abortEvents).toHaveLength(1);

    // Server close() aborts active streams on remaining open sockets
    const ws2 = await connectWs(server.port, {
      Authorization: `Bearer ${token}`,
    });
    const client2 = new RpcTestClient(ws2);
    const stream2Started = waitForNextStreamStart();
    await client2.request('chat.ask', {
      requestId: 'req-close-server',
      workspaceRoot: workspaceDir,
      prompt: 'Wait',
      fileMentions: [],
    });
    await stream2Started;
    await server.close();
    server = undefined;
    expect(abortEvents).toHaveLength(2);
  });

  it('emits chat.error when provider throws AbortError without client cancellation', async () => {
    const router = new ModelRouter({
      adapterFactory: (provider) => ({
        provider,
        async testConnection() {
          return { ok: true, models: [] };
        },
        async *streamChat(): AsyncIterable<StreamChunk> {
          yield { textDelta: 'partial ' };
          throw new DOMException('Upstream request aborted by provider', 'AbortError');
        },
      }),
    });
    router.setCredentials('openai', 'sk-abort-test-key-123');
    router.setRouting({
      default: { provider: 'openai', modelId: 'gpt-4o' },
    });

    const askHandler = new AskHandler(router);
    server = await startSidecarServer({
      sessionToken: token,
      router,
      askHandler,
    });

    const ws = await connectWs(server.port, {
      Authorization: `Bearer ${token}`,
    });
    const client = new RpcTestClient(ws);

    try {
      await client.request('chat.ask', {
        requestId: 'req-provider-abort',
        workspaceRoot: workspaceDir,
        prompt: 'Trigger upstream abort',
        fileMentions: [],
      });

      const errNotif = await client.waitForNotification(
        (n) =>
          n.method === 'chat.error' &&
          n.params.requestId === 'req-provider-abort'
      );
      expect(errNotif.method).toBe('chat.error');
      if (errNotif.method === 'chat.error') {
        expect(errNotif.params.message).toContain('Upstream request aborted');
      }
    } finally {
      await client.close();
    }
  });
});
