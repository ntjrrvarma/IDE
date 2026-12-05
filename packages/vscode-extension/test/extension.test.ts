import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SidecarSupervisor } from '@ide/vscode-ai-contrib';
import {
  VscodeSecretStore,
  type VscodeMementoLike,
  type VscodeSecretStorageLike,
} from '../src/vscode-secret-store.js';
import {
  createNonce,
  renderAskWebviewHtml,
  renderModelsWebviewHtml,
} from '../src/webviews.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, '..');

function createFakeVscodeStorage(): {
  secrets: VscodeSecretStorageLike;
  globalState: VscodeMementoLike;
  rawSecrets: Map<string, string>;
  rawState: Map<string, unknown>;
} {
  const rawSecrets = new Map<string, string>();
  const rawState = new Map<string, unknown>();

  return {
    rawSecrets,
    rawState,
    secrets: {
      async get(key: string) {
        return rawSecrets.get(key);
      },
      async store(key: string, value: string) {
        rawSecrets.set(key, value);
      },
      async delete(key: string) {
        rawSecrets.delete(key);
      },
    },
    globalState: {
      get<T>(key: string) {
        return rawState.get(key) as T | undefined;
      },
      async update(key: string, value: unknown) {
        rawState.set(key, value);
      },
    },
  };
}

describe('VscodeSecretStore', () => {
  it('stores API keys strictly in SecretStorage and never in globalState', async () => {
    const { secrets, globalState, rawState } = createFakeVscodeStorage();
    const store = new VscodeSecretStore(secrets, globalState);

    await store.setKey('openai', 'sk-secret-key-123');
    expect(await store.getKey('openai')).toBe('sk-secret-key-123');
    expect(await store.listConfiguredProviders()).toEqual(['openai']);
    expect(JSON.stringify([...rawState.entries()])).not.toContain('sk-secret-key-123');

    await store.deleteKey('openai');
    expect(await store.getKey('openai')).toBeNull();
    expect(await store.listConfiguredProviders()).toEqual([]);
  });

  it('persists non-secret provider baseUrls and RoutingConfig safely', async () => {
    const { secrets, globalState } = createFakeVscodeStorage();
    const store = new VscodeSecretStore(secrets, globalState);

    await store.saveBaseUrl('custom', '  https://my-proxy.example/v1  ');
    expect(store.getSavedBaseUrls()).toEqual({ custom: 'https://my-proxy.example/v1' });

    await store.saveRouting({
      default: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
      tab: null,
      inline: null,
      agent: null,
      embeddings: null,
    });
    expect(store.getSavedRouting()?.default).toEqual({
      provider: 'ollama',
      modelId: 'qwen2.5-coder:7b',
    });
  });
});

describe('Extension Webviews', () => {
  it('renders CSP-hardened Ask and Models webviews using VS Code CSS variables', () => {
    const nonce = createNonce();
    const askHtml = renderAskWebviewHtml(nonce, 'Ctrl+Enter');
    const modelsHtml = renderModelsWebviewHtml(nonce);

    expect(askHtml).toContain(`script-src 'nonce-${nonce}'`);
    expect(askHtml).toContain('acquireVsCodeApi()');
    expect(askHtml).toContain('--vscode-editor-background');
    expect(askHtml).toContain('Ctrl+Enter');

    expect(modelsHtml).toContain(`script-src 'nonce-${nonce}'`);
    expect(modelsHtml).toContain('acquireVsCodeApi()');
    expect(modelsHtml).toContain('Local LLMs (Auto-Detected)');
    expect(modelsHtml).toContain('Cloud BYOK API Keys (OS Keychain)');
  });
});

describe('Bundled self-contained sidecar (dist/sidecar.mjs)', () => {
  it('boots via SidecarSupervisor, passes health.ping and local discovery, and stops cleanly', async () => {
    const bundledSidecar = path.join(extRoot, 'dist', 'sidecar.mjs');
    expect(fs.existsSync(bundledSidecar)).toBe(true);

    const supervisor = new SidecarSupervisor({ sidecarEntryPath: bundledSidecar });
    try {
      await supervisor.start();
      const ping = await supervisor.request('health.ping', {});
      expect(ping.ok).toBe(true);

      const discovery = await supervisor.request('providers.discoverLocal', {});
      expect(discovery.statuses).toHaveLength(3);
    } finally {
      await supervisor.stop();
    }
  });
});
