import crypto from 'node:crypto';
import type {
  ModelDescriptor,
  ProviderId,
  TaskRole,
} from '@ide/ai-protocol';
import type {
  AskSessionTotals,
  AskTurn,
  ModelsState,
} from '@ide/vscode-ai-contrib';

export type AskViewClientMessage =
  | { type: 'ready' }
  | { type: 'sendPrompt'; prompt: string; fileMentions: string[] }
  | { type: 'cancelActive' }
  | { type: 'attachActiveFile' }
  | { type: 'pickFiles' }
  | { type: 'openModels' };

export type AskViewHostMessage =
  | {
      type: 'state';
      turns: AskTurn[];
      totals: AskSessionTotals;
      statusBarLabel: string;
      attachedFiles: string[];
      shortcutHint: string;
    }
  | { type: 'delta'; requestId: string; textDelta: string }
  | { type: 'attachedFiles'; files: string[] }
  | { type: 'error'; message: string };

export type ModelsViewClientMessage =
  | { type: 'ready' }
  | { type: 'saveKey'; provider: ProviderId; apiKey: string; baseUrl?: string }
  | { type: 'removeKey'; provider: ProviderId }
  | { type: 'refreshLocal' }
  | { type: 'setRoleModel'; role: TaskRole; provider: ProviderId; modelId: string };

export type ModelsViewHostMessage =
  | {
      type: 'state';
      state: ModelsState;
      savedBaseUrls: Partial<Record<ProviderId, string>>;
      notice?: { kind: 'ok' | 'error'; text: string };
    };

export function createNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

const SHARED_STYLES = `
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 10px 12px;
    font-family: var(--vscode-font-family, sans-serif);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    line-height: 1.45;
  }
  button {
    font: inherit;
    cursor: pointer;
    border-radius: 4px;
    border: 1px solid transparent;
    padding: 5px 10px;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.ghost {
    background: transparent;
    color: var(--vscode-foreground);
    border-color: var(--vscode-panel-border, rgba(128,128,128,0.35));
    padding: 3px 8px;
    font-size: 12px;
  }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  input, select, textarea {
    font: inherit;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.35));
    border-radius: 4px;
    padding: 6px 8px;
    width: 100%;
  }
  input:focus, select:focus, textarea:focus {
    outline: 1px solid var(--vscode-focusBorder);
  }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
  }
  .row { display: flex; gap: 6px; align-items: center; }
  .row-between { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .card {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28));
    border-radius: 6px;
    padding: 10px;
    margin-bottom: 10px;
    background: var(--vscode-editor-background);
  }
  .banner {
    padding: 7px 10px;
    border-radius: 4px;
    margin-bottom: 10px;
    font-size: 12px;
  }
  .banner.ok {
    border: 1px solid var(--vscode-testing-iconPassed, #2ea043);
    background: rgba(46, 160, 67, 0.12);
  }
  .banner.error {
    border: 1px solid var(--vscode-errorForeground, #f85149);
    background: rgba(248, 81, 73, 0.12);
  }
`;

export function renderAskWebviewHtml(nonce: string, shortcutHint: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OpenCursor Ask</title>
  <style>
    ${SHARED_STYLES}
    body { display: flex; flex-direction: column; height: 100vh; padding: 8px 10px; }
    .header { padding-bottom: 8px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25)); margin-bottom: 8px; }
    .transcript { flex: 1; overflow-y: auto; padding-right: 2px; }
    .empty { text-align: center; padding: 28px 12px; }
    .turn { margin-bottom: 12px; }
    .turn-user {
      background: var(--vscode-editor-inactiveSelectionBackground, rgba(128,128,128,0.16));
      border-radius: 6px;
      padding: 8px 10px;
      margin-bottom: 6px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .turn-assistant {
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
      border-radius: 6px;
      padding: 8px 10px;
      background: var(--vscode-editor-background);
      white-space: pre-wrap;
      word-break: break-word;
      font-family: var(--vscode-font-family, sans-serif);
    }
    .turn-meta { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 6px; }
    .warn { font-size: 11px; color: var(--vscode-editorWarning-foreground, #cca700); margin-top: 4px; }
    .err { font-size: 12px; color: var(--vscode-errorForeground, #f85149); margin-top: 4px; }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0; }
    .chip {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 2px 6px; border-radius: 4px; font-size: 11px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.2));
    }
    .chip button {
      background: transparent; color: inherit; border: none; padding: 0 2px; font-size: 12px;
    }
    .composer { border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25)); padding-top: 8px; }
    textarea { min-height: 64px; max-height: 180px; resize: vertical; }
    .meter-track { height: 4px; background: rgba(128,128,128,0.25); border-radius: 2px; overflow: hidden; margin-top: 4px; }
    .meter-fill { height: 100%; background: var(--vscode-progressBar-background, #0e70c0); width: 0%; transition: width 150ms ease-out; }
  </style>
</head>
<body>
  <div class="header">
    <div class="row-between">
      <button id="modelPill" class="ghost" title="Open Models &amp; Keys">AI: Loading...</button>
      <span id="totalsText" class="muted">0 tok · $0.0000</span>
    </div>
    <div class="meter-track"><div id="contextFill" class="meter-fill"></div></div>
  </div>

  <div id="globalError" class="banner error" style="display:none"></div>
  <div id="transcript" class="transcript"></div>

  <div class="composer">
    <div class="row">
      <button id="attachActiveBtn" class="ghost">+ Active File</button>
      <button id="pickFilesBtn" class="ghost">+ @file</button>
    </div>
    <div id="fileChips" class="chips"></div>
    <textarea id="promptInput" placeholder="Ask about your code... (${shortcutHint} to send)"></textarea>
    <div class="row-between" style="margin-top:6px;">
      <span class="muted">${shortcutHint} to send</span>
      <div class="row">
        <button id="cancelBtn" class="secondary" style="display:none">Stop</button>
        <button id="sendBtn">Send</button>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let attachedFiles = [];
    let currentTurns = [];

    const transcriptEl = document.getElementById('transcript');
    const fileChipsEl = document.getElementById('fileChips');
    const promptInput = document.getElementById('promptInput');
    const sendBtn = document.getElementById('sendBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    const modelPill = document.getElementById('modelPill');
    const totalsText = document.getElementById('totalsText');
    const contextFill = document.getElementById('contextFill');
    const globalError = document.getElementById('globalError');

    function renderChips() {
      fileChipsEl.textContent = '';
      for (const file of attachedFiles) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        const label = document.createElement('span');
        label.textContent = '@' + file;
        const rm = document.createElement('button');
        rm.textContent = '×';
        rm.title = 'Remove ' + file;
        rm.addEventListener('click', () => {
          attachedFiles = attachedFiles.filter((f) => f !== file);
          renderChips();
        });
        chip.appendChild(label);
        chip.appendChild(rm);
        fileChipsEl.appendChild(chip);
      }
    }

    function renderTranscript(turns) {
      currentTurns = turns;
      transcriptEl.textContent = '';
      if (!turns.length) {
        const empty = document.createElement('div');
        empty.className = 'empty muted';
        empty.textContent = 'Configure a cloud API key or local Ollama/LM Studio model in "Models & Keys", attach @files, and ask anything.';
        transcriptEl.appendChild(empty);
        cancelBtn.style.display = 'none';
        return;
      }

      const hasStreaming = turns.some((t) => t.status === 'streaming');
      cancelBtn.style.display = hasStreaming ? 'inline-block' : 'none';

      for (const turn of turns) {
        const wrap = document.createElement('div');
        wrap.className = 'turn';
        wrap.dataset.requestId = turn.requestId;

        const userBox = document.createElement('div');
        userBox.className = 'turn-user';
        const prefix = turn.fileMentions.length
          ? turn.fileMentions.map((f) => '@' + f).join(' ') + '\\n\\n'
          : '';
        userBox.textContent = prefix + turn.prompt;
        wrap.appendChild(userBox);

        const aiBox = document.createElement('div');
        aiBox.className = 'turn-assistant';
        aiBox.dataset.role = 'response';
        aiBox.textContent = turn.responseText || (turn.status === 'streaming' ? 'Thinking...' : '');
        wrap.appendChild(aiBox);

        for (const w of turn.warnings || []) {
          const warnEl = document.createElement('div');
          warnEl.className = 'warn';
          warnEl.textContent = '⚠ ' + w;
          wrap.appendChild(warnEl);
        }

        if (turn.error) {
          const errEl = document.createElement('div');
          errEl.className = 'err';
          errEl.textContent = 'Error: ' + turn.error;
          wrap.appendChild(errEl);
        }

        if (turn.telemetry) {
          const meta = document.createElement('div');
          meta.className = 'turn-meta';
          const cost = turn.telemetry.isLocal
            ? '$0.00 (local)'
            : '$' + turn.telemetry.estimatedCostUsd.toFixed(4);
          meta.textContent =
            turn.telemetry.provider + '/' + turn.telemetry.modelId +
            ' · ' + (turn.telemetry.inputTokens + turn.telemetry.outputTokens) + ' tok' +
            ' · ' + cost +
            ' · ' + turn.telemetry.latencyMs + 'ms';
          wrap.appendChild(meta);
        } else if (turn.status === 'cancelled') {
          const meta = document.createElement('div');
          meta.className = 'turn-meta';
          meta.textContent = 'Cancelled';
          wrap.appendChild(meta);
        }

        transcriptEl.appendChild(wrap);
      }
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }

    function sendCurrentPrompt() {
      const prompt = promptInput.value.trim();
      if (!prompt) return;
      globalError.style.display = 'none';
      vscode.postMessage({ type: 'sendPrompt', prompt, fileMentions: [...attachedFiles] });
      promptInput.value = '';
    }

    sendBtn.addEventListener('click', sendCurrentPrompt);
    cancelBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancelActive' }));
    document.getElementById('attachActiveBtn').addEventListener('click', () => vscode.postMessage({ type: 'attachActiveFile' }));
    document.getElementById('pickFilesBtn').addEventListener('click', () => vscode.postMessage({ type: 'pickFiles' }));
    modelPill.addEventListener('click', () => vscode.postMessage({ type: 'openModels' }));

    promptInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        sendCurrentPrompt();
      }
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'state') {
        modelPill.textContent = msg.statusBarLabel;
        totalsText.textContent =
          msg.totals.totalTokens + ' tok · $' + msg.totals.totalCostUsd.toFixed(4);
        contextFill.style.width = Math.min(100, Math.round((msg.totals.contextFillRatio || 0) * 100)) + '%';
        attachedFiles = Array.isArray(msg.attachedFiles) ? msg.attachedFiles : attachedFiles;
        renderChips();
        renderTranscript(msg.turns || []);
      } else if (msg.type === 'delta') {
        const turnEl = transcriptEl.querySelector('[data-request-id="' + msg.requestId + '"] [data-role="response"]');
        if (turnEl) {
          if (turnEl.textContent === 'Thinking...') turnEl.textContent = '';
          turnEl.textContent += msg.textDelta;
          transcriptEl.scrollTop = transcriptEl.scrollHeight;
        }
      } else if (msg.type === 'attachedFiles') {
        for (const f of msg.files || []) {
          if (!attachedFiles.includes(f)) attachedFiles.push(f);
        }
        renderChips();
      } else if (msg.type === 'error') {
        globalError.textContent = msg.message;
        globalError.style.display = 'block';
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}

const CLOUD_PROVIDERS: ReadonlyArray<{
  id: ProviderId;
  label: string;
  baseUrlPlaceholder?: string;
}> = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'gemini', label: 'Google Gemini' },
  { id: 'openrouter', label: 'OpenRouter' },
  {
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    baseUrlPlaceholder: 'https://api.example.com/v1',
  },
];

const ROLES: ReadonlyArray<{ id: TaskRole; label: string }> = [
  { id: 'default', label: 'Default (Fallback)' },
  { id: 'agent', label: 'Agent / Ask' },
  { id: 'inline', label: 'Inline Edit (Cmd/Ctrl+K)' },
  { id: 'tab', label: 'Tab Autocomplete (FIM)' },
  { id: 'embeddings', label: 'Embeddings' },
];

export function renderModelsWebviewHtml(nonce: string): string {
  const cloudJson = JSON.stringify(CLOUD_PROVIDERS);
  const rolesJson = JSON.stringify(ROLES);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OpenCursor Models &amp; Keys</title>
  <style>
    ${SHARED_STYLES}
    h3 { margin: 4px 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--vscode-descriptionForeground); }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot.up { background: var(--vscode-testing-iconPassed, #2ea043); }
    .dot.down { background: var(--vscode-descriptionForeground, #888); opacity: 0.5; }
    .field { margin-bottom: 8px; }
    .field label { display: block; font-size: 12px; margin-bottom: 3px; }
  </style>
</head>
<body>
  <div id="notice" class="banner" style="display:none"></div>

  <div class="card">
    <div class="row-between" style="margin-bottom:8px;">
      <h3 style="margin:0;">Local LLMs (Auto-Detected)</h3>
      <button id="refreshLocalBtn" class="ghost">Refresh</button>
    </div>
    <div id="localList" class="muted">Scanning Ollama, LM Studio, llama.cpp...</div>
  </div>

  <div class="card">
    <h3>Model Routing</h3>
    <div id="routingForm"></div>
  </div>

  <div class="card">
    <h3>Cloud BYOK API Keys (OS Keychain)</h3>
    <div id="cloudList"></div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const CLOUD_PROVIDERS = ${cloudJson};
    const ROLES = ${rolesJson};

    const noticeEl = document.getElementById('notice');
    const localListEl = document.getElementById('localList');
    const routingFormEl = document.getElementById('routingForm');
    const cloudListEl = document.getElementById('cloudList');
    const refreshLocalBtn = document.getElementById('refreshLocalBtn');

    function showNotice(notice) {
      if (!notice) {
        noticeEl.style.display = 'none';
        return;
      }
      noticeEl.className = 'banner ' + (notice.kind === 'error' ? 'error' : 'ok');
      noticeEl.textContent = notice.text;
      noticeEl.style.display = 'block';
    }

    function renderLocal(statuses) {
      localListEl.textContent = '';
      if (!statuses || !statuses.length) {
        localListEl.textContent = 'No local servers scanned yet. Click Refresh.';
        return;
      }
      for (const s of statuses) {
        const row = document.createElement('div');
        row.className = 'row-between';
        row.style.marginBottom = '5px';

        const left = document.createElement('div');
        left.className = 'row';
        const dot = document.createElement('span');
        dot.className = 'dot ' + (s.reachable ? 'up' : 'down');
        const label = document.createElement('span');
        label.textContent = s.provider + ' (' + s.baseUrl + ')';
        left.appendChild(dot);
        left.appendChild(label);

        const right = document.createElement('span');
        right.className = 'muted';
        right.textContent = s.reachable ? (s.modelCount + ' models') : 'offline';
        row.appendChild(left);
        row.appendChild(right);
        localListEl.appendChild(row);
      }
    }

    function renderRouting(models, routing) {
      routingFormEl.textContent = '';
      if (!models || !models.length) {
        const msg = document.createElement('div');
        msg.className = 'muted';
        msg.textContent = 'Add a cloud API key or start Ollama/LM Studio to populate models.';
        routingFormEl.appendChild(msg);
        return;
      }

      for (const role of ROLES) {
        const field = document.createElement('div');
        field.className = 'field';
        const lbl = document.createElement('label');
        lbl.textContent = role.label;
        const select = document.createElement('select');

        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = role.id === 'default' ? '-- Select default model --' : '-- Use default --';
        select.appendChild(emptyOpt);

        const current = routing && routing[role.id];
        const currentValue = current ? (current.provider + '::' + current.modelId) : '';

        for (const m of models) {
          const opt = document.createElement('option');
          const val = m.provider + '::' + m.id;
          opt.value = val;
          opt.textContent = '[' + m.provider + '] ' + m.displayName + (m.isLocal ? ' (local)' : '');
          if (val === currentValue) opt.selected = true;
          select.appendChild(opt);
        }

        select.addEventListener('change', () => {
          if (!select.value) return;
          const idx = select.value.indexOf('::');
          if (idx === -1) return;
          const provider = select.value.slice(0, idx);
          const modelId = select.value.slice(idx + 2);
          vscode.postMessage({ type: 'setRoleModel', role: role.id, provider, modelId });
        });

        field.appendChild(lbl);
        field.appendChild(select);
        routingFormEl.appendChild(field);
      }
    }

    function renderCloud(configuredProviders, savedBaseUrls) {
      cloudListEl.textContent = '';
      const configured = new Set(configuredProviders || []);
      for (const p of CLOUD_PROVIDERS) {
        const box = document.createElement('div');
        box.style.marginBottom = '10px';
        box.style.paddingBottom = '10px';
        box.style.borderBottom = '1px solid var(--vscode-panel-border, rgba(128,128,128,0.2))';

        const top = document.createElement('div');
        top.className = 'row-between';
        top.style.marginBottom = '5px';
        const name = document.createElement('strong');
        name.textContent = p.label;
        const badge = document.createElement('span');
        badge.className = 'pill';
        badge.textContent = configured.has(p.id) ? 'Configured' : 'Not set';
        top.appendChild(name);
        top.appendChild(badge);
        box.appendChild(top);

        const keyInput = document.createElement('input');
        keyInput.type = 'password';
        keyInput.placeholder = configured.has(p.id) ? 'Paste new API key to replace...' : 'Paste ' + p.label + ' API key...';
        keyInput.style.marginBottom = '5px';
        box.appendChild(keyInput);

        let urlInput = null;
        if (p.baseUrlPlaceholder || p.id === 'custom') {
          urlInput = document.createElement('input');
          urlInput.type = 'text';
          urlInput.placeholder = p.baseUrlPlaceholder || 'Base URL (optional)';
          urlInput.value = (savedBaseUrls && savedBaseUrls[p.id]) || '';
          urlInput.style.marginBottom = '5px';
          box.appendChild(urlInput);
        }

        const actions = document.createElement('div');
        actions.className = 'row';
        const saveBtn = document.createElement('button');
        saveBtn.textContent = 'Save & Test';
        saveBtn.addEventListener('click', () => {
          const apiKey = keyInput.value.trim();
          const baseUrl = urlInput ? urlInput.value.trim() : '';
          if (!apiKey) {
            showNotice({ kind: 'error', text: 'Please paste an API key for ' + p.label + '.' });
            return;
          }
          saveBtn.disabled = true;
          saveBtn.textContent = 'Testing...';
          vscode.postMessage({
            type: 'saveKey',
            provider: p.id,
            apiKey,
            baseUrl: baseUrl || undefined,
          });
        });
        actions.appendChild(saveBtn);

        if (configured.has(p.id)) {
          const removeBtn = document.createElement('button');
          removeBtn.className = 'secondary';
          removeBtn.textContent = 'Remove';
          removeBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'removeKey', provider: p.id });
          });
          actions.appendChild(removeBtn);
        }

        box.appendChild(actions);
        cloudListEl.appendChild(box);
      }
    }

    refreshLocalBtn.addEventListener('click', () => {
      refreshLocalBtn.disabled = true;
      refreshLocalBtn.textContent = 'Scanning...';
      vscode.postMessage({ type: 'refreshLocal' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'state') return;
      refreshLocalBtn.disabled = false;
      refreshLocalBtn.textContent = 'Refresh';
      showNotice(msg.notice);
      renderLocal(msg.state.localStatuses);
      renderRouting(msg.state.models, msg.state.routing);
      renderCloud(msg.state.configuredProviders, msg.savedBaseUrls || {});
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}

export function formatModelsQuickSummary(models: ModelDescriptor[]): string {
  return models.length === 0
    ? 'No models discovered yet'
    : `${models.length} model${models.length === 1 ? '' : 's'} ready`;
}
