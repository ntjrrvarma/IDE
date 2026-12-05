import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  type LocalProviderId,
  type RpcError,
  type RpcId,
  type RpcMethod,
  type RpcNotification,
  type RpcRequest,
  type RpcResponse,
  type RpcResult,
  LocalProviderIdSchema,
  parseRpcRequest,
} from '@ide/ai-protocol';
import { AskHandler } from '../chat/ask-handler.js';
import {
  discoverLocalProviders,
  redactSecrets,
} from '../providers/index.js';
import { formatRedactedError } from '../providers/redact.js';
import { ModelRouter } from '../router/model-router.js';

export interface StartSidecarServerOptions {
  sessionToken: string;
  router: ModelRouter;
  askHandler: AskHandler;
  port?: number;
}

export interface SidecarServer {
  port: number;
  host: '127.0.0.1';
  close(): Promise<void>;
}

interface ConnectionState {
  ws: WebSocket;
  activeStreams: Map<string, AbortController>;
}

const LOOPBACK_HOST = '127.0.0.1' as const;
const LOCAL_PROVIDER_SET = new Set<string>(LocalProviderIdSchema.options);

const KNOWN_RPC_METHODS = new Set<string>([
  'health.ping',
  'providers.setCredentials',
  'providers.testConnection',
  'providers.discoverLocal',
  'models.list',
  'routing.setConfig',
  'routing.getConfig',
  'chat.ask',
  'chat.cancel',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

function isAuthorized(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const providedToken = authHeader.slice('Bearer '.length);
  const providedBuf = Buffer.from(providedToken, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.from(data).toString('utf8');
}

function extractRpcId(raw: unknown): RpcId | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.id === 'string' || typeof raw.id === 'number') {
    return raw.id;
  }
  return null;
}

function classifyInvalidRequestCode(raw: unknown): -32600 | -32602 {
  if (
    isRecord(raw) &&
    raw.jsonrpc === '2.0' &&
    (typeof raw.id === 'string' || typeof raw.id === 'number') &&
    typeof raw.method === 'string' &&
    KNOWN_RPC_METHODS.has(raw.method)
  ) {
    return -32602;
  }
  return -32600;
}

function sendJson(ws: WebSocket, payload: RpcResponse | RpcNotification): void {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ws.send(JSON.stringify(payload));
}

function sendSuccess<M extends RpcMethod>(
  ws: WebSocket,
  id: RpcId,
  result: RpcResult<M>
): void {
  sendJson(ws, {
    jsonrpc: '2.0',
    id,
    result,
  });
}

function sendError(ws: WebSocket, id: RpcId | null, error: RpcError): void {
  sendJson(ws, {
    jsonrpc: '2.0',
    id,
    error,
  });
}

/**
 * Starts an authenticated loopback-only (`127.0.0.1`) WebSocket JSON-RPC server.
 * Rejects browser `Origin` headers (403) and missing/invalid Bearer tokens (401)
 * prior to WebSocket upgrade.
 */
export async function startSidecarServer(
  options: StartSidecarServerOptions
): Promise<SidecarServer> {
  const { sessionToken, router, askHandler, port = 0 } = options;
  if (!sessionToken || sessionToken.trim().length === 0) {
    throw new Error('sessionToken must be a non-empty string');
  }

  const knownSecrets = new Set<string>();
  const connections = new Set<ConnectionState>();

  const getSecretsList = (): string[] => Array.from(knownSecrets);

  const runAskStream = async (
    state: ConnectionState,
    request: Extract<RpcRequest, { method: 'chat.ask' }>,
    controller: AbortController
  ): Promise<void> => {
    const { requestId } = request.params;
    try {
      const telemetry = await askHandler.runAsk(
        request.params,
        {
          onDelta(textDelta) {
            if (!controller.signal.aborted) {
              sendJson(state.ws, {
                jsonrpc: '2.0',
                method: 'chat.delta',
                params: { requestId, textDelta },
              });
            }
          },
          onWarning(message) {
            if (!controller.signal.aborted) {
              sendJson(state.ws, {
                jsonrpc: '2.0',
                method: 'chat.warning',
                params: {
                  requestId,
                  message: redactSecrets(message, getSecretsList()),
                },
              });
            }
          },
        },
        controller.signal
      );

      if (!controller.signal.aborted) {
        sendJson(state.ws, {
          jsonrpc: '2.0',
          method: 'chat.done',
          params: { requestId, telemetry },
        });
      }
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) {
        sendJson(state.ws, {
          jsonrpc: '2.0',
          method: 'chat.error',
          params: {
            requestId,
            message: formatRedactedError(err, getSecretsList()),
          },
        });
      }
    } finally {
      if (state.activeStreams.get(requestId) === controller) {
        state.activeStreams.delete(requestId);
      }
    }
  };

  const handleRequest = async (
    state: ConnectionState,
    request: RpcRequest
  ): Promise<void> => {
    switch (request.method) {
      case 'health.ping': {
        sendSuccess<'health.ping'>(state.ws, request.id, { ok: true });
        return;
      }

      case 'providers.setCredentials': {
        if (request.params.apiKey && request.params.apiKey.trim().length > 0) {
          knownSecrets.add(request.params.apiKey.trim());
        }
        router.setCredentials(
          request.params.provider,
          request.params.apiKey,
          request.params.baseUrl
        );
        sendSuccess<'providers.setCredentials'>(state.ws, request.id, {
          ok: true,
        });
        return;
      }

      case 'providers.testConnection': {
        const result = await router.testConnection(request.params.provider);
        const safeError =
          result.error !== undefined
            ? redactSecrets(result.error, getSecretsList())
            : undefined;
        sendSuccess<'providers.testConnection'>(state.ws, request.id, {
          ok: result.ok,
          models: result.models,
          ...(safeError !== undefined ? { error: safeError } : {}),
        });
        return;
      }

      case 'providers.discoverLocal': {
        const configuredEndpoints: Partial<Record<LocalProviderId, string>> = {};
        for (const providerConfig of router.exportSafeConfig().providers) {
          if (
            LOCAL_PROVIDER_SET.has(providerConfig.provider) &&
            providerConfig.baseUrl
          ) {
            configuredEndpoints[providerConfig.provider as LocalProviderId] =
              providerConfig.baseUrl;
          }
        }
        const mergedEndpoints = {
          ...configuredEndpoints,
          ...(request.params.endpoints ?? {}),
        };
        const discovered = await discoverLocalProviders(
          Object.keys(mergedEndpoints).length > 0
            ? { endpoints: mergedEndpoints }
            : {}
        );
        sendSuccess<'providers.discoverLocal'>(
          state.ws,
          request.id,
          discovered
        );
        return;
      }

      case 'models.list': {
        const listed = await router.listModels();
        sendSuccess<'models.list'>(state.ws, request.id, listed);
        return;
      }

      case 'routing.setConfig': {
        const config = router.setRouting(request.params.config);
        sendSuccess<'routing.setConfig'>(state.ws, request.id, { config });
        return;
      }

      case 'routing.getConfig': {
        const config = router.getRouting();
        sendSuccess<'routing.getConfig'>(state.ws, request.id, { config });
        return;
      }

      case 'chat.ask': {
        const { requestId } = request.params;
        if (state.activeStreams.has(requestId)) {
          sendError(state.ws, request.id, {
            code: -32602,
            message: `Active request already exists for requestId '${requestId}'`,
          });
          return;
        }

        const controller = new AbortController();
        state.activeStreams.set(requestId, controller);
        sendSuccess<'chat.ask'>(state.ws, request.id, { requestId });
        void runAskStream(state, request, controller);
        return;
      }

      case 'chat.cancel': {
        const controller = state.activeStreams.get(request.params.requestId);
        if (!controller) {
          sendSuccess<'chat.cancel'>(state.ws, request.id, {
            cancelled: false,
          });
          return;
        }
        state.activeStreams.delete(request.params.requestId);
        controller.abort();
        sendSuccess<'chat.cancel'>(state.ws, request.id, { cancelled: true });
        return;
      }
    }
  };

  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws: WebSocket) => {
    const state: ConnectionState = {
      ws,
      activeStreams: new Map(),
    };
    connections.add(state);

    const abortAllStreams = () => {
      for (const controller of state.activeStreams.values()) {
        controller.abort();
      }
      state.activeStreams.clear();
    };

    ws.on('close', () => {
      abortAllStreams();
      connections.delete(state);
    });

    ws.on('error', () => {
      abortAllStreams();
    });

    ws.on('message', async (rawData: RawData) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawDataToString(rawData));
      } catch {
        sendError(ws, null, {
          code: -32600,
          message: 'Invalid JSON payload',
        });
        return;
      }

      let rpcRequest: RpcRequest;
      try {
        rpcRequest = parseRpcRequest(parsedJson);
      } catch (err) {
        const extraSecrets = getSecretsList();
        if (
          isRecord(parsedJson) &&
          isRecord(parsedJson.params) &&
          typeof parsedJson.params.apiKey === 'string' &&
          parsedJson.params.apiKey.trim().length > 0
        ) {
          extraSecrets.push(parsedJson.params.apiKey.trim());
        }
        sendError(ws, extractRpcId(parsedJson), {
          code: classifyInvalidRequestCode(parsedJson),
          message: formatRedactedError(err, extraSecrets),
        });
        return;
      }

      try {
        await handleRequest(state, rpcRequest);
      } catch (err) {
        sendError(ws, rpcRequest.id, {
          code: -32603,
          message: formatRedactedError(err, getSecretsList()),
        });
      }
    });
  });

  const httpServer = http.createServer(
    (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(426, {
        'content-type': 'text/plain',
        connection: 'close',
      });
      res.end('Upgrade Required');
    }
  );

  httpServer.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== '') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isAuthorized(req.headers.authorization, sessionToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  const boundPort = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      const addr = httpServer.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to resolve bound sidecar port'));
        return;
      }
      resolve(addr.port);
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(port, LOOPBACK_HOST);
  });

  let closePromise: Promise<void> | undefined;

  return {
    port: boundPort,
    host: LOOPBACK_HOST,
    close(): Promise<void> {
      if (closePromise) {
        return closePromise;
      }
      closePromise = (async () => {
        for (const conn of connections) {
          for (const controller of conn.activeStreams.values()) {
            controller.abort();
          }
          conn.activeStreams.clear();
          if (
            conn.ws.readyState === WebSocket.OPEN ||
            conn.ws.readyState === WebSocket.CONNECTING
          ) {
            conn.ws.close(1001, 'Server shutting down');
          }
        }

        const terminateTimer = setTimeout(() => {
          for (const conn of connections) {
            if (conn.ws.readyState !== WebSocket.CLOSED) {
              conn.ws.terminate();
            }
          }
        }, 50);

        try {
          await new Promise<void>((resolve) => {
            wss.close(() => resolve());
          });
        } finally {
          clearTimeout(terminateTimer);
        }

        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
          httpServer.closeAllConnections?.();
        });
      })();
      return closePromise;
    },
  };
}
