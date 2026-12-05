import { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RpcNotification } from '@ide/ai-protocol';
import {
  SecretStore,
  type SafeStorageLike,
} from '../src/secret-store.js';
import {
  buildSidecarSpawnEnv,
  SidecarSupervisor,
  type SidecarState,
} from '../src/sidecar-supervisor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const WS_MODULE_URL = pathToFileURL(require.resolve('ws')).href;
const REAL_SIDECAR_ENTRY = path.resolve(
  __dirname,
  '../../ai-engine/dist/index.js'
);

const tempDirs: string[] = [];
const activeSupervisors: SidecarSupervisor[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-ai-contrib-'));
  tempDirs.push(dir);
  return dir;
}

function createFakeSafeStorage(available = true): SafeStorageLike & {
  encryptCalls: number;
  decryptCalls: number;
} {
  const prefix = Buffer.from('SAFE_V1:', 'utf8');
  return {
    encryptCalls: 0,
    decryptCalls: 0,
    isEncryptionAvailable() {
      return available;
    },
    encryptString(plain: string) {
      this.encryptCalls += 1;
      // XOR-obfuscated envelope to verify real encryption path without OS keyring dependency in unit test
      const plainBuf = Buffer.from(plain, 'utf8');
      const obfuscated = Buffer.alloc(plainBuf.length);
      for (let i = 0; i < plainBuf.length; i += 1) {
        obfuscated[i] = plainBuf[i] ^ 0x5a;
      }
      return Buffer.concat([prefix, obfuscated]);
    },
    decryptString(enc: Buffer) {
      this.decryptCalls += 1;
      if (!enc.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Invalid safeStorage payload');
      }
      const body = enc.subarray(prefix.length);
      const restored = Buffer.alloc(body.length);
      for (let i = 0; i < body.length; i += 1) {
        restored[i] = body[i] ^ 0x5a;
      }
      return restored.toString('utf8');
    },
  };
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
      }
    }, intervalMs);
  });
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('SecretStore', () => {
  it('encrypts via SafeStorageLike, persists base64 safeStorage envelopes without plaintext, and round-trips CRUD', async () => {
    const dir = await makeTempDir();
    const storageFilePath = path.join(dir, 'nested', 'secrets.json');
    const safeStorage = createFakeSafeStorage(true);

    const store = new SecretStore({ storageFilePath, safeStorage });
    expect(await store.getKey('openai')).toBeNull();
    expect(await store.listConfiguredProviders()).toEqual([]);

    const openaiSecret = 'sk-openai-super-secret-value-987654';
    const anthropicSecret = 'sk-ant-api03-secret-value-123456';

    await Promise.all([
      store.setKey('openai', openaiSecret),
      store.setKey('anthropic', anthropicSecret),
    ]);

    const rawOnDisk = await fs.readFile(storageFilePath, 'utf8');
    expect(rawOnDisk).not.toContain(openaiSecret);
    expect(rawOnDisk).not.toContain(anthropicSecret);

    const parsed = JSON.parse(rawOnDisk) as Record<
      string,
      { mode: string; data: string }
    >;
    expect(parsed.openai.mode).toBe('safeStorage');
    expect(typeof parsed.openai.data).toBe('string');
    expect(Buffer.from(parsed.openai.data, 'base64').toString('base64')).toBe(
      parsed.openai.data
    );
    expect(parsed.anthropic.mode).toBe('safeStorage');
    expect(safeStorage.encryptCalls).toBe(2);

    expect(await store.getKey('openai')).toBe(openaiSecret);
    expect(await store.getKey('anthropic')).toBe(anthropicSecret);
    expect((await store.listConfiguredProviders()).sort()).toEqual([
      'anthropic',
      'openai',
    ]);

    // Fresh instance reads the same storage file
    const freshStore = new SecretStore({ storageFilePath, safeStorage });
    expect(await freshStore.getKey('openai')).toBe(openaiSecret);

    await freshStore.deleteKey('openai');
    await freshStore.deleteKey('gemini'); // no-op on unconfigured provider
    expect(await freshStore.getKey('openai')).toBeNull();
    expect(await freshStore.listConfiguredProviders()).toEqual(['anthropic']);
  });

  it('falls back to AES-256-GCM dev-mode encryption when safeStorage is unavailable or omitted and decrypts across instances', async () => {
    const dir = await makeTempDir();
    const storageFilePath = path.join(dir, 'secrets-dev.json');
    const unavailableSafeStorage = createFakeSafeStorage(false);
    const geminiSecret = 'AIzaSy-dev-fallback-secret-000111';

    const store1 = new SecretStore({
      storageFilePath,
      safeStorage: unavailableSafeStorage,
      devMasterSecret: 'local-dev-master-passphrase',
    });

    await store1.setKey('gemini', geminiSecret);
    expect(unavailableSafeStorage.encryptCalls).toBe(0);

    const rawOnDisk = await fs.readFile(storageFilePath, 'utf8');
    expect(rawOnDisk).not.toContain(geminiSecret);

    const parsed = JSON.parse(rawOnDisk) as Record<
      string,
      { mode: string; iv: string; tag: string; data: string }
    >;
    expect(parsed.gemini.mode).toBe('dev-aes-gcm');
    expect(typeof parsed.gemini.iv).toBe('string');
    expect(typeof parsed.gemini.tag).toBe('string');
    expect(typeof parsed.gemini.data).toBe('string');

    // Fresh instance with safeStorage omitted and same devMasterSecret
    const store2 = new SecretStore({
      storageFilePath,
      devMasterSecret: 'local-dev-master-passphrase',
    });
    expect(await store2.getKey('gemini')).toBe(geminiSecret);

    // Tampered auth tag must fail authentication
    const tampered = structuredClone(parsed);
    const tagBuf = Buffer.from(tampered.gemini.tag, 'base64');
    tagBuf[0] ^= 0xff;
    tampered.gemini.tag = tagBuf.toString('base64');
    await fs.writeFile(storageFilePath, JSON.stringify(tampered), 'utf8');
    await expect(store2.getKey('gemini')).rejects.toThrow();
  });

  it('persists machine-local fallback dev key beside storageFilePath when devMasterSecret is omitted', async () => {
    const dir = await makeTempDir();
    const storageFilePath = path.join(dir, 'secrets-auto-key.json');
    const openrouterSecret = 'sk-or-v1-auto-key-secret-xyz';

    const store1 = new SecretStore({ storageFilePath });
    await store1.setKey('openrouter', openrouterSecret);

    const rawOnDisk = await fs.readFile(storageFilePath, 'utf8');
    expect(rawOnDisk).not.toContain(openrouterSecret);

    const store2 = new SecretStore({ storageFilePath });
    expect(await store2.getKey('openrouter')).toBe(openrouterSecret);
  });
});

describe('SidecarSupervisor', () => {
  it('spawns real ai-engine sidecar with 32-byte hex IDE_SIDECAR_TOKEN, executes health.ping, and stops cleanly', async () => {
    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: REAL_SIDECAR_ENTRY,
    });
    activeSupervisors.push(supervisor);

    expect(supervisor.getState()).toBe('stopped');
    await supervisor.start();
    expect(supervisor.getState()).toBe('ready');

    const health = await supervisor.request('health.ping', {});
    expect(health.ok).toBe(true);

    const routing = await supervisor.request('routing.getConfig', {});
    expect(routing.config).toBeDefined();

    await supervisor.stop();
    expect(supervisor.getState()).toBe('stopped');

    // Request after stop rejects
    await expect(supervisor.request('health.ping', {})).rejects.toThrow();
  });

  it('passes a fresh 32-byte hex token strictly via env.IDE_SIDECAR_TOKEN (never CLI args)', async () => {
    const dir = await makeTempDir();
    const recordFile = path.join(dir, 'spawn-records.jsonl');
    const fixtureScript = path.join(dir, 'inspect-token-sidecar.mjs');

    await fs.writeFile(
      fixtureScript,
      `
import fs from 'node:fs';
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

const token = process.env.IDE_SIDECAR_TOKEN || '';
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv: process.argv.slice(2), token }) + '\\n');

const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (raw) => {
      const reqMsg = JSON.parse(raw.toString('utf8'));
      if (reqMsg.method === 'health.ping') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: reqMsg.id, result: { ok: true } }));
      }
    });
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
process.on('SIGTERM', () => process.exit(0));
`,
      'utf8'
    );

    const sup = new SidecarSupervisor({ sidecarEntryPath: fixtureScript });
    activeSupervisors.push(sup);

    await sup.start();
    await expect(sup.request('health.ping', {})).resolves.toEqual({ ok: true });
    await sup.stop();

    await sup.start();
    await expect(sup.request('health.ping', {})).resolves.toEqual({ ok: true });
    await sup.stop();

    const lines = (await fs.readFile(recordFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { argv: string[]; token: string });

    expect(lines).toHaveLength(2);
    for (const rec of lines) {
      expect(rec.argv).toEqual([]);
      expect(rec.token).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(lines[0].token).not.toBe(lines[1].token);
  });

  it('rejects pending RPCs, emits synthetic chat.error for active chat.ask, restarts with bounded backoff, and enters failed after maxRestarts', async () => {
    const dir = await makeTempDir();
    const spawnLogFile = path.join(dir, 'crash-spawns.jsonl');
    const fixtureScript = path.join(dir, 'crashing-sidecar.mjs');

    // Fixture behavior per spawn count:
    // Spawn 1: becomes ready, handles chat.ask (streams nothing, keeps open) + hangs models.list, then exits(1) 60ms after models.list arrives.
    // Spawn 2..4: becomes ready, then exits(2) immediately after 20ms to exhaust maxRestarts: 3.
    await fs.writeFile(
      fixtureScript,
      `
import fs from 'node:fs';
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

let spawnIndex = 1;
try {
  const prev = fs.readFileSync(${JSON.stringify(spawnLogFile)}, 'utf8').trim().split('\\n').filter((l) => l.includes('"type":"spawn"'));
  spawnIndex = prev.length + 1;
} catch {}
fs.appendFileSync(${JSON.stringify(spawnLogFile)}, JSON.stringify({ type: 'spawn', spawnIndex, at: Date.now() }) + '\\n');

const crashWithCode = (code) => {
  fs.appendFileSync(${JSON.stringify(spawnLogFile)}, JSON.stringify({ type: 'exit', spawnIndex, at: Date.now() }) + '\\n');
  process.exit(code);
};

const token = process.env.IDE_SIDECAR_TOKEN || '';
const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (spawnIndex > 1) {
      setTimeout(() => crashWithCode(2), 20);
    }
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'chat.ask') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { requestId: msg.params.requestId } }));
      } else if (msg.method === 'chat.cancel') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { cancelled: true } }));
      } else if (msg.method === 'models.list') {
        // Hang RPC intentionally and crash mid-flight
        setTimeout(() => crashWithCode(1), 40);
      }
    });
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const notifications: RpcNotification[] = [];
    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      maxRestarts: 3,
      baseBackoffMs: 60,
      readyTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
    });
    activeSupervisors.push(supervisor);

    const unsubscribe = supervisor.onNotification((n) => {
      notifications.push(n);
    });

    await supervisor.start();
    expect(supervisor.getState()).toBe('ready');

    // Start two chats: cancel one so only active-req-1 should get synthetic chat.error
    await expect(
      supervisor.request('chat.ask', {
        requestId: 'active-req-1',
        workspaceRoot: dir,
        prompt: 'hello',
        fileMentions: [],
      })
    ).resolves.toEqual({ requestId: 'active-req-1' });

    await expect(
      supervisor.request('chat.ask', {
        requestId: 'cancelled-req-2',
        workspaceRoot: dir,
        prompt: 'cancel me',
        fileMentions: [],
      })
    ).resolves.toEqual({ requestId: 'cancelled-req-2' });

    await expect(
      supervisor.request('chat.cancel', { requestId: 'cancelled-req-2' })
    ).resolves.toEqual({ cancelled: true });

    // Send a request that hangs until the fixture exits non-zero
    const pendingModelsPromise = supervisor.request('models.list', {});
    await expect(pendingModelsPromise).rejects.toThrow();

    // Synthetic chat.error must have been emitted only for active-req-1
    await waitForCondition(() =>
      notifications.some(
        (n) => n.method === 'chat.error' && n.params.requestId === 'active-req-1'
      )
    );
    expect(
      notifications.filter((n) => n.method === 'chat.error')
    ).toHaveLength(1);
    const errNotif = notifications.find(
      (n) => n.method === 'chat.error'
    ) as Extract<RpcNotification, { method: 'chat.error' }>;
    expect(errNotif.params.requestId).toBe('active-req-1');
    expect(errNotif.params.message.length).toBeGreaterThan(0);

    // Wait for bounded restarts (3 restarts) to exhaust and transition to 'failed'
    await waitForCondition(() => supervisor.getState() === 'failed', 8_000);
    expect(supervisor.getState()).toBe('failed');

    const events = (await fs.readFile(spawnLogFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: 'spawn' | 'exit'; spawnIndex: number; at: number });

    const spawns = events.filter((e) => e.type === 'spawn');
    const exits = events.filter((e) => e.type === 'exit');

    // Initial spawn (1) + 3 restarts (2, 3, 4) = 4 total spawns
    expect(spawns).toHaveLength(4);
    expect(exits).toHaveLength(4);

    // Measure actual restart delay from each crash exit to the next spawn start:
    // ~60ms (attempt 0), ~120ms (attempt 1), ~240ms (attempt 2)
    const gap1 = spawns[1].at - exits[0].at;
    const gap2 = spawns[2].at - exits[1].at;
    const gap3 = spawns[3].at - exits[2].at;
    expect(gap2).toBeGreaterThan(gap1);
    expect(gap3).toBeGreaterThan(gap2);

    unsubscribe();
    await supervisor.stop();
    expect(supervisor.getState()).toBe('stopped');
  });

  it('clears tracked requestIds on chat.done and cancels pending restart timer when stop() is called during restarting', async () => {
    const dir = await makeTempDir();
    const spawnLogFile = path.join(dir, 'stop-during-restart.jsonl');
    const fixtureScript = path.join(dir, 'done-then-crash-sidecar.mjs');

    await fs.writeFile(
      fixtureScript,
      `
import fs from 'node:fs';
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

fs.appendFileSync(${JSON.stringify(spawnLogFile)}, 'spawn\\n');
const token = process.env.IDE_SIDECAR_TOKEN || '';
const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'chat.ask') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { requestId: msg.params.requestId } }));
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'chat.done',
          params: {
            requestId: msg.params.requestId,
            telemetry: {
              provider: 'openai',
              modelId: 'gpt-4o',
              inputTokens: 10,
              outputTokens: 5,
              contextWindow: 128000,
              estimatedCostUsd: 0.0001,
              latencyMs: 5,
              isLocal: false,
            },
          },
        }));
        setTimeout(() => process.exit(1), 20);
      }
    });
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const notifications: RpcNotification[] = [];
    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      maxRestarts: 3,
      baseBackoffMs: 500,
    });
    activeSupervisors.push(supervisor);
    supervisor.onNotification((n) => notifications.push(n));

    await supervisor.start();
    await supervisor.request('chat.ask', {
      requestId: 'completed-req',
      workspaceRoot: dir,
      prompt: 'hi',
      fileMentions: [],
    });

    await waitForCondition(() => supervisor.getState() === 'restarting');
    expect(notifications.some((n) => n.method === 'chat.done')).toBe(true);
    expect(notifications.some((n) => n.method === 'chat.error')).toBe(false);

    await supervisor.stop();
    expect(supervisor.getState()).toBe('stopped');

    // Wait past backoff window to prove pending restart timer was cancelled
    await new Promise((r) => setTimeout(r, 650));
    const lines = (await fs.readFile(spawnLogFile, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(supervisor.getState()).toBe('stopped');
  });

  it('drains child.stdout after ready line so heavy stdout logging does not deadlock the sidecar', async () => {
    const dir = await makeTempDir();
    const fixtureScript = path.join(dir, 'chatty-stdout-sidecar.mjs');

    await fs.writeFile(
      fixtureScript,
      `
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

const token = process.env.IDE_SIDECAR_TOKEN || '';
let drainedAllStdout = false;

const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'health.ping') {
        const respond = () => {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: drainedAllStdout } }));
        };
        if (drainedAllStdout) {
          respond();
          return;
        }
        // Write 4 MB (> OS pipe buffer) and only respond once stdout finishes flushing
        const chunk = 'x'.repeat(16 * 1024) + '\\n';
        let remaining = 256;
        const pump = () => {
          while (remaining > 0) {
            remaining -= 1;
            const ok = process.stdout.write(chunk);
            if (!ok) {
              process.stdout.once('drain', pump);
              return;
            }
          }
          drainedAllStdout = true;
          respond();
        };
        pump();
      }
    });
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      readyTimeoutMs: 5_000,
      requestTimeoutMs: 2_000,
    });
    activeSupervisors.push(supervisor);

    await supervisor.start();
    const res = await supervisor.request('health.ping', {});
    expect(res).toEqual({ ok: true });
    await supervisor.stop();
  });

  it('does not resurrect restart loop when stop() is called during failed restart cleanup', async () => {
    const dir = await makeTempDir();
    const spawnLogFile = path.join(dir, 'stop-during-cleanup.jsonl');
    const restartFailedMarker = path.join(dir, 'restart-failed.marker');
    const fixtureScript = path.join(dir, 'fail-restart-cleanup-sidecar.mjs');

    // Spawn 1: connects cleanly then crashes after 20ms to enter restarting.
    // Spawn 2: prints ready line, writes marker right before rejecting WS upgrade (HTTP 500)
    // so #spawnAndConnect rejects into .catch -> #cleanupActiveProcess().
    await fs.writeFile(
      fixtureScript,
      `
import fs from 'node:fs';
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

let spawnIndex = 1;
try {
  const prev = fs.readFileSync(${JSON.stringify(spawnLogFile)}, 'utf8').trim().split('\\n').filter(Boolean);
  spawnIndex = prev.length + 1;
} catch {}
fs.appendFileSync(${JSON.stringify(spawnLogFile)}, JSON.stringify({ spawnIndex }) + '\\n');

const token = process.env.IDE_SIDECAR_TOKEN || '';
const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (spawnIndex >= 2) {
    fs.writeFileSync(${JSON.stringify(restartFailedMarker)}, 'rejected');
    socket.write('HTTP/1.1 500 Internal Server Error\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    setTimeout(() => process.exit(1), 20);
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      maxRestarts: 3,
      baseBackoffMs: 25,
    });
    activeSupervisors.push(supervisor);

    const markerCreated = new Promise<void>((resolve) => {
      const watcher = watch(dir, (_event, filename) => {
        if (filename === 'restart-failed.marker' || existsSync(restartFailedMarker)) {
          watcher.close();
          resolve();
        }
      });
      if (existsSync(restartFailedMarker)) {
        watcher.close();
        resolve();
      }
    });

    await supervisor.start();

    // Wait immediately (via fs.watch) until Spawn 2 rejects the WS upgrade
    await markerCreated;

    await supervisor.stop();
    expect(supervisor.getState()).toBe('stopped');

    await new Promise((r) => setTimeout(r, 250));
    expect(supervisor.getState()).toBe('stopped');
    const spawns = (await fs.readFile(spawnLogFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(spawns).toHaveLength(2);
  });

  it('buildSidecarSpawnEnv sets ELECTRON_RUN_AS_NODE=1 only when running Electron binary as nodePath', () => {
    const token = 'deadbeef'.repeat(8);

    const electronDefaultEnv = buildSidecarSpawnEnv(
      { PATH: '/usr/bin' },
      '/Applications/OpenCursor.app/Contents/MacOS/OpenCursor',
      '/Applications/OpenCursor.app/Contents/MacOS/OpenCursor',
      { node: '20.18.0', electron: '34.0.0' },
      token
    );
    expect(electronDefaultEnv.IDE_SIDECAR_TOKEN).toBe(token);
    expect(electronDefaultEnv.ELECTRON_RUN_AS_NODE).toBe('1');

    const plainNodeEnv = buildSidecarSpawnEnv(
      { PATH: '/usr/bin' },
      '/usr/local/bin/node',
      '/usr/local/bin/node',
      { node: '22.0.0' },
      token
    );
    expect(plainNodeEnv.IDE_SIDECAR_TOKEN).toBe(token);
    expect(plainNodeEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();

    const customNodeInElectronEnv = buildSidecarSpawnEnv(
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '0' },
      '/usr/local/bin/node',
      '/Applications/OpenCursor.app/Contents/MacOS/OpenCursor',
      { node: '20.18.0', electron: '34.0.0' },
      token
    );
    expect(customNodeInElectronEnv.IDE_SIDECAR_TOKEN).toBe(token);
    expect(customNodeInElectronEnv.ELECTRON_RUN_AS_NODE).toBe('0');
  });

  it('fires onDidReady on initial start and again on crash-recovery restart', async () => {
    const dir = await makeTempDir();
    const spawnLogFile = path.join(dir, 'ready-restart.jsonl');
    const fixtureScript = path.join(dir, 'recovering-sidecar.mjs');

    await fs.writeFile(
      fixtureScript,
      `
import fs from 'node:fs';
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

let spawnIndex = 1;
try {
  const prev = fs.readFileSync(${JSON.stringify(spawnLogFile)}, 'utf8').trim().split('\\n').filter(Boolean);
  spawnIndex = prev.length + 1;
} catch {}
fs.appendFileSync(${JSON.stringify(spawnLogFile)}, JSON.stringify({ spawnIndex }) + '\\n');

const token = process.env.IDE_SIDECAR_TOKEN || '';
const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (spawnIndex === 1) {
      setTimeout(() => process.exit(1), 25);
    }
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.method === 'health.ping') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
      }
    });
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      maxRestarts: 2,
      baseBackoffMs: 40,
    });
    activeSupervisors.push(supervisor);

    const observedStates: SidecarState[] = [];
    const unsub = supervisor.onDidReady(() => {
      observedStates.push(supervisor.getState());
    });

    await supervisor.start();
    expect(observedStates).toEqual(['ready']);

    await waitForCondition(() => observedStates.length >= 2, 5_000);
    expect(observedStates).toEqual(['ready', 'ready']);
    await expect(supervisor.request('health.ping', {})).resolves.toEqual({
      ok: true,
    });

    unsub();
    await supervisor.stop();
  });

  it('preserves stopped state when stop() is called during failed start() cleanup and awaits child termination', async () => {
    const dir = await makeTempDir();
    const fixtureScript = path.join(dir, 'fail-start-cleanup-sidecar.mjs');

    await fs.writeFile(
      fixtureScript,
      `
import http from 'node:http';
const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
server.on('upgrade', (_req, socket) => {
  socket.write('HTTP/1.1 500 Internal Server Error\\r\\n\\r\\n');
  socket.destroy();
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      maxRestarts: 0,
    });
    activeSupervisors.push(supervisor);

    let cleanupKillStarted = false;
    let delayedExitCompleted = false;
    let spawnedChild: ChildProcess | null = null;
    const originalKill = ChildProcess.prototype.kill;
    const killSpy = vi
      .spyOn(ChildProcess.prototype, 'kill')
      .mockImplementation(function (this: ChildProcess, signal?: NodeJS.Signals | number) {
        spawnedChild = this;
        if (signal === 'SIGTERM' && !cleanupKillStarted) {
          cleanupKillStarted = true;
          setTimeout(() => {
            delayedExitCompleted = true;
            originalKill.call(this, 'SIGKILL');
          }, 100);
          return true;
        }
        return originalKill.call(this, signal);
      });

    try {
      const startPromise = supervisor.start();
      const startHandled = startPromise.catch((err: unknown) => err);

      await waitForCondition(() => cleanupKillStarted, 5_000);

      await supervisor.stop();
      expect(delayedExitCompleted).toBe(true);
      expect(supervisor.getState()).toBe('stopped');

      const startErr = await startHandled;
      expect(startErr).toBeInstanceOf(Error);
      expect(supervisor.getState()).toBe('stopped');
      expect(
        spawnedChild !== null &&
          ((spawnedChild as ChildProcess).exitCode !== null ||
            (spawnedChild as ChildProcess).signalCode !== null)
      ).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('stop() awaits pending child termination triggered by unexpected disconnect', async () => {
    const dir = await makeTempDir();
    const fixtureScript = path.join(dir, 'ws-drop-stay-alive-sidecar.mjs');

    await fs.writeFile(
      fixtureScript,
      `
import http from 'node:http';
const wsMod = await import(${JSON.stringify(WS_MODULE_URL)});
const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default?.WebSocketServer;

const token = process.env.IDE_SIDECAR_TOKEN || '';
const server = http.createServer((_req, res) => {
  res.writeHead(426);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    socket.write('HTTP/1.1 401 Unauthorized\\r\\n\\r\\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    setTimeout(() => ws.close(1011, 'drop'), 20);
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ ready: true, host: '127.0.0.1', port: addr.port }) + '\\n');
});
`,
      'utf8'
    );

    const supervisor = new SidecarSupervisor({
      sidecarEntryPath: fixtureScript,
      maxRestarts: 2,
      baseBackoffMs: 500,
    });
    activeSupervisors.push(supervisor);

    let terminationStarted = false;
    let delayedExitCompleted = false;
    let terminatedChild: ChildProcess | null = null;
    const originalKill = ChildProcess.prototype.kill;
    const killSpy = vi
      .spyOn(ChildProcess.prototype, 'kill')
      .mockImplementation(function (this: ChildProcess, signal?: NodeJS.Signals | number) {
        terminatedChild = this;
        if (signal === 'SIGTERM' && !terminationStarted) {
          terminationStarted = true;
          setTimeout(() => {
            delayedExitCompleted = true;
            originalKill.call(this, 'SIGKILL');
          }, 120);
          return true;
        }
        return originalKill.call(this, signal);
      });

    try {
      await supervisor.start();
      await waitForCondition(
        () => terminationStarted && supervisor.getState() === 'restarting',
        5_000
      );
      expect(delayedExitCompleted).toBe(false);

      await supervisor.stop();
      expect(delayedExitCompleted).toBe(true);
      expect(supervisor.getState()).toBe('stopped');
      expect(
        terminatedChild !== null &&
          ((terminatedChild as ChildProcess).exitCode !== null ||
            (terminatedChild as ChildProcess).signalCode !== null)
      ).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });
});
