import { ProviderIdSchema, TaskRoleSchema } from '@ide/ai-protocol';
import {
  type AskSessionTotals,
  type AskTurn,
  AskController,
} from './ask-controller.js';
import { type ModelsState, ModelsController } from './models-controller.js';

export interface Disposable {
  dispose(): void;
}

export interface StatusBarEntryHandle extends Disposable {
  update(text: string, tooltip?: string): void;
}

export interface WorkbenchViewHandle extends Disposable {
  setHtml(html: string): void;
  reveal?(): void;
}

export interface WorkbenchHostAdapter {
  modelsController: ModelsController;
  askController: AskController;
  registerCommand(id: string, handler: () => void | Promise<void>): Disposable;
  createStatusBarItem(options: {
    id: string;
    text: string;
    tooltip?: string;
    command?: string;
  }): StatusBarEntryHandle;
  createModelsDrawerView?(options: {
    id: string;
    title: string;
  }): WorkbenchViewHandle;
  createAskSidebarView?(options: {
    id: string;
    title: string;
  }): WorkbenchViewHandle;
  onError?(error: unknown): void;
}

const SHARED_THEME_CSS = `
:root {
  color-scheme: light dark;
}
body {
  margin: 0;
  padding: 12px;
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-font-family, sans-serif);
  font-size: var(--vscode-font-size, 13px);
}
.panel {
  background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  color: var(--vscode-sideBar-foreground, var(--vscode-editor-foreground));
  border: 1px solid var(--vscode-panel-border, transparent);
  border-radius: 6px;
  padding: 10px 12px;
  margin-bottom: 12px;
}
.muted {
  color: var(--vscode-descriptionForeground);
}
.badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  font-size: 11px;
}
.btn {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  border: none;
  border-radius: 4px;
  padding: 5px 10px;
  cursor: pointer;
}
.btn:hover {
  background: var(--vscode-button-hoverBackground, var(--vscode-button-background));
}
input, select, textarea {
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, transparent);
  border-radius: 4px;
  padding: 4px 8px;
}
.warning {
  color: var(--vscode-editorWarning-foreground);
}
.error {
  color: var(--vscode-errorForeground);
}
`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSubmitShortcutLabel(): string {
  return typeof process !== 'undefined' && process.platform === 'darwin'
    ? 'Cmd+Enter'
    : 'Ctrl+Enter';
}

/**
 * Renders the Models & Keys drawer HTML using VS Code theme CSS variables.
 * Never embeds raw API keys (only whether a provider key is configured).
 */
export function renderModelsDrawerHtml(state: ModelsState): string {
  const configuredSet = new Set(state.configuredProviders);

  const providerRows = ProviderIdSchema.options
    .map((provider) => {
      const configured = configuredSet.has(provider);
      return `<div class="panel" data-provider="${escapeHtml(provider)}">
  <div><strong>${escapeHtml(provider)}</strong> <span class="badge">${configured ? 'Configured' : 'Not configured'}</span></div>
  <div style="margin-top:6px;">
    <input type="password" value="" placeholder="Enter API key for ${escapeHtml(provider)}" aria-label="${escapeHtml(provider)} API key" />
    <button class="btn" data-action="save-key" data-provider="${escapeHtml(provider)}">Save &amp; Test</button>
    ${configured ? `<button class="btn" data-action="remove-key" data-provider="${escapeHtml(provider)}">Remove</button>` : ''}
  </div>
</div>`;
    })
    .join('\n');

  const localRows = state.localStatuses
    .map(
      (status) =>
        `<li><strong>${escapeHtml(status.provider)}</strong> (${escapeHtml(status.baseUrl)}): ` +
        `${status.reachable ? `Reachable (${status.modelCount} models)` : 'Offline'}` +
        `${status.error ? ` <span class="muted">${escapeHtml(status.error)}</span>` : ''}</li>`
    )
    .join('\n');

  const routingRows = TaskRoleSchema.options
    .map((role) => {
      const slot = state.routing[role];
      const label = slot ? `${slot.provider}/${slot.modelId}` : 'Unassigned';
      return `<li><strong>${escapeHtml(role)}</strong>: ${escapeHtml(label)}</li>`;
    })
    .join('\n');

  const modelRows = state.models
    .map(
      (model) =>
        `<li><code>${escapeHtml(model.provider)}/${escapeHtml(model.id)}</code> — ${escapeHtml(model.displayName)} ` +
        `<span class="badge">${model.isLocal ? 'Local' : 'Cloud'}</span></li>`
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AI Models &amp; Keys</title>
  <style>${SHARED_THEME_CSS}</style>
</head>
<body>
  <header class="panel">
    <h2>AI Models &amp; Keys</h2>
    <div class="muted">Active: ${escapeHtml(state.statusBarLabel)}</div>
  </header>
  <section>
    <h3>Providers &amp; Credentials</h3>
    ${providerRows}
  </section>
  <section class="panel">
    <h3>Local Providers <button class="btn" data-action="refresh-local">Refresh Local</button></h3>
    <ul>${localRows || '<li class="muted">No local providers scanned yet</li>'}</ul>
  </section>
  <section class="panel">
    <h3>Task Role Routing</h3>
    <ul>${routingRows}</ul>
  </section>
  <section class="panel">
    <h3>Available Models (${state.models.length})</h3>
    <ul>${modelRows || '<li class="muted">No models discovered</li>'}</ul>
  </section>
</body>
</html>`;
}

/**
 * Renders the Ask-mode sidebar HTML using VS Code theme CSS variables.
 */
export function renderAskSidebarHtml(
  turns: readonly AskTurn[],
  totals: AskSessionTotals,
  modelsState?: ModelsState
): string {
  const fillPercent = Math.round(
    Math.max(0, Math.min(1, totals.contextFillRatio)) * 100
  );
  const shortcut = getSubmitShortcutLabel();

  const turnsHtml = turns
    .map((turn) => {
      const mentions = turn.fileMentions
        .map((file) => `<span class="badge">@${escapeHtml(file)}</span>`)
        .join(' ');
      const warnings = turn.warnings
        .map((w) => `<div class="warning">${escapeHtml(w)}</div>`)
        .join('');
      const error = turn.error
        ? `<div class="error">${escapeHtml(turn.error)}</div>`
        : '';
      const telemetry = turn.telemetry
        ? `<div class="muted">${escapeHtml(turn.telemetry.provider)}/${escapeHtml(turn.telemetry.modelId)} · ${turn.telemetry.inputTokens + turn.telemetry.outputTokens} tok · $${turn.telemetry.estimatedCostUsd.toFixed(4)}</div>`
        : '';

      return `<article class="panel" data-request-id="${escapeHtml(turn.requestId)}" data-status="${escapeHtml(turn.status)}">
  <div><strong>You:</strong> ${escapeHtml(turn.prompt)}</div>
  ${mentions ? `<div style="margin-top:4px;">${mentions}</div>` : ''}
  ${warnings}
  <div style="margin-top:8px;white-space:pre-wrap;">${escapeHtml(turn.responseText)}</div>
  ${error}
  <div style="margin-top:6px;"><span class="badge">${escapeHtml(turn.status)}</span> ${telemetry}</div>
</article>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AI Ask</title>
  <style>${SHARED_THEME_CSS}
.progress-track {
  width: 100%;
  height: 4px;
  background: var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
  border-radius: 2px;
  overflow: hidden;
  margin-top: 6px;
}
.progress-fill {
  height: 100%;
  background: var(--vscode-progressBar-background, var(--vscode-button-background));
}
</style>
</head>
<body>
  <header class="panel">
    <div><strong>Ask Mode</strong>${modelsState ? ` <span class="badge">${escapeHtml(modelsState.statusBarLabel)}</span>` : ''}</div>
    <div class="muted" style="margin-top:4px;">
      Session: ${totals.totalTokens} tokens · $${totals.totalCostUsd.toFixed(4)} · Context ${fillPercent}%
    </div>
    <div class="progress-track"><div class="progress-fill" style="width:${fillPercent}%"></div></div>
  </header>
  <main>
    ${turnsHtml || '<div class="panel muted">Ask a question about your workspace. Use @file to attach context.</div>'}
  </main>
  <footer class="panel">
    <textarea rows="3" style="width:100%;box-sizing:border-box;" placeholder="Ask anything (${escapeHtml(shortcut)} to send)..."></textarea>
    <div style="margin-top:6px;">
      <button class="btn" data-action="send-ask">Send</button>
      <button class="btn" data-action="cancel-ask">Cancel</button>
    </div>
  </footer>
</body>
</html>`;
}

/**
 * Registers the AI workbench commands, status-bar pill, and themed drawer/sidebar
 * views through the abstract `WorkbenchHostAdapter` with zero `vs/workbench` imports.
 */
export function registerAiWorkbenchContribution(
  host: WorkbenchHostAdapter
): Disposable {
  const disposables: Disposable[] = [];
  let disposed = false;

  disposables.push(host.modelsController);

  const statusBar = host.createStatusBarItem({
    id: 'ai.modelStatus',
    text: host.modelsController.getStatusBarLabel(),
    tooltip: 'Open AI Models & Keys',
    command: 'ai.openModelsDrawer',
  });
  disposables.push(statusBar);

  const modelsView = host.createModelsDrawerView?.({
    id: 'ai.modelsDrawer',
    title: 'AI Models & Keys',
  });
  if (modelsView) {
    disposables.push(modelsView);
  }

  const askView = host.createAskSidebarView?.({
    id: 'ai.askSidebar',
    title: 'AI Ask',
  });
  if (askView) {
    disposables.push(askView);
  }

  const syncViews = () => {
    const modelsState = host.modelsController.getState();
    statusBar.update(modelsState.statusBarLabel, 'Open AI Models & Keys');
    modelsView?.setHtml(renderModelsDrawerHtml(modelsState));
    askView?.setHtml(
      renderAskSidebarHtml(
        host.askController.getTranscript(),
        host.askController.getSessionTotals(),
        modelsState
      )
    );
  };

  syncViews();

  const unsubModels = host.modelsController.onDidChange(() => {
    syncViews();
  });
  disposables.push({ dispose: unsubModels });

  const unsubAsk = host.askController.onDidChange(() => {
    askView?.setHtml(
      renderAskSidebarHtml(
        host.askController.getTranscript(),
        host.askController.getSessionTotals(),
        host.modelsController.getState()
      )
    );
  });
  disposables.push({ dispose: unsubAsk });

  disposables.push(
    host.registerCommand('ai.openModelsDrawer', () => {
      modelsView?.setHtml(
        renderModelsDrawerHtml(host.modelsController.getState())
      );
      modelsView?.reveal?.();
    })
  );

  disposables.push(
    host.registerCommand('ai.openAskSidebar', () => {
      askView?.setHtml(
        renderAskSidebarHtml(
          host.askController.getTranscript(),
          host.askController.getSessionTotals(),
          host.modelsController.getState()
        )
      );
      askView?.reveal?.();
    })
  );

  disposables.push(
    host.registerCommand('ai.refreshLocalModels', async () => {
      try {
        await host.modelsController.refreshLocalModels();
      } catch (err) {
        host.onError?.(err);
      }
    })
  );

  return {
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      for (let i = disposables.length - 1; i >= 0; i -= 1) {
        try {
          disposables[i].dispose();
        } catch {
          // Isolate disposal failures
        }
      }
    },
  };
}
