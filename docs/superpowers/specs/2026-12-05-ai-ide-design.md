# AI IDE Design Specification (Cursor-Style Thin VS Code Fork)

**Date:** 2026-12-05  
**Status:** Ready for User Approval (Builder-Reviewed)  
**Target Platforms:** Windows (Intel x64) and macOS (Apple Silicon `arm64`)  
**Primary User:** Personal daily-driver IDE for Rahul (designed cleanly enough to package/share later if desired)

---

## 1. Intent & Why

Cursor delivers a best-in-class AI coding experience by combining full VS Code parity (extensions, language servers, real debuggers, terminal, Git) with deeply embedded AI workflows (Tab autocomplete, inline diffs, multi-file Agent). However, it locks users into a proprietary subscription, restricts frictionless bring-your-own-key (BYOK) and local LLM workflows, and prevents adding custom features.

This project builds a personal, open, extensible Cursor-class desktop IDE that gives Rahul:
- Full daily-driver coding and debugging on both **macOS and Windows**.
- **Zero-friction model control:** paste any cloud API key or connect local LLMs (Ollama, LM Studio, llama.cpp) in seconds, with per-task model routing and zero vendor lock-in.
- **Best-in-class AI capabilities** beyond baseline chat: fast FIM Tab autocomplete, `Cmd/Ctrl+K` inline diffs, multi-file Agent mode with safe checkpoints, hybrid AST + semantic codebase understanding, persistent project memory, and first-class AI-assisted debugging.
- **Clean extensibility** so new tools, workflows, and models can be added rapidly without fighting a monolithic editor fork.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **True Daily-Driver Parity:** Full VS Code editing, file management, integrated PTY terminal, Git diff/commit workflows, Language Server Protocol (LSP) intelligence, Debug Adapter Protocol (DAP) debugging, and Open VSX extension compatibility on macOS and Windows.
2. **Effortless BYOK & Local-First LLMs:** Connect OpenAI, Anthropic, Google Gemini, OpenRouter, custom OpenAI-compatible endpoints, or auto-detected local servers (Ollama, LM Studio, llama.cpp) with OS-keychain secret storage and per-task model assignment.
3. **Cursor-Grade AI Workflows:** Fast FIM Tab autocomplete, floating `Cmd/Ctrl+K` inline diff edits, and a multi-file Agent with terminal execution, LSP diagnostic awareness, diff review, and one-click rollback.
4. **Deeper Codebase Context & Memory:** Local Tree-sitter AST call/symbol graph combined with semantic search (`@codebase` / `@symbol`) plus editable persistent project memory (`decisions`, `conventions`, `bugs`).
5. **AI-Assisted Debugging:** Direct bridge to VS Code's live debugger (`IDebugService` / DAP) so exceptions, stack frames, paused variable state, and failing test runs can be handed straight to the AI to diagnose and verify fixes.
6. **Maintainable Fork Discipline:** Keep VS Code core modifications strictly minimal so upstream security and editor updates remain manageable.

### Non-Goals (for Initial Versions)
- Cloud sync, user accounts, SaaS billing, or hosted proprietary inference proxies.
- Multi-user real-time collaboration, WSL / Remote-SSH workspaces, or cloud-hosted remote dev containers (v1 targets local host directories only; remote workspaces and `vscode-reh` server builds are deferred).
- Intel macOS (`x64`) universal binaries, GitHub Actions release CI, or paid Apple Developer ID / Windows Authenticode code signing (v1 uses local native builds on Rahul's Windows Intel x64 and Apple Silicon `arm64` machines).
- Cursor-style Next-Edit Prediction (rewriting/deleting existing lines + cursor-jump) in Phase 2 (deferred post-v1; Phase 2 focuses on fast FIM ghost-text insertion).
- Crawled & persistently vector-indexed documentation libraries (deferred post-v1; Phase 3 `@docs` uses on-demand URL/file fetch).
- Building a custom text editor engine, custom LSPs, or custom language debuggers from scratch.
- Re-branding or rewriting standard VS Code panels that already work well (Explorer, Search, Source Control, Terminal).

### Anti-Goals (Failure Modes to Actively Prevent)
- **Tangled Fork Hell:** Putting business logic, prompt engineering, or indexing directly inside core VS Code files makes upstream rebases impossible and slows iteration to full multi-minute IDE rebuilds.
- **Silent Destructive Edits:** An Agent that overwrites files or runs destructive shell commands without reviewable diffs, checkpoints, and command approval rules breaks developer trust.
- **Workspace Pollution or Key Leakage:** Never write plaintext API keys to disk, never silently commit `.ai` index databases into user repos, and never send code or debugger secrets to cloud providers the user didn't explicitly select.
- **Unresponsive Editor UI:** Heavy AST indexing, embedding generation, or LLM streaming must never block the Electron renderer/typing loop.

---

## 3. Constraints

- **Cross-Platform Targets [User-Decided]:** Must build and run cleanly on **Windows (Intel x64)** and **macOS (Apple Silicon `arm64`)**, normalizing file paths, shell invocations (PowerShell / cmd / zsh), and keybindings (`Ctrl` vs `Cmd`).
- **Build & Code-Signing Topology [User-Decided]:** Compiled locally on each target machine (Windows-first verification in Phase 1, followed by native Apple Silicon macOS build)—no GitHub Actions CI matrix or paid signing certs required for v1. Because Electron's `safeStorage` binds macOS Keychain ACLs to the binary's code signature, macOS local builds use a stable local self-signed certificate (with an optional dev-mode local encrypted fallback) so rebuilds do not trigger repeated Keychain password prompts.
- **Local Host Workspaces Only (v1) [User-Decided]:** All workspace files, Tree-sitter indexing, SQLite databases, and integrated terminal commands operate directly on local host paths (WSL and Remote-SSH are deferred).
- **Local-Only Privacy by Default:** All indexing, memory storage, and API calls happen directly from the user's machine to their configured local LLM or chosen cloud provider—no middleman proxy server.
- **Extension Ecosystem:** Because Microsoft restricts the official Visual Studio Marketplace to Microsoft-branded VS Code builds, the fork uses **Open VSX** by default (with optional user-configurable gallery URLs).
- **Local Build Footprint:** Compiling a `code-oss` / VSCodium fork locally requires Node.js, Python, native C++ build tools (Visual Studio Build Tools on Windows; Xcode Command Line Tools on macOS), ~10–15 GB disk space, and ~16 GB RAM. The architecture mitigates day-to-day rebuild pain by isolating 90% of custom code in a fast-reloading local sidecar.

---

## 4. Approaches Considered & Selected Direction

| Approach | Summary | Trade-Offs |
|---|---|---|
| **1. VS Code Extension + Local AI Sidecar** | Standard extension running inside VS Code/VSCodium paired with a local AI daemon. | Fastest to ship with zero fork maintenance, but constrained by VS Code's extension API for native multi-line Tab overlays, floating `Cmd/Ctrl+K` diff widgets, and workbench chrome. |
| **2. Standalone Desktop IDE (Electron + Monaco + LSP/DAP)** | Greenfield desktop app built from scratch around Monaco Editor. | Total UI freedom and lightweight repo, but loses VS Code `.vsix` extensions and requires rebuilding Explorer, Git UI, debugger UI, and settings from scratch. |
| **3. Thin VS Code Fork + Decoupled Local AI Sidecar *(Selected)*** | Fork `code-oss`/VSCodium (the exact Cursor / Void pattern) with minimal UI/editor patches, delegating all AI logic to a standalone local TypeScript sidecar. | Gives both unrestricted Cursor-level native UI and full VS Code extensions/debugging on macOS & Windows. Heavier initial fork/build setup, mitigated by keeping 90% of custom logic in the fast-iterating sidecar. |

**Decision:** User selected **Approach #3 (Cursor Approach — Thin VS Code Fork + Decoupled Local AI Sidecar)**.

---

## 5. System Architecture

*(Sections marked **[User-Decided]** reflect explicit user requirements. Sections marked **[Agent Call]** are concrete architectural defaults proposed by the designer for review and can be overridden.)*

### 5.1 High-Level Split: Thin Fork + Local AI Sidecar **[Agent Call]**

```text
+-------------------------------------------------------------------+
|  Thin VS Code / Code-OSS Fork (Electron Workbench)                |
|  - Standard VS Code: Editor, Explorer, Terminal, Git, LSP, DAP    |
|  - Minimal Custom Contrib Layer: src/vs/workbench/contrib/ai/     |
|    * Tab FIM ghost-text inline completion                         |
|    * Cmd/Ctrl+K floating inline edit widget + hunk accept/reject  |
|    * Native Agent / Composer pane + diff review + checkpoint bar  |
|    * Unified Model Router modal + status-bar pill + token meter   |
|    * IDebugService / DAP bridge (@debug context & "Fix" actions)  |
+------------------------------+------------------------------------+
                               | Local IPC (127.0.0.1 WebSocket / JSON-RPC
                               | + ephemeral per-session bearer token)
+------------------------------v------------------------------------+
|  Decoupled Local AI Sidecar (packages/ai-engine, Node.js / TS)    |
|  - Model Router (BYOK adapters + Ollama/LM Studio auto-discovery) |
|  - Agent Orchestrator (tool loop, diff applier, checkpoints)      |
|  - Codebase Indexer (Tree-sitter AST graph + vector chunks)       |
|  - Persistent Project Memory (Markdown dossiers + SQLite FTS)     |
|  - Debug Context Normalizer (stack frames, variables, redaction)  |
+-------------------------------------------------------------------+
```

**Why this split matters:**
- **Fast iteration:** Developing and testing prompts, model adapters, AST indexing, memory, and agent tools takes milliseconds in `packages/ai-engine/` without recompiling VS Code.
- **Clean upstream merges:** Fork changes live almost entirely in one new workbench contrib folder (`src/vs/workbench/contrib/ai/`) plus a small, documented patch set for editor/workbench hooks.
- **Sidecar lifecycle:** Spawned and supervised automatically by the Electron main process when the IDE launches, bound strictly to `127.0.0.1` with a randomly generated per-session auth token, and cleanly terminated on IDE exit.

### 5.2 Fork Base & Repository Layout **[Agent Call]**
- **Base:** Patch-managed `code-oss` / VSCodium build strategy (storing our fork patches + custom `ai` contrib source + `packages/ai-engine/` cleanly in this repository, with bootstrap scripts that clone/pin a known-good upstream `vscode` release tag, apply patches, and build for Windows/macOS). This avoids bloating our own git history with all of `microsoft/vscode` while still producing a genuine native Cursor-style binary.
- **Top-level repo structure:**
  - `packages/ai-engine/` — Standalone TypeScript AI sidecar (model router, agent loop, AST graph, memory, debug analyzer).
  - `packages/ai-protocol/` — Shared TypeScript types and JSON-RPC protocol schemas between the workbench and sidecar.
  - `packages/vscode-ai-contrib/` — The custom workbench UI & editor integration layer mounted into `code-oss` (`src/vs/workbench/contrib/ai/`).
  - `patches/` — Minimal, version-pinned git patches against upstream `microsoft/vscode` (product.json Open VSX config, AI contrib registration, inline/Tab hooks, debugger hook exports).
  - `scripts/` — Cross-platform Node/PowerShell/bash scripts to fetch pinned upstream `code-oss`, apply patches, build dev binaries, and package installers.

### 5.3 Zero-Friction Model Router & Local LLM Engine **[User-Decided + Agent Call]**
- **Supported Providers:**
  - Cloud BYOK: OpenAI, Anthropic, Google Gemini, OpenRouter, and any custom OpenAI-compatible HTTP endpoint (e.g., DeepSeek, Groq, Together, vLLM).
  - Local LLMs (auto-discovered on startup & refreshable with 1 click): **Ollama** (`127.0.0.1:11434`), **LM Studio** (`127.0.0.1:1234`), and **llama.cpp server** (`127.0.0.1:8080`, configurable port).
- **Minimal-Friction Key Setup:**
  - Single unified **Models & Keys** settings drawer accessible from the bottom status bar and command palette.
  - Paste a key → live "Test Connection" check → available models populate automatically.
  - Keys are encrypted at rest via Electron's `safeStorage` API (macOS Keychain / Windows DPAPI) and passed to the local sidecar in memory per session—never written in plaintext to disk.
- **Per-Task Model Routing [Agent Call]:**
  - Users can assign either one global default model OR separate models per role:
    1. **Tab Autocomplete (FIM):** Fast local model (e.g., `qwen2.5-coder:7b` via Ollama) or low-latency cloud model.
    2. **Inline Edit (`Cmd/Ctrl+K`):** Fast instruction-following model.
    3. **Agent / Composer:** Frontier reasoning + tool-calling model (or strong local model).
    4. **Embeddings:** Local Ollama embedding model (e.g., `nomic-embed-text`) with automatic fallback to an embedded local ONNX/Transformers.js model so `@codebase` works even offline without Ollama.
- **Token & Cost Visibility:** Live context-window fill bar, input/output token counts, latency, and estimated dollar cost ($0 for local models) displayed per turn and per session.

### 5.4 Core Cursor-Parity AI Workflows **[User-Decided + Agent Call]**

1. **Tab Autocomplete (Fast FIM Ghost-Text Insertion) [User-Decided]:**
   - Triggers on typing pause (configurable debounce, default ~120ms) with cancellation on next keystroke.
   - Uses standard Fill-in-the-Middle (FIM) inference (prefix/suffix around cursor + recently edited files + nearby LSP/AST symbols) via the `Tab` model slot, targeting `<200ms` latency with local Ollama FIM models (e.g., `qwen2.5-coder:7b`) or fast cloud models.
   - Renders insertion ghost text cleanly via Monaco's inline completions layer (`Tab` accept full, `Cmd/Ctrl+Right` accept word/line, `Esc` dismiss), keeping upstream Monaco patches minimal. True Next-Edit Prediction (rewriting/deleting existing lines + cursor jump) is explicitly deferred post-v1.

2. **Inline Selection Edits (`Cmd/Ctrl+K`):**
   - Opens a compact floating prompt bar anchored directly above the active selection (or cursor for generation).
   - Streams edits as an inline red/green diff decoration inside the active editor with **Accept**, **Reject**, **Accept Hunk**, and **Follow-up** actions.

3. **Multi-File Agent / Composer Mode:**
   - Native workbench panel supporting multi-turn, tool-using coding sessions with selectable modes: **Ask** (read-only), **Plan** (proposes step list before editing), and **Agent** (executes edits & commands).
   - **Context Mentions:** `@file`, `@folder`, `@symbol`, `@codebase`, `@git`, `@terminal`, `@debug`, and `@docs`.
     - **`@docs` Scope [Agent Call]:** Lightweight on-demand fetch of a single URL or local doc file converted to clean Markdown and attached to the active turn (no recursive crawler or separate docs vector index in v1; full indexed doc libraries are deferred post-v1).
   - **Agent Toolset:**
     - `read_file`, `search_text` (ripgrep), `query_graph` (AST symbol/caller lookup), `semantic_search` (`@codebase`)
     - `edit_file` (search-and-replace / unified diff with fuzzy fallback), `create_file`, `delete_file`
     - `run_terminal_command` (runs inside integrated PTY, streams output back to Agent)
     - `get_diagnostics` (reads live LSP errors/warnings for modified files)
     - `get_debug_state` (reads active DAP session state)
   - **Safety & Trust Guardrails [Agent Call]:**
     - **Turn Checkpoints (File-Tool Scope) [Agent Call]:** Before any Agent file-tool write (`edit_file`, `create_file`, `delete_file`), the sidecar snapshots the affected files into a lightweight per-workspace local checkpoint store so the user can review file-by-file diffs and roll back an entire turn or individual file in 1 click. Workspace mutations caused by `run_terminal_command` (e.g., `npm install`, code generators) are outside file-checkpoint rollback and noted clearly in the checkpoint UI.
     - **Command Approval Policy:** Configurable modes — *Ask before every command* (default), *Auto-approve safe read/test commands (configurable allowlist)*, or *YOLO / Full auto* (explicit opt-in). Destructive patterns (`rm -rf`, force push, system-wide edits) always require confirmation.

### 5.5 Deep Codebase Understanding & Persistent Project Memory **[Agent Call]**

- **Hybrid AST Knowledge Graph + Semantic Index:**
  - Stored outside the repo under OS user app data (`%APPDATA%/<AppName>/workspaces/<hash>/` on Windows, `~/Library/Application Support/<AppName>/workspaces/<hash>/` on macOS) so repos stay clean.
  - Respects `.gitignore` and optional `.aiignore`.
  - Uses incremental **Tree-sitter** parsing (starting with TypeScript/JavaScript, Python, Go, Rust, Java, C/C++ grammars, extensible via WASM grammars) to build a local **SQLite** symbol & call-edge graph (`files`, `symbols`, `edges`).
  - Splits files along AST boundaries (functions/classes/methods) into semantic chunks with vector embeddings stored in the same local SQLite database.
  - Retrieval combines exact symbol lookup, 1–2 hop graph neighbor expansion (callers/callees/types), and vector similarity—giving high precision at low token cost.
- **Persistent Project Memory:**
  - Per-workspace human-readable Markdown dossiers (`conventions.md`, `decisions.md`, `known-bugs.md`) indexed in SQLite FTS, viewable and editable inside an IDE Memory tab.
  - Agent can suggest adding durable conventions or resolved root causes to memory, requiring user confirmation (or explicit user note) so memory never accumulates hallucinations.

### 5.6 AI-Assisted Debugging **[User-Decided + Agent Call]**
- Bridges directly to VS Code's internal `IDebugService` (DAP):
  - Listens for paused breakpoints, uncaught exceptions, and debug console errors.
  - Extracts structured debug snapshots: exception type/message, call stack (file, line, function), active frame local variables (bounded depth/length, auto-redacting keys/tokens matching env/secret patterns), and recent terminal/test output.
- **User Flows:**
  - **"Diagnose with AI"** button in the Debug toolbar and inline exception widget sends `@debug` context straight to the Agent.
  - Agent correlates the runtime stack & variables with the AST graph, explains the root cause, proposes a minimal patch, and can re-run the failing test command to verify the fix.

---

## 6. Phased Delivery Plan

Because a full Cursor-style IDE is a substantial multi-part system, implementation is structured into four vertical, verifiable phases:

1. **Phase 1 — Thin Fork Bootstrap, Sidecar IPC & Zero-Friction Model Router**
   - Reproducible `code-oss` fetch/patch/build pipeline verified locally on **Windows (Intel x64)** first, then **macOS (Apple Silicon `arm64`)** (with Open VSX configured and local self-signed cert / dev secret-storage strategy for macOS Keychain stability).
   - Local AI sidecar (`packages/ai-engine`) launched & authenticated by the Electron main process.
   - Unified Models & Keys UI (BYOK + OS keychain + Ollama/LM Studio auto-discovery + per-task routing).
   - Native Agent sidebar in **Ask** mode with `@file` context and live token/cost display.
   - *Milestone:* Launchable branded IDE on Windows x64 and Apple Silicon macOS that edits/debugs like VS Code and chats with any cloud or local LLM.

2. **Phase 2 — Core Cursor Coding Workflows**
   - `Cmd/Ctrl+K` floating inline edit widget with streaming inline diff and hunk accept/reject.
   - Fast FIM **Tab** ghost-text autocomplete provider using the `Tab` model slot.
   - Full multi-file **Agent** tool loop (file read/search/edit, integrated terminal execution with approval policy, live LSP diagnostics, file-tool turn checkpoints, and multi-file diff review UI).
   - *Milestone:* Daily-driver Cursor parity for writing and refactoring code.

3. **Phase 3 — Hybrid AST Codebase Graph & Persistent Memory**
   - Incremental Tree-sitter AST graph + AST-chunked semantic vector index in local SQLite (`@codebase`, `@symbol`).
   - Persistent project memory store + Memory editor panel + `@git` and on-demand `@docs` URL/file fetch.
   - *Milestone:* High-precision codebase-wide reasoning on large repositories with low token waste.

4. **Phase 4 — AI-Assisted Debugging & Local Packaging**
   - Deep `IDebugService` / DAP bridge (`@debug` snapshots with secret redaction, inline exception "Diagnose with AI" action, automated fix-and-retest loop).
   - Local native packaging scripts for Windows x64 installer and macOS Apple Silicon `.app`/`.dmg`.
   - *Milestone:* Complete daily-driver IDE ready for side-by-side use on Windows (Intel x64) and macOS (Apple Silicon).

---

## 7. What's Left to the Builder

The planner and implementer are explicitly free to decide these details without re-asking:
- Exact npm/Node libraries for SQLite + vector search (e.g., `better-sqlite3` + `sqlite-vec` vs pure-JS/WASM fallback) and Tree-sitter WASM bindings, provided they build cleanly on both Windows and macOS.
- Exact JSON-RPC message schemas inside `packages/ai-protocol/` and internal folder structure inside `packages/ai-engine/`.
- Exact system prompt templates, FIM prompt formatting per model family, and diff-matching heuristics.
- Exact visual styling of the AI panels, provided they inherit VS Code theme CSS variables cleanly (supporting both dark and light themes) and follow clean, low-latency UI craft.
- Choice of pinned upstream `microsoft/vscode` stable release tag (latest stable LTS-friendly release at build time).
