import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import {
  type RpcMethod,
  type RpcNotification,
  RpcNotificationSchema,
  type RpcParams,
  type RpcResponse,
  RpcResponseSchema,
  type RpcResult,
} from '@ide/ai-protocol';

export interface SidecarClientLike {
  request<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>
  ): Promise<RpcResult<M>>;
  onNotification(listener: (n: RpcNotification) => void): () => void;
  onDidReady?(listener: () => void): () => void;
}

export function buildSidecarSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  nodePath: string,
  execPath: string,
  versions: Record<string, string | undefined>,
  token: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    IDE_SIDECAR_TOKEN: token,
  };
  if (nodePath === execPath && Boolean(versions.electron)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

export type SidecarState =
  | 'stopped'
  | 'starting'
  | 'ready'
  | 'restarting'
  | 'failed';

export interface SidecarSupervisorOptions {
  sidecarEntryPath: string;
  nodePath?: string;
  maxRestarts?: number;
  baseBackoffMs?: number;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export class SidecarRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = 'SidecarRpcError';
    this.code = code;
    this.data = data;
  }
}

interface PendingRpcRequest {
  method: RpcMethod;
  chatRequestId?: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_BASE_BACKOFF_MS = 250;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STABILITY_RESET_MS = 60_000;
const STOP_FORCE_KILL_TIMEOUT_MS = 1_500;
const MAX_STDERR_CHARS = 4_096;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function redactToken(text: string, token: string): string {
  if (!token) {
    return text;
  }
  return text.split(token).join('[REDACTED]');
}

function parseReadyLine(
  line: string
): { host: '127.0.0.1'; port: number } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (
    isRecord(parsed) &&
    parsed.ready === true &&
    parsed.host === '127.0.0.1' &&
    typeof parsed.port === 'number' &&
    Number.isInteger(parsed.port) &&
    parsed.port > 0 &&
    parsed.port <= 65_535
  ) {
    return { host: '127.0.0.1', port: parsed.port };
  }
  return null;
}

function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(forceKillTimer);
      child.off('exit', finish);
      child.off('error', finish);
      resolve();
    };

    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          finish();
        }
      }
    }, STOP_FORCE_KILL_TIMEOUT_MS);

    child.once('exit', finish);
    child.once('error', finish);

    try {
      const sent = child.kill('SIGTERM');
      if (!sent && (child.exitCode !== null || child.signalCode !== null)) {
        finish();
      }
    } catch {
      finish();
    }
  });
}

function closeWebSocketQuietly(ws: WebSocket | null): void {
  if (!ws) {
    return;
  }
  ws.removeAllListeners();
  ws.on('error', () => {});
  if (
    ws.readyState === WebSocket.OPEN ||
    ws.readyState === WebSocket.CONNECTING
  ) {
    try {
      ws.close(1000, 'Supervisor closing');
    } catch {
      // ignore
    }
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
}

export class SidecarSupervisor {
  readonly #sidecarEntryPath: string;
  readonly #nodePath: string;
  readonly #maxRestarts: number;
  readonly #baseBackoffMs: number;
  readonly #readyTimeoutMs: number;
  readonly #requestTimeoutMs: number;

  #state: SidecarState = 'stopped';
  #generation = 0;
  #restartCount = 0;
  #nextRpcId = 1;

  #child: ChildProcess | null = null;
  #ws: WebSocket | null = null;
  #startPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #restartTimer: NodeJS.Timeout | null = null;
  #stabilityTimer: NodeJS.Timeout | null = null;

  readonly #pendingRequests = new Map<number, PendingRpcRequest>();
  readonly #activeChatRequestIds = new Set<string>();
  readonly #listeners = new Set<(n: RpcNotification) => void>();
  readonly #readyListeners = new Set<() => void>();
  readonly #pendingTerminations = new Set<Promise<void>>();

  constructor(options: SidecarSupervisorOptions) {
    this.#sidecarEntryPath = options.sidecarEntryPath;
    this.#nodePath = options.nodePath ?? process.execPath;
    this.#maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.#baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.#readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.#requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    if (!Number.isInteger(this.#maxRestarts) || this.#maxRestarts < 0) {
      throw new Error('maxRestarts must be a non-negative integer');
    }
    if (!Number.isFinite(this.#baseBackoffMs) || this.#baseBackoffMs < 0) {
      throw new Error('baseBackoffMs must be a non-negative number');
    }
  }

  getState(): SidecarState {
    return this.#state;
  }

  onNotification(listener: (n: RpcNotification) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onDidReady(listener: () => void): () => void {
    this.#readyListeners.add(listener);
    return () => {
      this.#readyListeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.#stopPromise) {
      await this.#stopPromise;
    }
    if (this.#state === 'ready') {
      return;
    }
    if (this.#startPromise) {
      return this.#startPromise;
    }

    this.#clearTimers();
    this.#restartCount = 0;
    this.#state = 'starting';
    const gen = ++this.#generation;

    const run = async () => {
      try {
        await this.#spawnAndConnect(gen);
      } catch (err) {
        if (this.#generation === gen && this.#state !== 'stopped') {
          const cleanupGen = ++this.#generation;
          await this.#cleanupActiveProcess();
          if (cleanupGen === this.#generation && this.getState() !== 'stopped') {
            this.#state = 'failed';
          }
        }
        throw err;
      } finally {
        if (this.#startPromise === activeRun) {
          this.#startPromise = null;
        }
      }
    };

    const activeRun = run();
    this.#startPromise = activeRun;
    return activeRun;
  }

  async stop(): Promise<void> {
    if (this.#stopPromise) {
      return this.#stopPromise;
    }

    const doStop = async () => {
      this.#generation += 1;
      this.#state = 'stopped';
      this.#clearTimers();
      this.#rejectAllPending(new Error('Sidecar supervisor stopped'));
      this.#activeChatRequestIds.clear();

      await this.#cleanupActiveProcess();
      while (this.#pendingTerminations.size > 0) {
        await Promise.allSettled(Array.from(this.#pendingTerminations));
      }
      this.#startPromise = null;
    };

    const promise = doStop().finally(() => {
      if (this.#stopPromise === promise) {
        this.#stopPromise = null;
      }
    });
    this.#stopPromise = promise;
    return promise;
  }

  request<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>
  ): Promise<RpcResult<M>> {
    if (
      this.#state !== 'ready' ||
      !this.#ws ||
      this.#ws.readyState !== WebSocket.OPEN
    ) {
      return Promise.reject(
        new Error(`Sidecar is not ready (state: ${this.#state})`)
      );
    }

    const id = this.#nextRpcId++;
    const chatRequestId =
      method === 'chat.ask'
        ? (params as RpcParams<'chat.ask'>).requestId
        : method === 'chat.cancel'
          ? (params as RpcParams<'chat.cancel'>).requestId
          : undefined;

    if (method === 'chat.ask' && chatRequestId) {
      this.#activeChatRequestIds.add(chatRequestId);
    }

    return new Promise<RpcResult<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.#pendingRequests.get(id);
        if (!entry) {
          return;
        }
        this.#pendingRequests.delete(id);
        if (method === 'chat.ask' && chatRequestId) {
          this.#activeChatRequestIds.delete(chatRequestId);
        }
        reject(
          new Error(
            `Sidecar RPC request '${method}' timed out after ${this.#requestTimeoutMs}ms`
          )
        );
      }, this.#requestTimeoutMs);

      this.#pendingRequests.set(id, {
        method,
        chatRequestId,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });

      try {
        this.#ws!.send(payload, (err) => {
          if (err) {
            const entry = this.#pendingRequests.get(id);
            if (entry) {
              clearTimeout(entry.timer);
              this.#pendingRequests.delete(id);
              if (method === 'chat.ask' && chatRequestId) {
                this.#activeChatRequestIds.delete(chatRequestId);
              }
              entry.reject(err);
            }
          }
        });
      } catch (err) {
        const entry = this.#pendingRequests.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.#pendingRequests.delete(id);
          if (method === 'chat.ask' && chatRequestId) {
            this.#activeChatRequestIds.delete(chatRequestId);
          }
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async #spawnAndConnect(gen: number): Promise<void> {
    const token = crypto.randomBytes(32).toString('hex');
    const env = buildSidecarSpawnEnv(
      process.env,
      this.#nodePath,
      process.execPath,
      process.versions as Record<string, string | undefined>,
      token
    );
    const child = spawn(this.#nodePath, [this.#sidecarEntryPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.#child = child;
    let stderrTail = '';
    let stdoutBuffer = '';

    const appendStderr = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = redactToken(stderrTail + text, token);
      if (stderrTail.length > MAX_STDERR_CHARS) {
        stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
      }
    };

    child.stderr?.on('data', appendStderr);

    const readyInfo = await new Promise<{ host: '127.0.0.1'; port: number }>(
      (resolve, reject) => {
        let settled = false;

        const cleanupStartup = () => {
          clearTimeout(readyTimer);
          child.stdout?.off('data', onStdoutData);
          child.stdout?.resume();
          child.off('exit', onEarlyExit);
          child.off('error', onEarlyError);
        };

        const failStartup = (err: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanupStartup();
          reject(err);
        };

        const readyTimer = setTimeout(() => {
          failStartup(
            new Error(
              `Sidecar did not become ready within ${this.#readyTimeoutMs}ms${stderrTail ? `: ${stderrTail.trim()}` : ''}`
            )
          );
        }, this.#readyTimeoutMs);

        const onEarlyError = (err: Error) => {
          failStartup(new Error(`Failed to spawn sidecar: ${err.message}`));
        };

        const onEarlyExit = (
          code: number | null,
          signal: NodeJS.Signals | null
        ) => {
          const detail = stderrTail.trim();
          failStartup(
            new Error(
              `Sidecar exited before becoming ready (code=${code}, signal=${signal})${detail ? `: ${detail}` : ''}`
            )
          );
        };

        const onStdoutData = (chunk: Buffer | string) => {
          if (gen !== this.#generation) {
            failStartup(new Error('Sidecar stopped during startup'));
            return;
          }
          stdoutBuffer +=
            typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          let newlineIndex = stdoutBuffer.indexOf('\n');
          while (newlineIndex !== -1) {
            const line = stdoutBuffer.slice(0, newlineIndex);
            stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
            const parsed = parseReadyLine(line);
            if (parsed) {
              settled = true;
              cleanupStartup();
              resolve(parsed);
              return;
            }
            newlineIndex = stdoutBuffer.indexOf('\n');
          }
        };

        child.stdout?.on('data', onStdoutData);
        child.once('error', onEarlyError);
        child.once('exit', onEarlyExit);
      }
    );

    if (gen !== this.#generation) {
      await this.#terminateChild(child);
      throw new Error('Sidecar stopped during startup');
    }

    const ws = new WebSocket(`ws://${readyInfo.host}:${readyInfo.port}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    this.#ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const cleanupConnect = () => {
        clearTimeout(connectTimer);
        ws.off('open', onOpen);
        ws.off('error', onWsError);
        ws.off('unexpected-response', onUnexpectedResponse);
        ws.off('close', onWsClose);
        child.off('exit', onChildExit);
        child.off('error', onChildError);
      };

      const failConnect = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupConnect();
        reject(err);
      };

      const connectTimer = setTimeout(() => {
        failConnect(
          new Error(
            `Sidecar WebSocket connection timed out after ${this.#readyTimeoutMs}ms`
          )
        );
      }, this.#readyTimeoutMs);

      const onOpen = () => {
        if (gen !== this.#generation) {
          failConnect(new Error('Sidecar stopped during startup'));
          return;
        }
        settled = true;
        cleanupConnect();
        resolve();
      };

      const onWsError = (err: Error) => {
        failConnect(new Error(`Sidecar WebSocket error: ${err.message}`));
      };

      const onUnexpectedResponse = (
        _req: unknown,
        res: { statusCode?: number; resume: () => void }
      ) => {
        res.resume();
        failConnect(
          new Error(
            `Sidecar WebSocket rejected handshake with HTTP ${res.statusCode ?? 'unknown'}`
          )
        );
      };

      const onWsClose = (code: number) => {
        failConnect(
          new Error(`Sidecar WebSocket closed during handshake (code=${code})`)
        );
      };

      const onChildError = (err: Error) => {
        failConnect(new Error(`Sidecar process error: ${err.message}`));
      };

      const onChildExit = (
        code: number | null,
        signal: NodeJS.Signals | null
      ) => {
        failConnect(
          new Error(
            `Sidecar exited during WebSocket handshake (code=${code}, signal=${signal})`
          )
        );
      };

      if (child.exitCode !== null || child.signalCode !== null) {
        failConnect(
          new Error(
            `Sidecar exited before WebSocket handshake (code=${child.exitCode}, signal=${child.signalCode})`
          )
        );
        return;
      }

      ws.once('open', onOpen);
      ws.once('error', onWsError);
      ws.once('unexpected-response', onUnexpectedResponse);
      ws.once('close', onWsClose);
      child.once('error', onChildError);
      child.once('exit', onChildExit);
    });

    if (gen !== this.#generation) {
      closeWebSocketQuietly(ws);
      await this.#terminateChild(child);
      throw new Error('Sidecar stopped during startup');
    }

    this.#attachRuntimeHandlers(gen, child, ws);
    this.#state = 'ready';

    this.#stabilityTimer = setTimeout(() => {
      if (this.#generation === gen && this.#state === 'ready') {
        this.#restartCount = 0;
      }
    }, STABILITY_RESET_MS);
    this.#stabilityTimer.unref?.();

    this.#emitReady();
  }

  #attachRuntimeHandlers(
    gen: number,
    child: ChildProcess,
    ws: WebSocket
  ): void {
    ws.on('message', (rawData) => {
      if (gen !== this.#generation) {
        return;
      }
      this.#handleIncomingMessage(rawData);
    });

    ws.on('close', (code, reason) => {
      const reasonText = reason.toString('utf8');
      this.#handleUnexpectedDisconnect(
        gen,
        `Sidecar WebSocket disconnected unexpectedly (code=${code}${reasonText ? `, reason=${reasonText}` : ''})`
      );
    });

    ws.on('error', (err) => {
      this.#handleUnexpectedDisconnect(
        gen,
        `Sidecar WebSocket error: ${err.message}`
      );
    });

    child.on('exit', (code, signal) => {
      this.#handleUnexpectedDisconnect(
        gen,
        `Sidecar process exited unexpectedly (code=${code}, signal=${signal})`
      );
    });

    child.on('error', (err) => {
      this.#handleUnexpectedDisconnect(
        gen,
        `Sidecar process error: ${err.message}`
      );
    });
  }

  #handleIncomingMessage(rawData: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToString(rawData));
    } catch {
      return;
    }

    const notif = RpcNotificationSchema.safeParse(parsed);
    if (notif.success) {
      if (
        notif.data.method === 'chat.done' ||
        notif.data.method === 'chat.error'
      ) {
        this.#activeChatRequestIds.delete(notif.data.params.requestId);
      }
      this.#emitNotification(notif.data);
      return;
    }

    const resp: ReturnType<typeof RpcResponseSchema.safeParse> =
      RpcResponseSchema.safeParse(parsed);
    if (!resp.success || resp.data.id === null) {
      return;
    }

    const rpcResp: RpcResponse = resp.data;
    const id = rpcResp.id;
    if (typeof id !== 'number') {
      return;
    }

    const pending = this.#pendingRequests.get(id);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.#pendingRequests.delete(id);

    if ('error' in rpcResp) {
      if (pending.method === 'chat.ask' && pending.chatRequestId) {
        this.#activeChatRequestIds.delete(pending.chatRequestId);
      }
      pending.reject(
        new SidecarRpcError(
          rpcResp.error.message,
          rpcResp.error.code,
          rpcResp.error.data
        )
      );
      return;
    }

    if (
      pending.method === 'chat.cancel' &&
      pending.chatRequestId &&
      isRecord(rpcResp.result) &&
      rpcResp.result.cancelled === true
    ) {
      this.#activeChatRequestIds.delete(pending.chatRequestId);
    }

    pending.resolve(rpcResp.result);
  }

  #handleUnexpectedDisconnect(gen: number, reason: string): void {
    if (gen !== this.#generation) {
      return;
    }

    this.#generation += 1;
    this.#clearTimers();

    const oldWs = this.#ws;
    const oldChild = this.#child;
    this.#ws = null;
    this.#child = null;

    closeWebSocketQuietly(oldWs);
    if (oldChild) {
      void this.#terminateChild(oldChild);
    }

    this.#rejectAllPending(new Error(reason));

    const crashedChatIds = Array.from(this.#activeChatRequestIds);
    this.#activeChatRequestIds.clear();
    for (const requestId of crashedChatIds) {
      this.#emitNotification({
        jsonrpc: '2.0',
        method: 'chat.error',
        params: {
          requestId,
          message: reason,
          code: -32000,
        },
      });
    }

    this.#scheduleRestartOrFail();
  }

  #scheduleRestartOrFail(): void {
    if (this.#restartCount >= this.#maxRestarts) {
      this.#state = 'failed';
      return;
    }

    const attempt = this.#restartCount;
    this.#restartCount += 1;
    const delayMs = this.#baseBackoffMs * Math.pow(2, attempt);
    this.#state = 'restarting';
    const restartGen = ++this.#generation;

    this.#restartTimer = setTimeout(() => {
      if (restartGen !== this.#generation || this.#state !== 'restarting') {
        return;
      }
      this.#restartTimer = null;

      void this.#spawnAndConnect(restartGen).catch(async () => {
        if (restartGen !== this.#generation || this.#state === 'stopped') {
          return;
        }
        const cleanupGen = ++this.#generation;
        await this.#cleanupActiveProcess();
        if (cleanupGen !== this.#generation || this.getState() === 'stopped') {
          return;
        }
        this.#scheduleRestartOrFail();
      });
    }, delayMs);
  }

  #emitNotification(notification: RpcNotification): void {
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(notification);
      } catch {
        // Isolate listener failures
      }
    }
  }

  #emitReady(): void {
    for (const listener of Array.from(this.#readyListeners)) {
      try {
        listener();
      } catch {
        // Isolate listener failures
      }
    }
  }

  #terminateChild(child: ChildProcess): Promise<void> {
    const termination = terminateChildProcess(child).finally(() => {
      this.#pendingTerminations.delete(termination);
    });
    this.#pendingTerminations.add(termination);
    return termination;
  }

  #rejectAllPending(err: Error): void {
    for (const entry of this.#pendingRequests.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.#pendingRequests.clear();
  }

  #clearTimers(): void {
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    if (this.#stabilityTimer) {
      clearTimeout(this.#stabilityTimer);
      this.#stabilityTimer = null;
    }
  }

  async #cleanupActiveProcess(): Promise<void> {
    const ws = this.#ws;
    const child = this.#child;
    this.#ws = null;
    this.#child = null;

    closeWebSocketQuietly(ws);
    if (child) {
      await this.#terminateChild(child);
    }
  }
}
