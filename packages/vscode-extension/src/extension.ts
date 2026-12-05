import path from 'node:path';
import * as vscode from 'vscode';
import {
  AskController,
  ModelsController,
  SidecarSupervisor,
} from '@ide/vscode-ai-contrib';
import { VscodeSecretStore } from './vscode-secret-store.js';
import {
  createNonce,
  renderAskWebviewHtml,
  renderModelsWebviewHtml,
  type AskViewClientMessage,
  type AskViewHostMessage,
  type ModelsViewClientMessage,
  type ModelsViewHostMessage,
} from './webviews.js';

interface ExtensionRuntime {
  supervisor: SidecarSupervisor;
  modelsController: ModelsController;
  askController: AskController;
  unsubscribeNotifications: () => void;
  unsubscribeModels: () => void;
  unsubscribeAsk: () => void;
}

let activeRuntime: ExtensionRuntime | null = null;

function getWorkspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  return folders[0].uri.fsPath;
}

function toWorkspaceRelativePath(fsPath: string): string | null {
  const root = getWorkspaceRoot();
  if (!root) {
    return null;
  }
  const rel = path.relative(root, fsPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return rel.replace(/\\/g, '/');
}

export async function activate(
  context: vscode.ExtensionContext
): Promise<void> {
  const sidecarEntryPath = path.join(context.extensionPath, 'dist', 'sidecar.mjs');
  const supervisor = new SidecarSupervisor({ sidecarEntryPath });
  const secretStore = new VscodeSecretStore(context.secrets, context.globalState);
  const modelsController = new ModelsController(secretStore, supervisor);
  const askController = new AskController(supervisor);

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.command = 'opencursor.openModels';
  statusBarItem.text = '$(sparkle) AI: Starting...';
  statusBarItem.tooltip = 'OpenCursor AI — Click to configure models & API keys';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  let askView: vscode.WebviewView | null = null;
  let modelsView: vscode.WebviewView | null = null;
  let attachedFiles: string[] = [];
  const shortcutHint = process.platform === 'darwin' ? 'Cmd+Enter' : 'Ctrl+Enter';

  const postAskState = (): void => {
    if (!askView) return;
    const msg: AskViewHostMessage = {
      type: 'state',
      turns: askController.getTranscript(),
      totals: askController.getSessionTotals(),
      statusBarLabel: modelsController.getStatusBarLabel(),
      attachedFiles: [...attachedFiles],
      shortcutHint,
    };
    void askView.webview.postMessage(msg);
  };

  const postModelsState = (
    notice?: { kind: 'ok' | 'error'; text: string }
  ): void => {
    if (!modelsView) return;
    const msg: ModelsViewHostMessage = {
      type: 'state',
      state: modelsController.getState(),
      savedBaseUrls: secretStore.getSavedBaseUrls(),
      ...(notice ? { notice } : {}),
    };
    void modelsView.webview.postMessage(msg);
  };

  // Forward streaming deltas incrementally to Ask webview without re-rendering full DOM
  const unsubscribeNotifications = supervisor.onNotification((n) => {
    if (n.method === 'chat.delta' && askView) {
      const msg: AskViewHostMessage = {
        type: 'delta',
        requestId: n.params.requestId,
        textDelta: n.params.textDelta,
      };
      void askView.webview.postMessage(msg);
    }
  });

  const unsubscribeModels = modelsController.onDidChange((state) => {
    statusBarItem.text = `$(sparkle) ${state.statusBarLabel}`;
    postModelsState();
    postAskState();
  });

  // Avoid wiping DOM on every streaming delta; only push full Ask state on turn lifecycle changes
  let lastTurnDigest = '';
  const unsubscribeAsk = askController.onDidChange(() => {
    const turns = askController.getTranscript();
    const digest = turns
      .map(
        (t) =>
          `${t.requestId}:${t.status}:${t.warnings.length}:${t.error ?? ''}:${t.telemetry?.outputTokens ?? 0}`
      )
      .join('|');
    if (digest !== lastTurnDigest) {
      lastTurnDigest = digest;
      postAskState();
    }
  });

  const askProvider: vscode.WebviewViewProvider = {
    resolveWebviewView(webviewView) {
      askView = webviewView;
      webviewView.webview.options = { enableScripts: true };
      webviewView.webview.html = renderAskWebviewHtml(createNonce(), shortcutHint);
      webviewView.onDidDispose(() => {
        if (askView === webviewView) {
          askView = null;
        }
      });
      webviewView.webview.onDidReceiveMessage(
        async (raw: AskViewClientMessage) => {
          try {
            if (raw.type === 'ready') {
              postAskState();
              return;
            }
            if (raw.type === 'openModels') {
              await vscode.commands.executeCommand('opencursor.openModels');
              return;
            }
            if (raw.type === 'cancelActive') {
              await askController.cancelActive();
              postAskState();
              return;
            }
            if (raw.type === 'attachActiveFile') {
              await vscode.commands.executeCommand('opencursor.attachActiveFile');
              return;
            }
            if (raw.type === 'pickFiles') {
              const uris = await vscode.window.showOpenDialog({
                canSelectMany: true,
                canSelectFiles: true,
                canSelectFolders: false,
                defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
                openLabel: 'Attach @file',
              });
              if (!uris || uris.length === 0) return;
              const added: string[] = [];
              for (const uri of uris) {
                const rel = toWorkspaceRelativePath(uri.fsPath);
                if (rel && !attachedFiles.includes(rel)) {
                  attachedFiles.push(rel);
                  added.push(rel);
                }
              }
              if (added.length > 0 && askView) {
                const msg: AskViewHostMessage = {
                  type: 'attachedFiles',
                  files: added,
                };
                void askView.webview.postMessage(msg);
              }
              return;
            }
            if (raw.type === 'sendPrompt') {
              const workspaceRoot = getWorkspaceRoot();
              if (!workspaceRoot) {
                void askView?.webview.postMessage({
                  type: 'error',
                  message: 'Open a local workspace folder before asking OpenCursor.',
                } satisfies AskViewHostMessage);
                return;
              }
              attachedFiles = [...raw.fileMentions];
              await askController.sendPrompt({
                workspaceRoot,
                prompt: raw.prompt,
                fileMentions: raw.fileMentions,
              });
              postAskState();
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            void askView?.webview.postMessage({
              type: 'error',
              message,
            } satisfies AskViewHostMessage);
          }
        }
      );
    },
  };

  const modelsProvider: vscode.WebviewViewProvider = {
    resolveWebviewView(webviewView) {
      modelsView = webviewView;
      webviewView.webview.options = { enableScripts: true };
      webviewView.webview.html = renderModelsWebviewHtml(createNonce());
      webviewView.onDidDispose(() => {
        if (modelsView === webviewView) {
          modelsView = null;
        }
      });
      webviewView.webview.onDidReceiveMessage(
        async (raw: ModelsViewClientMessage) => {
          try {
            if (raw.type === 'ready') {
              postModelsState();
              return;
            }
            if (raw.type === 'refreshLocal') {
              const statuses = await modelsController.refreshLocalModels();
              const online = statuses.filter((s) => s.reachable).length;
              postModelsState({
                kind: 'ok',
                text: `Scanned local LLMs: ${online}/${statuses.length} reachable.`,
              });
              return;
            }
            if (raw.type === 'saveKey') {
              await secretStore.saveBaseUrl(raw.provider, raw.baseUrl);
              const result = await modelsController.saveApiKeyAndTest(
                raw.provider,
                raw.apiKey,
                raw.baseUrl
              );
              if (result.ok) {
                // Auto-select first model as default if none configured yet
                const currentRouting = modelsController.getState().routing;
                if (!currentRouting.default && result.models.length > 0) {
                  const updated = await modelsController.setRoleModel(
                    'default',
                    result.models[0].provider,
                    result.models[0].id
                  );
                  await secretStore.saveRouting(updated);
                }
                postModelsState({
                  kind: 'ok',
                  text: `Connected to ${raw.provider} (${result.models.length} models found).`,
                });
              } else {
                postModelsState({
                  kind: 'error',
                  text: `${raw.provider} test failed: ${result.error ?? 'Unknown error'}`,
                });
              }
              return;
            }
            if (raw.type === 'removeKey') {
              await modelsController.removeApiKey(raw.provider);
              await secretStore.saveBaseUrl(raw.provider, undefined);
              postModelsState({
                kind: 'ok',
                text: `Removed ${raw.provider} API key from OS Keychain.`,
              });
              return;
            }
            if (raw.type === 'setRoleModel') {
              const routing = await modelsController.setRoleModel(
                raw.role,
                raw.provider,
                raw.modelId
              );
              await secretStore.saveRouting(routing);
              postModelsState({
                kind: 'ok',
                text: `Set ${raw.role} model to ${raw.provider}/${raw.modelId}.`,
              });
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            postModelsState({ kind: 'error', text: message });
          }
        }
      );
    },
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('opencursor.askView', askProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider(
      'opencursor.modelsView',
      modelsProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    vscode.commands.registerCommand('opencursor.openAsk', async () => {
      await vscode.commands.executeCommand('opencursor.askView.focus');
    }),
    vscode.commands.registerCommand('opencursor.openModels', async () => {
      await vscode.commands.executeCommand('opencursor.modelsView.focus');
    }),
    vscode.commands.registerCommand('opencursor.refreshLocalModels', async () => {
      try {
        const statuses = await modelsController.refreshLocalModels();
        const online = statuses.filter((s) => s.reachable).length;
        void vscode.window.showInformationMessage(
          `OpenCursor: ${online}/${statuses.length} local LLM servers reachable.`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`OpenCursor refresh failed: ${message}`);
      }
    }),
    vscode.commands.registerCommand('opencursor.attachActiveFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage(
          'OpenCursor: No active editor file to attach.'
        );
        return;
      }
      const rel = toWorkspaceRelativePath(editor.document.uri.fsPath);
      if (!rel) {
        void vscode.window.showWarningMessage(
          'OpenCursor: Active file is outside the current workspace folder.'
        );
        return;
      }
      if (!attachedFiles.includes(rel)) {
        attachedFiles.push(rel);
      }
      await vscode.commands.executeCommand('opencursor.askView.focus');
      if (askView) {
        void askView.webview.postMessage({
          type: 'attachedFiles',
          files: [rel],
        } satisfies AskViewHostMessage);
      }
    })
  );

  activeRuntime = {
    supervisor,
    modelsController,
    askController,
    unsubscribeNotifications,
    unsubscribeModels,
    unsubscribeAsk,
  };

  // Start local sidecar and restore persisted keys/baseUrls/routing
  try {
    await supervisor.start();
    const savedBaseUrls = secretStore.getSavedBaseUrls();
    for (const [provider, baseUrl] of Object.entries(savedBaseUrls)) {
      if (baseUrl) {
        const key = await secretStore.getKey(provider as Parameters<typeof secretStore.getKey>[0]);
        await supervisor.request('providers.setCredentials', {
          provider: provider as Parameters<typeof secretStore.getKey>[0],
          apiKey: key,
          baseUrl,
        });
      }
    }
    await modelsController.initialize();
    const savedRouting = secretStore.getSavedRouting();
    if (savedRouting) {
      await supervisor.request('routing.setConfig', { config: savedRouting });
      await modelsController.initialize();
    } else {
      // If a local LLM was auto-discovered and no default is set, pick the first local model
      const state = modelsController.getState();
      if (!state.routing.default && state.models.length > 0) {
        const updated = await modelsController.setRoleModel(
          'default',
          state.models[0].provider,
          state.models[0].id
        );
        await secretStore.saveRouting(updated);
      }
    }
    statusBarItem.text = `$(sparkle) ${modelsController.getStatusBarLabel()}`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    statusBarItem.text = '$(warning) AI: Sidecar offline';
    void vscode.window.showErrorMessage(
      `OpenCursor AI sidecar failed to start: ${message}`
    );
  }
}

export async function deactivate(): Promise<void> {
  if (!activeRuntime) {
    return;
  }
  const rt = activeRuntime;
  activeRuntime = null;
  rt.unsubscribeAsk();
  rt.unsubscribeModels();
  rt.unsubscribeNotifications();
  rt.askController.dispose();
  rt.modelsController.dispose();
  await rt.supervisor.stop();
}
