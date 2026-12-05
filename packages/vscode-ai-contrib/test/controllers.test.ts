import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  LocalProviderStatus,
  ModelDescriptor,
  ProviderId,
  RoutingConfig,
  RpcMethod,
  RpcNotification,
  RpcParams,
  RpcResult,
  TurnTelemetry,
} from '@ide/ai-protocol';
import { AskController } from '../src/ask-controller.js';
import { ModelsController } from '../src/models-controller.js';
import { SecretStore } from '../src/secret-store.js';
import type { SidecarClientLike } from '../src/sidecar-supervisor.js';
import {
  type Disposable,
  type WorkbenchHostAdapter,
  registerAiWorkbenchContribution,
  renderAskSidebarHtml,
  renderModelsDrawerHtml,
} from '../src/workbench-registration.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-ai-ctrl-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

interface RecordedRpcCall {
  method: RpcMethod;
  params: unknown;
}

class FakeSidecarClient implements SidecarClientLike {
  readonly calls: RecordedRpcCall[] = [];
  readonly #listeners = new Set<(n: RpcNotification) => void>();
  readonly #readyListeners = new Set<() => void>();

  readonly credentials = new Map<ProviderId, string | null>();
  readonly baseUrls = new Map<ProviderId, string | undefined>();
  routing: RoutingConfig = {
    default: null,
    tab: null,
    inline: null,
    agent: null,
    embeddings: null,
  };
  cloudModelsByProvider = new Map<ProviderId, ModelDescriptor[]>();
  localModels: ModelDescriptor[] = [];
  localStatuses: LocalProviderStatus[] = [
    {
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      reachable: false,
      modelCount: 0,
    },
  ];
  testConnectionResultOverride: Partial<
    Record<ProviderId, { ok: boolean; models: ModelDescriptor[]; error?: string }>
  > = {};
  cancelledRequestIds: string[] = [];
  failChatAskError: Error | null = null;

  onNotification(listener: (n: RpcNotification) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emit(notification: RpcNotification): void {
    for (const listener of Array.from(this.#listeners)) {
      listener(notification);
    }
  }

  onDidReady(listener: () => void): () => void {
    this.#readyListeners.add(listener);
    return () => {
      this.#readyListeners.delete(listener);
    };
  }

  emitReady(): void {
    for (const listener of Array.from(this.#readyListeners)) {
      listener();
    }
  }

  simulateRestartWipe(): void {
    this.credentials.clear();
    this.baseUrls.clear();
    this.cloudModelsByProvider.clear();
    this.routing = {
      default: null,
      tab: null,
      inline: null,
      agent: null,
      embeddings: null,
    };
    this.calls.length = 0;
    this.emitReady();
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  get readyListenerCount(): number {
    return this.#readyListeners.size;
  }

  async request<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>
  ): Promise<RpcResult<M>> {
    this.calls.push({ method, params });

    switch (method) {
      case 'providers.setCredentials': {
        const p = params as RpcParams<'providers.setCredentials'>;
        this.credentials.set(p.provider, p.apiKey);
        if (p.baseUrl !== undefined) {
          this.baseUrls.set(p.provider, p.baseUrl);
        }
        if (p.apiKey === null) {
          this.baseUrls.delete(p.provider);
          this.cloudModelsByProvider.delete(p.provider);
        }
        return { ok: true } as RpcResult<M>;
      }

      case 'providers.testConnection': {
        const p = params as RpcParams<'providers.testConnection'>;
        const override = this.testConnectionResultOverride[p.provider];
        if (override) {
          if (override.ok) {
            this.cloudModelsByProvider.set(p.provider, override.models);
          }
          return override as RpcResult<M>;
        }
        const models: ModelDescriptor[] = [
          {
            id: p.provider === 'anthropic' ? 'claude-sonnet-4' : `${p.provider}-default`,
            provider: p.provider,
            displayName:
              p.provider === 'anthropic' ? 'Claude Sonnet 4' : `${p.provider} Default`,
            contextWindow: 200_000,
            isLocal: false,
          },
        ];
        this.cloudModelsByProvider.set(p.provider, models);
        return { ok: true, models } as RpcResult<M>;
      }

      case 'providers.discoverLocal': {
        return {
          models: this.localModels,
          statuses: this.localStatuses,
        } as RpcResult<M>;
      }

      case 'models.list': {
        const cloudModels = Array.from(this.cloudModelsByProvider.values()).flat();
        return {
          models: [...cloudModels, ...this.localModels],
          localStatuses: this.localStatuses,
        } as RpcResult<M>;
      }

      case 'routing.getConfig': {
        return { config: { ...this.routing } } as RpcResult<M>;
      }

      case 'routing.setConfig': {
        const p = params as RpcParams<'routing.setConfig'>;
        this.routing = { ...this.routing, ...p.config };
        return { config: { ...this.routing } } as RpcResult<M>;
      }

      case 'chat.ask': {
        if (this.failChatAskError) {
          throw this.failChatAskError;
        }
        const p = params as RpcParams<'chat.ask'>;
        return { requestId: p.requestId } as RpcResult<M>;
      }

      case 'chat.cancel': {
        const p = params as RpcParams<'chat.cancel'>;
        this.cancelledRequestIds.push(p.requestId);
        return { cancelled: true } as RpcResult<M>;
      }

      default:
        throw new Error(`Unexpected RPC method: ${method}`);
    }
  }
}

describe('ModelsController', () => {
  it('initializes from encrypted SecretStore, injects credentials, loads routing/models, and never leaks raw keys', async () => {
    const dir = await makeTempDir();
    const secretStore = new SecretStore({
      storageFilePath: path.join(dir, 'secrets.json'),
      devMasterSecret: 'test-master-secret',
    });
    const rawOpenAiKey = 'sk-openai-top-secret-value-111';
    await secretStore.setKey('openai', rawOpenAiKey);

    const sidecar = new FakeSidecarClient();
    sidecar.cloudModelsByProvider.set('openai', [
      {
        id: 'gpt-4o',
        provider: 'openai',
        displayName: 'GPT-4o',
        contextWindow: 128_000,
        isLocal: false,
      },
    ]);
    sidecar.routing = {
      default: { provider: 'openai', modelId: 'gpt-4o' },
      tab: null,
      inline: null,
      agent: null,
      embeddings: null,
    };

    const controller = new ModelsController(secretStore, sidecar);
    let changeEvents = 0;
    const unsub = controller.onDidChange(() => {
      changeEvents += 1;
    });

    await controller.initialize();

    expect(sidecar.credentials.get('openai')).toBe(rawOpenAiKey);
    expect(sidecar.calls.map((c) => c.method)).toEqual([
      'providers.setCredentials',
      'routing.getConfig',
      'models.list',
    ]);

    const state = controller.getState();
    expect(state.configuredProviders).toEqual(['openai']);
    expect(state.models.map((m) => m.id)).toEqual(['gpt-4o']);
    expect(state.routing.default).toEqual({ provider: 'openai', modelId: 'gpt-4o' });
    expect(controller.getStatusBarLabel()).toContain('gpt-4o');
    expect(state.statusBarLabel).toBe(controller.getStatusBarLabel());
    expect(JSON.stringify(state)).not.toContain(rawOpenAiKey);
    expect(changeEvents).toBe(1);

    unsub();
  });

  it('saveApiKeyAndTest persists encrypted key, tests connection, updates models, and setRoleModel updates routing and status bar', async () => {
    const dir = await makeTempDir();
    const storageFilePath = path.join(dir, 'secrets.json');
    const secretStore = new SecretStore({
      storageFilePath,
      devMasterSecret: 'test-master-secret',
    });
    const sidecar = new FakeSidecarClient();
    const controller = new ModelsController(secretStore, sidecar);
    await controller.initialize();

    const anthropicKey = 'sk-ant-secret-key-999888';
    const testRes = await controller.saveApiKeyAndTest(
      'anthropic',
      anthropicKey,
      'https://api.anthropic.com'
    );

    expect(testRes.ok).toBe(true);
    expect(testRes.models.some((m) => m.id === 'claude-sonnet-4')).toBe(true);
    expect(await secretStore.getKey('anthropic')).toBe(anthropicKey);
    const onDisk = await fs.readFile(storageFilePath, 'utf8');
    expect(onDisk).not.toContain(anthropicKey);

    expect(sidecar.calls.map((c) => c.method)).toContain('providers.setCredentials');
    expect(sidecar.calls.map((c) => c.method)).toContain('providers.testConnection');
    expect(controller.getState().configuredProviders).toContain('anthropic');
    expect(controller.getState().models.some((m) => m.id === 'claude-sonnet-4')).toBe(
      true
    );
    expect(JSON.stringify(controller.getState())).not.toContain(anthropicKey);

    const routing = await controller.setRoleModel(
      'agent',
      'anthropic',
      'claude-sonnet-4'
    );
    expect(routing.agent).toEqual({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4',
    });
    expect(controller.getState().routing.agent).toEqual({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4',
    });
    expect(controller.getStatusBarLabel()).toContain('claude-sonnet-4');
  });

  it('removeApiKey deletes persisted secret, clears sidecar credentials, and refreshes models', async () => {
    const dir = await makeTempDir();
    const secretStore = new SecretStore({
      storageFilePath: path.join(dir, 'secrets.json'),
      devMasterSecret: 'test-master-secret',
    });
    const sidecar = new FakeSidecarClient();
    const controller = new ModelsController(secretStore, sidecar);
    await controller.initialize();

    await controller.saveApiKeyAndTest('openai', 'sk-openai-temp-123');
    expect(controller.getState().configuredProviders).toEqual(['openai']);
    expect(controller.getState().models).toHaveLength(1);

    await controller.removeApiKey('openai');
    expect(await secretStore.getKey('openai')).toBeNull();
    expect(sidecar.credentials.get('openai')).toBeNull();
    expect(controller.getState().configuredProviders).toEqual([]);
    expect(controller.getState().models).toEqual([]);
  });

  it('refreshLocalModels calls providers.discoverLocal and updates localStatuses and local models while preserving cloud models', async () => {
    const dir = await makeTempDir();
    const secretStore = new SecretStore({
      storageFilePath: path.join(dir, 'secrets.json'),
      devMasterSecret: 'test-master-secret',
    });
    const sidecar = new FakeSidecarClient();
    sidecar.cloudModelsByProvider.set('openai', [
      {
        id: 'gpt-4o',
        provider: 'openai',
        displayName: 'GPT-4o',
        contextWindow: 128_000,
        isLocal: false,
      },
    ]);

    const controller = new ModelsController(secretStore, sidecar);
    await controller.initialize();

    sidecar.localStatuses = [
      {
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        reachable: true,
        modelCount: 1,
      },
    ];
    sidecar.localModels = [
      {
        id: 'qwen2.5-coder:7b',
        provider: 'ollama',
        displayName: 'qwen2.5-coder:7b',
        isLocal: true,
      },
    ];

    const statuses = await controller.refreshLocalModels();
    expect(statuses).toEqual(sidecar.localStatuses);
    expect(sidecar.calls.at(-1)?.method).toBe('providers.discoverLocal');
    expect(controller.getState().localStatuses).toEqual(sidecar.localStatuses);
    expect(controller.getState().models.map((m) => m.id)).toEqual([
      'gpt-4o',
      'qwen2.5-coder:7b',
    ]);
  });

  it('rejects blank apiKey before touching SecretStore and omits empty/whitespace baseUrl on providers.setCredentials', async () => {
    const dir = await makeTempDir();
    const secretStore = new SecretStore({
      storageFilePath: path.join(dir, 'secrets.json'),
      devMasterSecret: 'test-master-secret',
    });
    const sidecar = new FakeSidecarClient();
    const controller = new ModelsController(secretStore, sidecar);
    await controller.initialize();
    sidecar.calls.length = 0;

    await expect(controller.saveApiKeyAndTest('openai', '   ')).rejects.toThrow(
      'API key must not be empty'
    );
    expect(await secretStore.getKey('openai')).toBeNull();
    expect(await secretStore.listConfiguredProviders()).toEqual([]);
    expect(sidecar.calls).toEqual([]);

    await controller.saveApiKeyAndTest('openai', '  sk-trimmed-key-123  ', '');
    await controller.saveApiKeyAndTest('anthropic', 'sk-ant-456', '   ');

    const setCredCalls = sidecar.calls.filter(
      (c) => c.method === 'providers.setCredentials'
    );
    expect(setCredCalls).toHaveLength(2);
    expect(setCredCalls[0].params).toEqual({
      provider: 'openai',
      apiKey: 'sk-trimmed-key-123',
    });
    expect(
      Object.prototype.hasOwnProperty.call(setCredCalls[0].params, 'baseUrl')
    ).toBe(false);
    expect(setCredCalls[1].params).toEqual({
      provider: 'anthropic',
      apiKey: 'sk-ant-456',
    });
    expect(
      Object.prototype.hasOwnProperty.call(setCredCalls[1].params, 'baseUrl')
    ).toBe(false);
    expect(await secretStore.getKey('openai')).toBe('sk-trimmed-key-123');
  });

  it('replays credentials, remembered baseUrls, and routing automatically on sidecar onDidReady after initialize() until dispose()', async () => {
    const dir = await makeTempDir();
    const secretStore = new SecretStore({
      storageFilePath: path.join(dir, 'secrets.json'),
      devMasterSecret: 'test-master-secret',
    });
    const sidecar = new FakeSidecarClient();
    const controller = new ModelsController(secretStore, sidecar);

    // Before initialize(), onDidReady must not trigger background resync
    sidecar.emitReady();
    expect(sidecar.calls).toEqual([]);

    await controller.initialize();
    await controller.saveApiKeyAndTest(
      'custom',
      'sk-custom-key-555',
      ' https://llm.internal/v1 '
    );
    await controller.saveApiKeyAndTest('openai', 'sk-openai-key-777');
    await controller.setRoleModel('agent', 'custom', 'custom-default');

    let changeNotifications = 0;
    controller.onDidChange(() => {
      changeNotifications += 1;
    });

    // Simulate sidecar crash-recovery wipe and ready transition
    sidecar.simulateRestartWipe();

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2_000;
      const poll = () => {
        if (sidecar.calls.some((c) => c.method === 'models.list')) {
          resolve();
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error('Timed out waiting for ModelsController resync'));
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });

    expect(sidecar.credentials.get('custom')).toBe('sk-custom-key-555');
    expect(sidecar.baseUrls.get('custom')).toBe('https://llm.internal/v1');
    expect(sidecar.credentials.get('openai')).toBe('sk-openai-key-777');
    expect(sidecar.baseUrls.get('openai')).toBeUndefined();
    expect(sidecar.routing.agent).toEqual({
      provider: 'custom',
      modelId: 'custom-default',
    });
    expect(sidecar.calls.map((c) => c.method)).toEqual([
      'providers.setCredentials',
      'providers.setCredentials',
      'routing.setConfig',
      'models.list',
    ]);
    expect(changeNotifications).toBeGreaterThanOrEqual(1);

    controller.dispose();
    expect(sidecar.readyListenerCount).toBe(0);

    sidecar.simulateRestartWipe();
    await new Promise((r) => setTimeout(r, 30));
    expect(sidecar.calls).toEqual([]);
  });
});

describe('AskController', () => {
  it('streams chat.delta, records chat.warning, completes on chat.done with telemetry and session totals', async () => {
    const sidecar = new FakeSidecarClient();
    const ask = new AskController(sidecar);
    let changeCount = 0;
    const unsub = ask.onDidChange(() => {
      changeCount += 1;
    });

    const requestId = await ask.sendPrompt({
      workspaceRoot: '/workspace/demo',
      prompt: 'Explain @src/app.ts',
      fileMentions: ['src/app.ts'],
      role: 'agent',
    });

    expect(typeof requestId).toBe('string');
    expect(requestId.length).toBeGreaterThan(0);
    expect(sidecar.calls[0]).toEqual({
      method: 'chat.ask',
      params: {
        requestId,
        workspaceRoot: '/workspace/demo',
        prompt: 'Explain @src/app.ts',
        fileMentions: ['src/app.ts'],
        role: 'agent',
      },
    });

    // Unrelated notification must be ignored
    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId: 'other-request', textDelta: 'IGNORED' },
    });

    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.warning',
      params: { requestId, message: 'Skipped large binary file' },
    });
    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId, textDelta: 'Hello ' },
    });
    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId, textDelta: 'world!' },
    });

    const midTranscript = ask.getTranscript();
    expect(midTranscript).toHaveLength(1);
    expect(midTranscript[0].status).toBe('streaming');
    expect(midTranscript[0].responseText).toBe('Hello world!');
    expect(midTranscript[0].warnings).toEqual(['Skipped large binary file']);

    const telemetry: TurnTelemetry = {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4',
      inputTokens: 1_500,
      outputTokens: 500,
      contextWindow: 200_000,
      estimatedCostUsd: 0.012,
      latencyMs: 420,
      isLocal: false,
    };

    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.done',
      params: { requestId, telemetry },
    });

    const doneTranscript = ask.getTranscript();
    expect(doneTranscript[0].status).toBe('done');
    expect(doneTranscript[0].telemetry).toEqual(telemetry);

    expect(ask.getSessionTotals()).toEqual({
      totalTokens: 2_000,
      totalCostUsd: 0.012,
      contextFillRatio: 2_000 / 200_000,
    });
    expect(changeCount).toBeGreaterThanOrEqual(4);

    unsub();
    ask.dispose();
  });

  it('handles chat.error and cancels active streaming turns via chat.cancel', async () => {
    const sidecar = new FakeSidecarClient();
    const ask = new AskController(sidecar);

    const req1 = await ask.sendPrompt({
      workspaceRoot: '/workspace/demo',
      prompt: 'First prompt',
      fileMentions: [],
    });

    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.error',
      params: { requestId: req1, message: 'Provider rate limit exceeded', code: 429 },
    });

    expect(ask.getTranscript()[0]).toMatchObject({
      requestId: req1,
      status: 'error',
      error: 'Provider rate limit exceeded',
    });

    const req2 = await ask.sendPrompt({
      workspaceRoot: '/workspace/demo',
      prompt: 'Second prompt',
      fileMentions: [],
    });
    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId: req2, textDelta: 'Partial...' },
    });

    await ask.cancelActive();
    expect(sidecar.cancelledRequestIds).toEqual([req2]);
    expect(ask.getTranscript()[1]).toMatchObject({
      requestId: req2,
      status: 'cancelled',
      responseText: 'Partial...',
    });

    // Late notifications after cancellation should be ignored
    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId: req2, textDelta: 'LATE' },
    });
    expect(ask.getTranscript()[1].responseText).toBe('Partial...');

    const req3 = await ask.sendPrompt({
      workspaceRoot: '/workspace/demo',
      prompt: 'Third prompt',
      fileMentions: [],
    });

    ask.dispose();
    expect(sidecar.listenerCount).toBe(0);

    await ask.cancelActive();
    expect(sidecar.cancelledRequestIds).toEqual([req2]);
    expect(ask.getTranscript()[2]).toMatchObject({
      requestId: req3,
      status: 'streaming',
    });
  });
});

describe('registerAiWorkbenchContribution', () => {
  it('registers commands, updates status bar, renders themed HTML without raw API keys, and cleans up on dispose', async () => {
    const dir = await makeTempDir();
    const secretStore = new SecretStore({
      storageFilePath: path.join(dir, 'secrets.json'),
      devMasterSecret: 'test-master-secret',
    });
    const rawSecret = 'sk-ant-never-render-in-html-777';
    const sidecar = new FakeSidecarClient();
    const modelsController = new ModelsController(secretStore, sidecar);
    const askController = new AskController(sidecar);
    await modelsController.initialize();
    await modelsController.saveApiKeyAndTest('anthropic', rawSecret);

    const registeredCommands = new Map<string, () => void | Promise<void>>();
    const disposedItems: string[] = [];
    let statusBarText = '';
    let modelsHtml = '';
    let askHtml = '';
    let modelsReveals = 0;
    let askReveals = 0;

    const host: WorkbenchHostAdapter = {
      modelsController,
      askController,
      registerCommand(id, handler): Disposable {
        registeredCommands.set(id, handler);
        return {
          dispose() {
            registeredCommands.delete(id);
            disposedItems.push(`cmd:${id}`);
          },
        };
      },
      createStatusBarItem(options) {
        statusBarText = options.text;
        return {
          update(text) {
            statusBarText = text;
          },
          dispose() {
            disposedItems.push('statusBar');
          },
        };
      },
      createModelsDrawerView() {
        return {
          setHtml(html) {
            modelsHtml = html;
          },
          reveal() {
            modelsReveals += 1;
          },
          dispose() {
            disposedItems.push('modelsView');
          },
        };
      },
      createAskSidebarView() {
        return {
          setHtml(html) {
            askHtml = html;
          },
          reveal() {
            askReveals += 1;
          },
          dispose() {
            disposedItems.push('askView');
          },
        };
      },
    };

    const contrib = registerAiWorkbenchContribution(host);
    expect(sidecar.readyListenerCount).toBe(1);

    expect(Array.from(registeredCommands.keys()).sort()).toEqual([
      'ai.openAskSidebar',
      'ai.openModelsDrawer',
      'ai.refreshLocalModels',
    ]);

    await registeredCommands.get('ai.openModelsDrawer')?.();
    await registeredCommands.get('ai.openAskSidebar')?.();
    expect(modelsReveals).toBe(1);
    expect(askReveals).toBe(1);

    await modelsController.setRoleModel('agent', 'anthropic', 'claude-sonnet-4');
    expect(statusBarText).toContain('claude-sonnet-4');

    sidecar.localStatuses = [
      {
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        reachable: true,
        modelCount: 1,
      },
    ];
    await registeredCommands.get('ai.refreshLocalModels')?.();
    expect(sidecar.calls.some((c) => c.method === 'providers.discoverLocal')).toBe(true);

    const reqId = await askController.sendPrompt({
      workspaceRoot: '/repo',
      prompt: 'Check <script>alert(1)</script>',
      fileMentions: ['src/index.ts'],
    });
    sidecar.emit({
      jsonrpc: '2.0',
      method: 'chat.delta',
      params: { requestId: reqId, textDelta: 'Safe reply' },
    });

    expect(modelsHtml).toContain('--vscode-editor-background');
    expect(modelsHtml).toContain('--vscode-editor-foreground');
    expect(modelsHtml).toContain('claude-sonnet-4');
    expect(modelsHtml).not.toContain(rawSecret);

    expect(askHtml).toContain('--vscode-editor-background');
    expect(askHtml).toContain('Safe reply');
    expect(askHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(askHtml).not.toContain('<script>alert(1)</script>');
    expect(askHtml).not.toContain(rawSecret);

    // Direct pure HTML helpers also produce themed, secret-free HTML
    expect(renderModelsDrawerHtml(modelsController.getState())).not.toContain(rawSecret);
    expect(
      renderAskSidebarHtml(
        askController.getTranscript(),
        askController.getSessionTotals()
      )
    ).toContain('--vscode-sideBar-background');

    contrib.dispose();
    // Idempotent second dispose
    contrib.dispose();
    expect(sidecar.readyListenerCount).toBe(0);

    expect(registeredCommands.size).toBe(0);
    expect(disposedItems).toEqual(
      expect.arrayContaining([
        'cmd:ai.openModelsDrawer',
        'cmd:ai.openAskSidebar',
        'cmd:ai.refreshLocalModels',
        'statusBar',
        'modelsView',
        'askView',
      ])
    );

    const statusBarSnapshot = statusBarText;
    await modelsController.setRoleModel('agent', 'anthropic', 'claude-opus-4');
    expect(statusBarText).toBe(statusBarSnapshot);

    askController.dispose();
  });
});
