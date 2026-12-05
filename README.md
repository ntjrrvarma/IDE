# OpenCursor AI

An open, local-first, Cursor-style AI IDE built on a **Thin VS Code Fork + Decoupled Local AI Sidecar** architecture—also packaged as a **single shareable `.vsix` extension** (~119 KB) for VS Code and VSCodium on **Windows**, **macOS (Apple Silicon & Intel)**, and **Linux**.

- **Zero-Friction BYOK:** Connect **OpenAI**, **Anthropic**, **Google Gemini**, **OpenRouter**, or any **Custom OpenAI-compatible** endpoint. API keys are encrypted in your native OS Keychain (Windows DPAPI / macOS Keychain)—never written plaintext to disk.
- **Auto-Detected Local LLMs:** Automatically discovers **Ollama** (`127.0.0.1:11434`), **LM Studio** (`127.0.0.1:1234`), and **llama.cpp** (`127.0.0.1:8080`) with `$0.00` cost tracking.
- **Per-Task Model Routing:** Set one global default model or assign separate models for `Agent / Ask`, `Inline Edit`, `Tab Autocomplete`, and `Embeddings`.
- **Ask Chat with `@file` Context:** Attach workspace files safely (workspace-jailed against path traversal, binary-safe, UTF-8 truncation at 256 KB) and stream responses with live token, cost, and context-window fill visibility.

---

## Quickstart: Clone, Build & Use the Shareable `.vsix`

You can clone this repository and build a single cross-platform `.vsix` file that works on Windows, macOS, and Linux with zero native C++ build tools required.

**Prerequisites:** **Git**, **Node.js 20+**, **npm**, and **VS Code** (or **VSCodium**).

### 1. Clone the Repository

```bash
git clone https://github.com/ntjrrvarma/IDE.git
cd IDE
```

### 2. Install Dependencies & Build the `.vsix`

```bash
npm install
npm run build
npm run ext:package
```

This creates a self-contained extension package at:
```text
packages/vscode-extension/opencursor-0.1.0.vsix
```

### 3. Install in VS Code or VSCodium

**Option A — Via UI:**
1. Open **VS Code** or **VSCodium**.
2. Open the **Extensions** panel (`Ctrl+Shift+X` on Windows/Linux, `Cmd+Shift+X` on macOS).
3. Click the **`...`** menu in the top-right corner of the Extensions panel → **Install from VSIX...**
4. Select `packages/vscode-extension/opencursor-0.1.0.vsix` inside your `IDE` folder.

**Option B — Via Terminal (from inside `IDE`):**
```bash
code --install-extension packages/vscode-extension/opencursor-0.1.0.vsix
```
*(For VSCodium, replace `code` with `codium`.)*

### 4. Configure a Model (Cloud API Key or Local LLM)

1. Click the **OpenCursor AI** diamond icon in the left Activity Bar (or click the bottom-right status bar pill `AI: ...`).
2. Open the **Models & Keys** view:
   - **Using Local LLMs (Ollama / LM Studio / llama.cpp):** Start your local server (e.g., `ollama serve` with `ollama pull qwen2.5-coder:7b`) and click **Refresh** under *Local LLMs*. Detected models appear automatically.
   - **Using Cloud BYOK:** Paste your API key next to OpenAI, Anthropic, Gemini, OpenRouter, or Custom OpenAI-Compatible (add Base URL for custom endpoints) and click **Save & Test**.
3. Under **Model Routing**, select your **Default** model (and optional per-role overrides).

### 5. Chat with `@file` Context

1. Open the **Ask Chat** view in the OpenCursor sidebar (or press **`Ctrl+Shift+L`** on Windows/Linux / **`Cmd+Shift+L`** on macOS).
2. Click **`+ Active File`** or **`+ @file`** to attach files from your open workspace.
3. Type your question and press **`Ctrl+Enter`** (`Cmd+Enter` on macOS) to stream an answer. Click **Stop** anytime to cancel mid-stream.

---

## Architecture

```text
VS Code / VSCodium / Thin Code-OSS Fork (Electron)
  ├── Ask Chat & Models Webviews + Status Bar Pill
  ├── OS Keychain Secret Store (VS Code SecretStorage / Electron safeStorage)
  └── SidecarSupervisor (spawns sidecar with random 32-byte Bearer token)
          │
          │ Local IPC: ws://127.0.0.1:<ephemeral-port>
          │ (Bearer token auth + Origin rejection)
          ▼
Decoupled Local AI Sidecar (packages/ai-engine — Node.js / TypeScript)
  ├── ModelRouter (per-task routing + in-memory #keys + cloud/local pricing)
  ├── Provider Adapters (OpenAI-compatible, Anthropic, Gemini, Ollama + secret redaction)
  ├── Local Discovery (parallel fault-isolated Ollama / LM Studio / llama.cpp probes)
  └── AskHandler + Workspace-Jailed @file Context Resolver
```

### Repository Structure

| Path | Responsibility |
|---|---|
| `packages/ai-protocol/` | Shared Zod schemas & JSON-RPC 2.0 TypeScript contracts (`@ide/ai-protocol`) |
| `packages/ai-engine/` | Standalone local AI sidecar (`@ide/ai-engine`) |
| `packages/vscode-ai-contrib/` | Reusable OS-keychain `SecretStore`, `SidecarSupervisor`, `ModelsController`, and `AskController` |
| `packages/vscode-extension/` | Self-contained shareable VS Code `.vsix` wrapper (bundled via `esbuild`) |
| `scripts/` & `patches/` | Patch-managed `code-oss` fork bootstrap, prerequisite checker, Open VSX config, and local macOS codesign helper |
| `docs/superpowers/` | Architecture design specification and phased implementation plans |

---

## Development & Verification

```bash
# Run full unit & integration test suite (Vitest)
npm test

# Typecheck all workspace packages
npm run typecheck

# Compile all packages + bundle extension & sidecar
npm run build

# Live end-to-end sidecar spawn, health.ping, and local LLM discovery smoke test
npm run sidecar:smoke

# Rebuild the shareable .vsix package
npm run ext:package
```

---

## Standalone Cursor-Style Fork (`code-oss`)

This repo also includes the patch-managed fork pipeline for building a standalone desktop IDE binary on **Windows (Intel x64)** and **macOS (Apple Silicon `arm64`)** configured with **Open VSX**.

1. Check local build prerequisites (Node, Python, Git, Visual Studio C++ Build Tools on Windows / Xcode CLT on macOS, disk space):
   ```bash
   npm run fork:check
   ```
2. Preview or bootstrap the pinned upstream `microsoft/vscode` checkout into `.upstream/vscode`:
   ```bash
   # Preview actions without cloning or compiling
   npm run fork:bootstrap -- --dry-run

   # Clone pinned upstream tag, configure Open VSX, mount AI layer, and build
   npm run fork:bootstrap
   ```
3. On Apple Silicon macOS, preserve Keychain ACLs across local rebuilds using a stable local self-signed certificate:
   ```bash
   LOCAL_CERT_NAME="OpenCursor Local Dev" ./scripts/sign-macos-local.sh /path/to/OpenCursor.app
   ```

---

## Security & Privacy Guarantees

- **No Cloud Proxy:** Requests go directly from your machine to your local LLM server or your chosen cloud API provider.
- **Loopback-Only Sidecar:** Binds strictly to `127.0.0.1` on an ephemeral port, rejects browser `Origin` headers (`403`), and verifies a fresh per-session 32-byte hex Bearer token via `crypto.timingSafeEqual` (`401`).
- **No Plaintext Keys on Disk or in Logs:** API keys live in your OS Keychain (`vscode.SecretStorage` / Electron `safeStorage`), reside in memory only inside `ModelRouter`'s private `#keys` field, and are automatically scrubbed from provider error messages.
- **Workspace-Jailed `@file` Reads:** Canonicalizes symlinks via `realpath`, blocks `..` traversal outside your workspace root, skips binary files, and deterministically truncates files over 256 KB.

---

## Roadmap

- [x] **Phase 1 — Foundation & Shareable `.vsix`:** Shared JSON-RPC protocol, local AI sidecar, BYOK + local LLM auto-discovery, per-task routing, `@file` Ask chat, OS Keychain storage, crash-recovering supervisor, fork bootstrap scripts, and shareable `.vsix`.
- [ ] **Phase 2 — Core Cursor Coding Workflows:** Fast Tab FIM ghost-text autocomplete, floating `Cmd/Ctrl+K` inline diff edits, and multi-file Agent mode with terminal execution, LSP diagnostics, diff review, and 1-click file checkpoints.
- [ ] **Phase 3 — Codebase Graph & Persistent Memory:** Incremental Tree-sitter AST call/symbol graph + SQLite semantic vector search (`@codebase`, `@symbol`), on-demand `@docs`, and editable persistent project memory.
- [ ] **Phase 4 — AI-Assisted Debugging & Native Packaging:** Live DAP debugger bridge (`@debug` stack traces, variables with secret redaction, crash diagnosis + retest loop) and native Windows/macOS installers.

## License

MIT
