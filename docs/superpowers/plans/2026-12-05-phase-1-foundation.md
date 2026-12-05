# Phase 1: Thin Fork Bootstrap, Sidecar IPC & Model Router Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the Phase 1 foundation of the Cursor-style AI IDE: a decoupled local TypeScript AI sidecar with zero-friction BYOK + auto-detected local LLM routing and `@file` Ask-mode chat, a VS Code workbench AI contribution layer with OS-keychain secret storage and sidecar supervision, and a reproducible patch-managed `code-oss` fork bootstrap pipeline for Windows (Intel x64) and macOS (Apple Silicon `arm64`).

**Architecture:** All AI intelligence (provider adapters, local LLM discovery, per-task model routing, `@file` context resolution, streaming Ask chat, and token/cost telemetry) lives in a standalone Node.js/TypeScript sidecar (`packages/ai-engine`) speaking typed JSON-RPC 2.0 over a loopback-only (`127.0.0.1`) WebSocket secured by an ephemeral per-session Bearer token. The thin VS Code fork (`packages/vscode-ai-contrib` + minimal `patches/`) spawns and supervises the sidecar, stores API keys encrypted via Electron `safeStorage` (with a local encrypted dev fallback for unsigned macOS builds), and renders the Models & Keys drawer, status-bar pill, and native Ask sidebar. Phases 2–4 (Tab FIM + `Cmd/Ctrl+K` + Agent, AST Graph + Memory, AI Debugging + Packaging) will each receive their own dedicated plans after Phase 1 is verified.

**Tech Stack:** TypeScript 5, Node.js 22+ / npm Workspaces, Vitest, Zod, `ws` (WebSocket), native `fetch` (Node), Electron `safeStorage` abstraction, Git patch-managed `microsoft/vscode` (`code-oss`) + Open VSX.

**Spec:** `docs/superpowers/specs/2026-12-05-ai-ide-design.md`

## Global Constraints

- **Target Platforms:** Windows (Intel x64) and macOS (Apple Silicon `arm64`); verify Windows first in Phase 1, normalize Windows/POSIX paths, shell commands, and `Ctrl` vs `Cmd` keybindings.
- **Workspaces (v1):** Local host directories only; no WSL or Remote-SSH proxying.
- **Extension Marketplace:** Open VSX (`https://open-vsx.org/vscode/gallery` and `https://open-vsx.org/vscode/item`) configured in `product.json`.
- **Loopback & Auth:** Sidecar binds strictly to `127.0.0.1` on an ephemeral port (`0`), authenticated via a randomly generated 32-byte hex per-session Bearer token, cleanly terminated on IDE exit.
- **Secret Security:** API keys are encrypted at rest via Electron `safeStorage` (Windows DPAPI / macOS Keychain), with a local self-signed macOS build cert + optional dev-mode encrypted fallback; keys are injected into the sidecar in memory only and never written plaintext to disk or logs.
- **Repo Cleanliness:** Never write `.ai` state or plaintext keys into user workspaces; keep upstream `code-oss` clone inside gitignored `.upstream/vscode/`.
- **Minimal Fork Surface:** Custom workbench code stays isolated in `packages/vscode-ai-contrib/` (mounted at `src/vs/workbench/contrib/ai/`) with minimal version-pinned patches in `patches/`.

## Review Focus

1. **Unauthenticated or cross-origin local WebSocket connection:** A local process or browser tab connects to `ws://127.0.0.1:<port>` with a missing/invalid Bearer token or non-empty `Origin` header → sidecar rejects with HTTP `401`/`403` before WebSocket upgrade. *(Pinned in Task 6)*
2. **Dead, slow, or malformed local LLM server during discovery:** Ollama (`11434`), LM Studio (`1234`), or llama.cpp (`8080`) refuses connection, stalls past `1500ms`, or returns invalid JSON → discovery isolates the fault per server and still returns healthy providers without throwing. *(Pinned in Task 2)*
3. **Path traversal, binary, or oversized `@file` attachment:** `@file` points outside workspace root (`../../.env`), to a binary file (null bytes), or to a file larger than `256 KB` → resolver blocks traversal, skips binary with a warning, and truncates oversized text deterministically. *(Pinned in Task 5)*
4. **API key leakage in errors, logs, or persisted settings:** Provider HTTP error (401/500) or router config export occurs → raw API key never appears in error messages, serialized state, or disk config. *(Pinned in Task 3 & Task 4)*
5. **Sidecar crash mid-stream or upstream patch conflict:** Sidecar exits unexpectedly while streaming a chat response, or a `code-oss` patch fails dry-run against upstream → supervisor fails pending streams cleanly and restarts with bounded backoff; patch runner aborts atomically without modifying the upstream tree. *(Pinned in Task 7 & Task 9)*

---

## File Structure Map

- Root: `package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore` (add `node_modules/`, `dist/`, `.upstream/`)
- `packages/ai-protocol/` — Shared JSON-RPC 2.0 + Zod protocol contracts (`src/providers.ts`, `src/rpc.ts`, `src/telemetry.ts`, `src/index.ts`)
- `packages/ai-engine/` — Standalone local AI sidecar:
  - `src/providers/types.ts`, `src/providers/pricing.ts`, `src/providers/discovery.ts`
  - `src/providers/openai-compatible.ts`, `src/providers/anthropic.ts`, `src/providers/gemini.ts`, `src/providers/ollama.ts`
  - `src/router/model-router.ts`
  - `src/context/file-context.ts`, `src/chat/ask-handler.ts`
  - `src/server/ws-server.ts`, `src/index.ts`
- `packages/vscode-ai-contrib/` — Custom VS Code workbench AI layer:
  - `src/secret-store.ts`, `src/sidecar-supervisor.ts`
  - `src/models-controller.ts`, `src/ask-controller.ts`, `src/workbench-registration.ts`, `src/index.ts`
- `scripts/` & `patches/` — Reproducible `code-oss` fork bootstrap:
  - `scripts/fork-config.json`, `scripts/check-prereqs.mjs`, `scripts/patch-runner.mjs`, `scripts/bootstrap-fork.mjs`, `scripts/sign-macos-local.sh`
  - `patches/0001-open-vsx-and-branding.patch`, `patches/0002-register-ai-contrib.patch`

---

### Task 1: Monorepo Workspace & Shared AI Protocol (`packages/ai-protocol`)

**Files:**
- Modify: `.gitignore`
- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `vitest.config.ts`
- Create: `packages/ai-protocol/package.json`
- Create: `packages/ai-protocol/tsconfig.json`
- Create: `packages/ai-protocol/src/providers.ts`
- Create: `packages/ai-protocol/src/telemetry.ts`
- Create: `packages/ai-protocol/src/rpc.ts`
- Create: `packages/ai-protocol/src/index.ts`
- Test: `packages/ai-protocol/test/protocol.test.ts`

**Interfaces:**
- Consumes: none (foundation package)
- Produces:
  - `ProviderId` (`'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'custom' | 'ollama' | 'lmstudio' | 'llamacpp'`)
  - `TaskRole` (`'default' | 'tab' | 'inline' | 'agent' | 'embeddings'`)
  - `ModelDescriptor` (`{ id: string; provider: ProviderId; displayName: string; contextWindow?: number; isLocal: boolean }`)
  - `ProviderConfig` (`{ provider: ProviderId; baseUrl?: string; enabled: boolean }`) — intentionally excludes `apiKey`
  - `RoutingConfig` (`Record<TaskRole, { provider: ProviderId; modelId: string } | null>`)
  - `TurnTelemetry` (`{ provider: ProviderId; modelId: string; inputTokens: number; outputTokens: number; contextWindow: number; estimatedCostUsd: number; latencyMs: number; isLocal: boolean }`)
  - `AskRequest` (`{ requestId: string; workspaceRoot: string; prompt: string; fileMentions: string[]; role?: TaskRole }`)
  - `RpcRequestSchema`, `RpcResponseSchema`, `RpcNotificationSchema`, `RpcMethod` (`'health.ping' | 'providers.setCredentials' | 'providers.testConnection' | 'providers.discoverLocal' | 'models.list' | 'routing.setConfig' | 'routing.getConfig' | 'chat.ask' | 'chat.cancel'`), `RpcParams<M>`, `RpcResult<M>`, `RpcNotification`
  - `parseRpcRequest(raw: unknown): RpcRequest`

- [ ] **Step 1: Initialize git repo, `.gitignore`, and root npm workspace config**

Initialize git if `.git` does not exist (`git init`), append `node_modules/`, `dist/`, `.upstream/`, and `*.tsbuildinfo` to `.gitignore` (preserving existing `/.agents/` and `/AI_ECOSYSTEM_PLAYBOOK.md` entries). Create root `package.json` with `"workspaces": ["packages/*"]`, scripts (`test`, `typecheck`, `build`), and devDependencies (`typescript`, `vitest`, `@types/node`), plus `tsconfig.base.json` (`strict: true`, `module: "NodeNext"`, `target: "ES2022"`) and `vitest.config.ts` (including both `packages/*/test/**/*.test.ts` and `scripts/test/**/*.test.mjs`). Create `packages/ai-protocol/package.json` (name `"@ide/ai-protocol"`, `zod` dependency) and `tsconfig.json`. Install dependencies (`npm install`).

- [ ] **Step 2: Write the failing protocol test**

Create `packages/ai-protocol/test/protocol.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import {
  ProviderConfigSchema,
  RpcRequestSchema,
  TurnTelemetrySchema,
  parseRpcRequest,
} from '../src/index.js';

describe('ai-protocol schemas', () => {
  it('validates chat.ask request with file mentions and role', () => {
    const req = parseRpcRequest({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'chat.ask',
      params: {
        requestId: 'stream-1',
        workspaceRoot: 'C:/repo',
        prompt: 'Explain auth',
        fileMentions: ['src/auth.ts'],
      },
    });
    expect(req.method).toBe('chat.ask');
  });

  it('strips or rejects apiKey fields from persisted ProviderConfigSchema', () => {
    const parsed = ProviderConfigSchema.parse({
      provider: 'openai',
      enabled: true,
      apiKey: 'sk-should-not-persist',
    });
    expect('apiKey' in parsed).toBe(false);
  });

  it('rejects unknown RPC methods and malformed telemetry', () => {
    expect(() =>
      RpcRequestSchema.parse({ jsonrpc: '2.0', id: '1', method: 'evil.exec', params: {} })
    ).toThrow();
    expect(() =>
      TurnTelemetrySchema.parse({
        provider: 'ollama',
        modelId: 'qwen2.5-coder:7b',
        inputTokens: -1,
        outputTokens: 10,
        contextWindow: 32768,
        estimatedCostUsd: 0,
        latencyMs: 50,
        isLocal: true,
      })
    ).toThrow();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run packages/ai-protocol/test/protocol.test.ts`
Expected: FAIL because `../src/index.js` does not exist.

- [ ] **Step 4: Implement protocol schemas in `packages/ai-protocol/src/`**

Implement:
- `providers.ts`: `ProviderIdSchema`, `TaskRoleSchema`, `ModelDescriptorSchema`, `ProviderConfigSchema` (using Zod default stripping so `apiKey` is never retained), `RoutingConfigSchema`, `LOCAL_PROVIDER_DEFAULTS` (`ollama: 'http://127.0.0.1:11434'`, `lmstudio: 'http://127.0.0.1:1234'`, `llamacpp: 'http://127.0.0.1:8080'`).
- `telemetry.ts`: `TurnTelemetrySchema` enforcing non-negative integers for tokens/contextWindow/latencyMs and non-negative `estimatedCostUsd`.
- `rpc.ts`: Discriminated-union `RpcRequestSchema`, `RpcResponseSchema`, `RpcNotificationSchema` (`'chat.delta'`, `'chat.done'`, `'chat.error'`), and `parseRpcRequest(raw: unknown)`.
- `index.ts`: Barrel re-exports.

- [ ] **Step 5: Run tests and typecheck**

Run: `npx vitest run packages/ai-protocol/test/protocol.test.ts; npm run typecheck`
Expected: PASS (3 tests passing, 0 TypeScript errors).

- [ ] **Step 6: Commit**

```powershell
git add .gitignore package.json package-lock.json tsconfig.base.json vitest.config.ts packages/ai-protocol docs/superpowers
git commit -m "feat(protocol): scaffold monorepo and shared AI JSON-RPC protocol"
```

---

### Task 2: Local LLM Auto-Discovery & Token/Cost Pricing (`packages/ai-engine`)

**Files:**
- Create: `packages/ai-engine/package.json`
- Create: `packages/ai-engine/tsconfig.json`
- Create: `packages/ai-engine/src/providers/pricing.ts`
- Create: `packages/ai-engine/src/providers/discovery.ts`
- Test: `packages/ai-engine/test/discovery-pricing.test.ts`

**Interfaces:**
- Consumes: `ModelDescriptor`, `ProviderId`, `LOCAL_PROVIDER_DEFAULTS` from `@ide/ai-protocol`
- Produces:
  - `discoverLocalProviders(options?: { endpoints?: Partial<Record<'ollama' | 'lmstudio' | 'llamacpp', string>>; timeoutMs?: number; fetchFn?: typeof fetch }): Promise<{ models: ModelDescriptor[]; statuses: LocalProviderStatus[] }>`
  - `LocalProviderStatus` (`{ provider: 'ollama' | 'lmstudio' | 'llamacpp'; baseUrl: string; reachable: boolean; modelCount: number; error?: string }`)
  - `estimateCostUsd(provider: ProviderId, modelId: string, inputTokens: number, outputTokens: number): number`
  - `getModelContextWindow(provider: ProviderId, modelId: string): number`

- [ ] **Step 1: Scaffold `packages/ai-engine/package.json` and write the failing tests**

Create `packages/ai-engine/package.json` depending on `@ide/ai-protocol`, `ws`, `zod` (devDep `@types/ws`) and `tsconfig.json`. Write `packages/ai-engine/test/discovery-pricing.test.ts` covering:
- `discovers Ollama (/api/tags), LM Studio (/v1/models), and llama.cpp (/v1/models) in parallel`
- `isolates connection refused, timeout (>1500ms), and malformed JSON per server without throwing` *(Review Focus #2)*
- `returns $0.00 cost for all local providers and positive USD estimate for known cloud models`

```ts
it('isolates connection refused, timeout, and malformed JSON per server without throwing', async () => {
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('11434')) {
      return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }] }), { status: 200 });
    }
    if (url.includes('1234')) {
      return new Response('<html>not json</html>', { status: 200 });
    }
    // llama.cpp hangs until aborted by timeoutMs
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('AbortError')));
    });
  };
  const result = await discoverLocalProviders({ timeoutMs: 50, fetchFn });
  expect(result.models.map((m) => m.id)).toEqual(['qwen2.5-coder:7b']);
  expect(result.statuses.find((s) => s.provider === 'ollama')?.reachable).toBe(true);
  expect(result.statuses.find((s) => s.provider === 'lmstudio')?.reachable).toBe(false);
  expect(result.statuses.find((s) => s.provider === 'llamacpp')?.reachable).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/ai-engine/test/discovery-pricing.test.ts`
Expected: FAIL because `discovery.ts` and `pricing.ts` do not exist.

- [ ] **Step 3: Implement `pricing.ts` and `discovery.ts`**

- `pricing.ts`: Implement `estimateCostUsd(...)` returning `0` for `ollama`, `lmstudio`, `llamacpp`, and computing `(inputTokens / 1e6) * inRate + (outputTokens / 1e6) * outRate` from a prefix-matched cloud rate table (OpenAI, Anthropic, Gemini, OpenRouter default `0` if unknown), plus `getModelContextWindow(...)` with sensible defaults (`128000` OpenAI/OpenRouter, `200000` Anthropic, `1000000` Gemini, `32768` local default).
- `discovery.ts`: Probe Ollama (`GET /api/tags`), LM Studio (`GET /v1/models`), and llama.cpp (`GET /v1/models`) concurrently with `Promise.all` and an `AbortController` timer defaulting to `1500ms`. Catch network, abort, HTTP non-2xx, and JSON parse failures per provider so every provider yields a deterministic `LocalProviderStatus`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run packages/ai-engine/test/discovery-pricing.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add packages/ai-engine
git commit -m "feat(ai-engine): add fault-isolated local LLM discovery and pricing"
```

---

### Task 3: BYOK & Local Provider Streaming Adapters (`packages/ai-engine`)

**Files:**
- Create: `packages/ai-engine/src/providers/types.ts`
- Create: `packages/ai-engine/src/providers/redact.ts`
- Create: `packages/ai-engine/src/providers/openai-compatible.ts`
- Create: `packages/ai-engine/src/providers/anthropic.ts`
- Create: `packages/ai-engine/src/providers/gemini.ts`
- Create: `packages/ai-engine/src/providers/ollama.ts`
- Test: `packages/ai-engine/test/adapters.test.ts`

**Interfaces:**
- Consumes: `ProviderId`, `ModelDescriptor` from `@ide/ai-protocol`
- Produces:
  - `ChatMessage` (`{ role: 'system' | 'user' | 'assistant'; content: string }`)
  - `StreamChunk` (`{ textDelta: string } | { usage: { inputTokens: number; outputTokens: number } }`)
  - `ProviderAdapter` (`{ readonly provider: ProviderId; testConnection(opts: AdapterAuth): Promise<{ ok: boolean; models: ModelDescriptor[]; error?: string }>; streamChat(opts: StreamChatInput): AsyncIterable<StreamChunk> }`)
  - `redactSecrets(text: string, secrets: string[]): string`
  - `createAdapter(provider: ProviderId, fetchFn?: typeof fetch): ProviderAdapter`

- [ ] **Step 1: Write the failing adapter tests**

Create `packages/ai-engine/test/adapters.test.ts` using mocked `fetchFn` streaming `ReadableStream` bodies to verify:
- OpenAI-compatible SSE stream (`data: {"choices":[{"delta":{"content":"Hi"}}]}` + final usage chunk + `data: [DONE]`) yields text deltas and token usage.
- Anthropic SSE stream (`content_block_delta` + `message_start` / `message_delta` usage) yields text deltas and token usage.
- Gemini SSE/JSON stream (`candidates[0].content.parts[0].text` + `usageMetadata`) yields text deltas and token usage.
- Ollama NDJSON stream (`{"message":{"content":"Hi"},"done":false}` + final `done: true` with `prompt_eval_count`/`eval_count`) yields text deltas and token usage.
- `testConnection` and `streamChat` redact the raw API key from all returned/thrown error strings *(Review Focus #4)*:
```ts
it('redacts raw API keys from provider error messages', async () => {
  const secret = 'sk-live-super-secret-999';
  const fetchFn: typeof fetch = async () =>
    new Response(`Unauthorized key: ${secret}`, { status: 401 });
  const adapter = createAdapter('openai', fetchFn);
  const res = await adapter.testConnection({ apiKey: secret });
  expect(res.ok).toBe(false);
  expect(res.error).not.toContain(secret);
  expect(res.error).toContain('[REDACTED]');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/ai-engine/test/adapters.test.ts`
Expected: FAIL because adapter files do not exist.

- [ ] **Step 3: Implement `types.ts`, `redact.ts`, and the four provider adapters**

- `redact.ts`: Implement `redactSecrets(text, secrets)` replacing any non-empty secret string (and common `sk-...` / `AIza...` bearer tokens echoed in URLs like Gemini `?key=`) with `[REDACTED]`.
- `openai-compatible.ts`: Handles `openai`, `openrouter`, `custom`, `lmstudio`, and `llamacpp`; sends `stream: true` + `stream_options: { include_usage: true }` (omitting `stream_options` when `isLocal` is true if server rejects unknown keys, or handling missing usage gracefully via character/4 fallback).
- `anthropic.ts`: Calls `https://api.anthropic.com/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`, separating `system` messages into the top-level `system` field.
- `gemini.ts`: Calls `generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse` passing the API key in the `x-goog-api-key` header (not query string, preventing URL-leakage in logs).
- `ollama.ts`: Calls `{baseUrl}/api/chat` with `stream: true` and parses line-delimited JSON.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run packages/ai-engine/test/adapters.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add packages/ai-engine/src/providers packages/ai-engine/test/adapters.test.ts
git commit -m "feat(ai-engine): add streaming BYOK and local LLM adapters with secret redaction"
```

---

### Task 4: Model Router & In-Memory Credential Registry (`packages/ai-engine`)

**Files:**
- Create: `packages/ai-engine/src/router/model-router.ts`
- Test: `packages/ai-engine/test/model-router.test.ts`

**Interfaces:**
- Consumes: `ProviderAdapter`, `createAdapter`, `discoverLocalProviders`, `estimateCostUsd`, `getModelContextWindow`
- Produces:
  - `class ModelRouter`:
    - `setCredentials(provider: ProviderId, apiKey: string | null, baseUrl?: string): void`
    - `testConnection(provider: ProviderId): Promise<{ ok: boolean; models: ModelDescriptor[]; error?: string }>`
    - `setRouting(config: Partial<RoutingConfig>): RoutingConfig`
    - `getRouting(): RoutingConfig`
    - `exportSafeConfig(): { providers: ProviderConfig[]; routing: RoutingConfig }` (never includes API keys)
    - `resolveModelForRole(role: TaskRole): { provider: ProviderId; modelId: string; adapter: ProviderAdapter; auth: AdapterAuth }`
    - `listModels(): Promise<{ models: ModelDescriptor[]; localStatuses: LocalProviderStatus[] }>`

- [ ] **Step 1: Write the failing ModelRouter tests**

Create `packages/ai-engine/test/model-router.test.ts` verifying:
- `falls back to default slot when a task-specific role (tab/inline/agent) is null`
- `uses role-specific override when configured (e.g. ollama for tab, anthropic for agent)`
- `exportSafeConfig never exposes in-memory API keys` *(Review Focus #4)*
- `testConnection caches discovered cloud models into listModels alongside auto-discovered local models`

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/ai-engine/test/model-router.test.ts`
Expected: FAIL because `model-router.ts` does not exist.

- [ ] **Step 3: Implement `ModelRouter` in `packages/ai-engine/src/router/model-router.ts`**

Keep API keys in a private `#keys = new Map<ProviderId, string>()` field (non-enumerable, excluded from `JSON.stringify` and `exportSafeConfig()`). Throw a clear actionable error (`"No model configured for role '<role>' or default"`) if neither the requested role nor `default` is configured.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run packages/ai-engine/test/model-router.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add packages/ai-engine/src/router packages/ai-engine/test/model-router.test.ts
git commit -m "feat(ai-engine): add per-task ModelRouter with in-memory credential registry"
```

---

### Task 5: Workspace-Jailed `@file` Context Resolver & Ask-Mode Chat Handler (`packages/ai-engine`)

**Files:**
- Create: `packages/ai-engine/src/context/file-context.ts`
- Create: `packages/ai-engine/src/chat/ask-handler.ts`
- Test: `packages/ai-engine/test/ask-handler.test.ts`

**Interfaces:**
- Consumes: `ModelRouter`, `TurnTelemetry`, `estimateCostUsd`, `getModelContextWindow`
- Produces:
  - `resolveFileMentions(workspaceRoot: string, mentions: string[], maxBytesPerFile?: number): Promise<{ attachments: FileAttachment[]; warnings: string[] }>`
  - `FileAttachment` (`{ relativePath: string; content: string; truncated: boolean }`)
  - `class AskHandler`:
    - `runAsk(input: AskRequest, emit: { onDelta(text: string): void; onWarning(msg: string): void }, signal?: AbortSignal): Promise<TurnTelemetry>`

- [ ] **Step 1: Write the failing `@file` and AskHandler tests**

Create `packages/ai-engine/test/ask-handler.test.ts` using a temp workspace directory (`fs.mkdtempSync`) verifying:
- `resolves valid workspace-relative @file mentions on Windows and POSIX paths`
- `blocks path traversal (../../secret.env), skips binary files (null bytes), and truncates files exceeding 256 KB deterministically` *(Review Focus #3)*:
```ts
it('blocks traversal, skips binary files, and truncates oversized files', async () => {
  // create binary.bin with \x00 and big.ts with 300_000 bytes inside tmpRoot
  const res = await resolveFileMentions(tmpRoot, ['../outside.txt', 'binary.bin', 'big.ts']);
  expect(res.attachments.map((a) => a.relativePath)).toEqual(['big.ts']);
  expect(res.attachments[0].truncated).toBe(true);
  expect(Buffer.byteLength(res.attachments[0].content, 'utf8')).toBeLessThanOrEqual(262_144 + 64);
  expect(res.warnings).toHaveLength(2);
});
```
- `streams deltas from ModelRouter and returns accurate TurnTelemetry with latency, token counts, and $0 cost for local models`
- `aborts streaming cleanly when AbortSignal triggers`

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/ai-engine/test/ask-handler.test.ts`
Expected: FAIL because `file-context.ts` and `ask-handler.ts` do not exist.

- [ ] **Step 3: Implement `file-context.ts` and `ask-handler.ts`**

- `file-context.ts`: Resolve canonical paths with `path.resolve`, verify `path.relative(rootReal, targetReal)` does not start with `..` and is not absolute, inspect first 8 KB for `0x00` bytes to detect binary files, and truncate text files at `maxBytesPerFile` (default `262_144` = 256 KB) appending `\n/* [truncated at 256 KB] */`.
- `ask-handler.ts`: Build system + user messages incorporating formatted `@file` blocks, stream via `modelRouter.resolveModelForRole(input.role ?? 'agent')`, fall back to `Math.ceil(chars / 4)` token estimation only if a provider omits usage metadata, and return a `TurnTelemetry` object.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run packages/ai-engine/test/ask-handler.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add packages/ai-engine/src/context packages/ai-engine/src/chat packages/ai-engine/test/ask-handler.test.ts
git commit -m "feat(ai-engine): add workspace-jailed @file resolver and Ask-mode handler"
```

---

### Task 6: Authenticated Loopback WebSocket JSON-RPC Server (`packages/ai-engine`)

**Files:**
- Create: `packages/ai-engine/src/server/ws-server.ts`
- Create: `packages/ai-engine/src/index.ts`
- Test: `packages/ai-engine/test/ws-server.test.ts`

**Interfaces:**
- Consumes: `parseRpcRequest`, `ModelRouter`, `AskHandler`
- Produces:
  - `startSidecarServer(options: { sessionToken: string; router: ModelRouter; askHandler: AskHandler; port?: number }): Promise<{ port: number; host: '127.0.0.1'; close(): Promise<void> }>`
  - CLI entrypoint `packages/ai-engine/src/index.ts`: reads `IDE_SIDECAR_TOKEN` from env (exits non-zero if missing), starts server on `127.0.0.1:0`, prints `JSON.stringify({ ready: true, host: '127.0.0.1', port })` on stdout, and handles `SIGINT`/`SIGTERM` cleanly.

- [ ] **Step 1: Write the failing WebSocket security & RPC tests**

Create `packages/ai-engine/test/ws-server.test.ts` verifying:
- `rejects missing token (401), wrong token (401), and browser Origin header (403) before WebSocket upgrade` *(Review Focus #1)*:
```ts
it('rejects unauthenticated and browser-origin upgrade requests', async () => {
  await expect(connectWs(server.port, {})).rejects.toThrow(/401/);
  await expect(connectWs(server.port, { Authorization: 'Bearer wrong' })).rejects.toThrow(/401/);
  await expect(
    connectWs(server.port, { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' })
  ).rejects.toThrow(/403/);
});
```
- `handles health.ping, providers.setCredentials, routing.setConfig, chat.ask streaming notifications, and chat.cancel over authenticated loopback WebSocket`

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/ai-engine/test/ws-server.test.ts`
Expected: FAIL because `ws-server.ts` does not exist.

- [ ] **Step 3: Implement `ws-server.ts` and `src/index.ts`**

Use Node's `http.createServer` bound strictly to `'127.0.0.1'` + `WebSocketServer({ noServer: true })`. In the `'upgrade'` handler: reject if `req.headers.origin` is present (`HTTP/1.1 403 Forbidden`), compare `Authorization: Bearer <token>` using `crypto.timingSafeEqual` (reject with `HTTP/1.1 401 Unauthorized`), and only then call `wss.handleUpgrade`. Track active `chat.ask` `AbortController`s by `requestId` so `chat.cancel` aborts in-flight streams immediately.

- [ ] **Step 4: Run tests and build `packages/ai-engine`**

Run: `npx vitest run packages/ai-engine; npm run typecheck`
Expected: PASS (all `ai-engine` tests green).

- [ ] **Step 5: Commit**

```powershell
git add packages/ai-engine/src/server packages/ai-engine/src/index.ts packages/ai-engine/test/ws-server.test.ts
git commit -m "feat(ai-engine): add authenticated loopback WebSocket JSON-RPC server"
```

---

### Task 7: OS Keychain Secret Store & Sidecar Process Supervisor (`packages/vscode-ai-contrib`)

**Files:**
- Create: `packages/vscode-ai-contrib/package.json`
- Create: `packages/vscode-ai-contrib/tsconfig.json`
- Create: `packages/vscode-ai-contrib/src/secret-store.ts`
- Create: `packages/vscode-ai-contrib/src/sidecar-supervisor.ts`
- Test: `packages/vscode-ai-contrib/test/secret-and-supervisor.test.ts`

**Interfaces:**
- Consumes: `@ide/ai-protocol`, built/runnable `packages/ai-engine` entrypoint
- Produces:
  - `SafeStorageLike` (`{ isEncryptionAvailable(): boolean; encryptString(plain: string): Buffer; decryptString(enc: Buffer): string }`)
  - `class SecretStore`: `setKey(provider: ProviderId, apiKey: string): Promise<void>`, `getKey(provider: ProviderId): Promise<string | null>`, `deleteKey(provider: ProviderId): Promise<void>`, `listConfiguredProviders(): Promise<ProviderId[]>`
  - `class SidecarSupervisor`:
    - `start(): Promise<void>`
    - `stop(): Promise<void>`
    - `request<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>`
    - `onNotification(listener: (n: RpcNotification) => void): () => void`
    - `getState(): 'stopped' | 'starting' | 'ready' | 'restarting' | 'failed'`

- [ ] **Step 1: Scaffold `packages/vscode-ai-contrib` and write the failing tests**

Create `packages/vscode-ai-contrib/package.json` (`@ide/ai-protocol`, `ws`) and `tsconfig.json`. Write `packages/vscode-ai-contrib/test/secret-and-supervisor.test.ts` verifying:
- `SecretStore encrypts keys via SafeStorageLike and never writes plaintext keys to storage file`
- `SecretStore falls back cleanly to AES-256-GCM dev-mode encryption when safeStorage is unavailable (unsigned macOS dev builds)`
- `SidecarSupervisor spawns child process with random 32-byte token, completes health.ping, rejects pending requests and restarts with bounded backoff on unexpected crash, and terminates child on stop()` *(Review Focus #5)*

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/vscode-ai-contrib/test/secret-and-supervisor.test.ts`
Expected: FAIL because `secret-store.ts` and `sidecar-supervisor.ts` do not exist.

- [ ] **Step 3: Implement `secret-store.ts` and `sidecar-supervisor.ts`**

- `secret-store.ts`: Persist only base64 ciphertext envelopes `{ mode: 'safeStorage' | 'dev-aes-gcm', iv?, tag?, data }` under OS app data (mode `0o600` on POSIX); never store plaintext keys.
- `sidecar-supervisor.ts`: Generate 32 random bytes (`crypto.randomBytes(32).toString('hex')`) passed solely via child env `IDE_SIDECAR_TOKEN`, parse `{ ready: true, port }` from stdout, connect authenticated WebSocket, reject all in-flight RPC promises and emit a synthetic `chat.error` notification for active streams on unexpected child exit, and restart with exponential backoff capped at 3 retries before entering `'failed'`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run packages/vscode-ai-contrib/test/secret-and-supervisor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add packages/vscode-ai-contrib
git commit -m "feat(vscode-ai-contrib): add OS keychain SecretStore and SidecarSupervisor"
```

---

### Task 8: Workbench Models Drawer & Ask-Mode Sidebar Controllers (`packages/vscode-ai-contrib`)

**Files:**
- Create: `packages/vscode-ai-contrib/src/models-controller.ts`
- Create: `packages/vscode-ai-contrib/src/ask-controller.ts`
- Create: `packages/vscode-ai-contrib/src/workbench-registration.ts`
- Create: `packages/vscode-ai-contrib/src/index.ts`
- Test: `packages/vscode-ai-contrib/test/controllers.test.ts`

**Interfaces:**
- Consumes: `SecretStore`, `SidecarSupervisor`, `@ide/ai-protocol`
- Produces:
  - `class ModelsController`: `initialize(): Promise<void>`, `saveApiKeyAndTest(provider: ProviderId, apiKey: string, baseUrl?: string): Promise<{ ok: boolean; models: ModelDescriptor[]; error?: string }>`, `refreshLocalModels(): Promise<LocalProviderStatus[]>`, `setRoleModel(role: TaskRole, provider: ProviderId, modelId: string): Promise<RoutingConfig>`, `getStatusBarLabel(): string`
  - `class AskController`: `sendPrompt(input: { workspaceRoot: string; prompt: string; fileMentions: string[] }): Promise<void>`, `cancelActive(): Promise<void>`, `getTranscript(): AskTurn[]`, `getSessionTotals(): { totalTokens: number; totalCostUsd: number; contextFillRatio: number }`
  - `registerAiWorkbenchContribution(host: WorkbenchHostAdapter): Disposable`

- [ ] **Step 1: Write the failing controller tests**

Create `packages/vscode-ai-contrib/test/controllers.test.ts` using a fake `SidecarSupervisor` and in-memory `SecretStore` verifying:
- `ModelsController.initialize loads saved encrypted keys into sidecar memory and discovers local models`
- `saveApiKeyAndTest persists key via SecretStore, triggers live testConnection, populates models, and updates status-bar pill label`
- `AskController appends streaming chat.delta chunks into the active assistant turn, records warnings, updates session token/cost/context-fill metrics on chat.done, and cancels in-flight turns via chat.cancel`

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/vscode-ai-contrib/test/controllers.test.ts`
Expected: FAIL because controller files do not exist.

- [ ] **Step 3: Implement `models-controller.ts`, `ask-controller.ts`, `workbench-registration.ts`, and `index.ts`**

Keep `ModelsController` and `AskController` pure TypeScript with observable state callbacks (zero direct `vs/workbench` imports so they stay 100% unit-testable outside Electron). Put all VS Code workbench UI wiring (status-bar item, command palette entries `ai.openModelsDrawer` / `ai.openAskSidebar`, sidebar webview HTML inheriting `--vscode-*` CSS theme variables, and lifecycle disposal) inside `workbench-registration.ts`.

- [ ] **Step 4: Run tests and full workspace typecheck**

Run: `npx vitest run; npm run typecheck`
Expected: PASS (all unit tests across `ai-protocol`, `ai-engine`, and `vscode-ai-contrib` pass).

- [ ] **Step 5: Commit**

```powershell
git add packages/vscode-ai-contrib/src packages/vscode-ai-contrib/test/controllers.test.ts
git commit -m "feat(vscode-ai-contrib): add Models & Keys drawer and Ask-mode sidebar controllers"
```

---

### Task 9: Patch-Managed `code-oss` Fork Bootstrap & Cross-Platform Build Pipeline (`scripts/` & `patches/`)

**Files:**
- Create: `scripts/fork-config.json`
- Create: `scripts/check-prereqs.mjs`
- Create: `scripts/patch-runner.mjs`
- Create: `scripts/bootstrap-fork.mjs`
- Create: `scripts/sidecar-smoke.mjs`
- Create: `scripts/sign-macos-local.sh`
- Create: `patches/0001-open-vsx-and-branding.patch`
- Create: `patches/0002-register-ai-contrib.patch`
- Test: `scripts/test/fork-pipeline.test.mjs`

**Interfaces:**
- Consumes: built `packages/ai-engine` and `packages/vscode-ai-contrib`
- Produces:
  - `checkPrereqs(env?: PrereqProbe): PrereqReport` (checks Node, Python, Git, VS Build Tools on `win32` / Xcode CLT on `darwin`, and warns if free disk < 15 GB)
  - `applyPatchSeries(repoDir: string, patchesDir: string): { applied: string[] }` (runs `git apply --check` on every patch before applying any; aborts atomically on conflict)
  - `mountContribLayer(repoDir: string, contribSrcDir: string): void` (mounts/copies `packages/vscode-ai-contrib` into `<repoDir>/src/vs/workbench/contrib/ai`)
  - CLI commands in root `package.json`: `npm run fork:check`, `npm run fork:bootstrap`, `npm run sidecar:smoke`

- [ ] **Step 1: Write the failing fork-pipeline tests**

Create `scripts/test/fork-pipeline.test.mjs` using a temporary git repo fixture verifying:
- `checkPrereqs reports missing Windows VS Build Tools or macOS Xcode CLT clearly per platform`
- `applyPatchSeries applies clean patches in lexical order and leaves repo completely unmodified when a later patch fails dry-run check` *(Review Focus #5)*
- `fork-config.json specifies Open VSX gallery URLs (https://open-vsx.org/vscode/gallery) and pinned upstream vscode tag`

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run scripts/test/fork-pipeline.test.mjs`
Expected: FAIL because scripts do not exist.

- [ ] **Step 3: Implement `fork-config.json`, `check-prereqs.mjs`, `patch-runner.mjs`, `bootstrap-fork.mjs`, `sign-macos-local.sh`, and minimal `patches/`**

- `fork-config.json`: Pin stable upstream `microsoft/vscode` tag (e.g. `"1.99.3"`), `productName`, Open VSX `extensionsGallery` URLs, and supported targets (`win32-x64`, `darwin-arm64`).
- `patch-runner.mjs`: Validate every `*.patch` file with `git apply --check` first; only if all pass, apply in sorted order so partial patch drift never corrupts `.upstream/vscode/`.
- `bootstrap-fork.mjs`: Support `--dry-run`, `--skip-build`, and `--target <win32-x64|darwin-arm64>`; shallow-clone pinned upstream tag into `.upstream/vscode`, run `applyPatchSeries`, patch `product.json` with Open VSX config from `fork-config.json`, mount `packages/vscode-ai-contrib` into `src/vs/workbench/contrib/ai`, and invoke the platform `code-oss` dev build.
- `sign-macos-local.sh`: Ad-hoc / stable local self-signed codesign script (`codesign --deep --force --sign "<LOCAL_CERT_NAME>"`) for Apple Silicon macOS builds so `safeStorage` Keychain ACLs survive local rebuilds.
- `sidecar-smoke.mjs`: Spawns `SidecarSupervisor` against the built `packages/ai-engine/dist/index.js`, runs `health.ping` and `providers.discoverLocal`, prints a summary of detected local LLMs, and shuts down cleanly.
- Wire `"fork:check"`, `"fork:bootstrap"`, and `"sidecar:smoke"` scripts into root `package.json`.

- [ ] **Step 4: Run full verification suite**

Run: `npm test; npm run typecheck; npm run build; npm run fork:check`
Expected: All unit/integration tests pass, TypeScript builds cleanly with 0 errors, and `fork:check` prints exact local Windows toolchain readiness status.

- [ ] **Step 5: Commit**

```powershell
git add package.json scripts patches
git commit -m "feat(fork): add patch-managed code-oss bootstrap, prereq check, and macOS signing script"
```
