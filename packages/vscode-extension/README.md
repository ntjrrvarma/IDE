# OpenCursor AI

Cursor-style bring-your-own-key (BYOK) and local-first AI coding assistant for VS Code and VSCodium on Windows, macOS (Apple Silicon & Intel), and Linux.

## Features
- **Zero-Friction BYOK:** Connect OpenAI, Anthropic, Google Gemini, OpenRouter, or any custom OpenAI-compatible endpoint. API keys are stored natively in your OS Keychain (Windows DPAPI / macOS Keychain) via VS Code SecretStorage.
- **Auto-Detected Local LLMs:** Automatically discovers local **Ollama** (`11434`), **LM Studio** (`1234`), and **llama.cpp** (`8080`) servers with `$0.00` cost tracking.
- **Per-Task Model Routing:** Assign a global default model or dedicated models for `Agent`, `Inline`, `Tab`, and `Embeddings`.
- **Ask Chat with `@file` Context:** Attach workspace files safely (workspace-jailed, binary-safe, UTF-8 truncation), stream responses with live token/cost/context-fill metrics, and cancel mid-stream.

## Install from `.vsix`
1. Open VS Code or VSCodium.
2. Open Extensions (`Ctrl+Shift+X` / `Cmd+Shift+X`) → click the `...` menu → **Install from VSIX...**
3. Select `opencursor-0.1.0.vsix`.
4. Click the **OpenCursor AI** diamond icon in the Activity Bar, paste any API key or click **Refresh Local LLMs**, select a default model, and start chatting.
