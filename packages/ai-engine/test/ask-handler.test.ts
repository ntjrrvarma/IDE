import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderId } from '@ide/ai-protocol';
import type {
  AdapterAuth,
  ChatMessage,
  ProviderAdapter,
  StreamChatInput,
  StreamChunk,
} from '../src/providers/index.js';
import { ModelRouter } from '../src/router/model-router.js';
import {
  DEFAULT_MAX_BYTES_PER_FILE,
  resolveFileMentions,
} from '../src/context/file-context.js';
import { AskHandler } from '../src/chat/ask-handler.js';

function createStubAdapter(
  provider: ProviderId,
  onStreamChat: (input: StreamChatInput) => AsyncIterable<StreamChunk>
): ProviderAdapter {
  return {
    provider,
    async testConnection(_auth: AdapterAuth) {
      return { ok: true, models: [] };
    },
    streamChat: onStreamChat,
  };
}

describe('resolveFileMentions', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-file-ctx-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('resolves valid Windows and POSIX relative mentions and normalizes relativePath to POSIX forward slashes', async () => {
    const appPath = path.join(workspaceDir, 'src', 'app.ts');
    const utilPath = path.join(workspaceDir, 'src', 'util.ts');
    fs.writeFileSync(appPath, 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(utilPath, 'export const util = 2;\n', 'utf8');

    const result = await resolveFileMentions(workspaceDir, [
      'src\\app.ts',
      'src/util.ts',
    ]);

    expect(result.warnings).toEqual([]);
    expect(result.attachments).toEqual([
      {
        relativePath: 'src/app.ts',
        content: 'export const app = 1;\n',
        truncated: false,
      },
      {
        relativePath: 'src/util.ts',
        content: 'export const util = 2;\n',
        truncated: false,
      },
    ]);
  });

  it('blocks path traversal, absolute outside paths, and symlinks/junctions pointing outside workspace', async () => {
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');

    const safeFile = path.join(workspaceDir, 'src', 'safe.ts');
    fs.writeFileSync(safeFile, 'export const ok = true;\n', 'utf8');

    const mentions: string[] = ['../outside/secret.txt', secretFile];

    // Directory junction works on unprivileged Windows hosts, and symlinks work on POSIX;
    // sandboxed environments may throw EPERM for both.
    const linkedDir = path.join(workspaceDir, 'linked-outside');
    try {
      fs.symlinkSync(
        outsideDir,
        linkedDir,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      mentions.push('linked-outside/secret.txt');
    } catch {
      // Sandbox or OS policy disallows creating symlinks/junctions.
    }

    // Also attempt a direct file symlink if permitted by the OS.
    const linkedFile = path.join(workspaceDir, 'src', 'escape.txt');
    try {
      fs.symlinkSync(secretFile, linkedFile, 'file');
      mentions.push('src/escape.txt');
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; directory junction above covers jail check.
    }

    mentions.push('src/safe.ts');

    const result = await resolveFileMentions(workspaceDir, mentions);

    expect(result.attachments).toEqual([
      {
        relativePath: 'src/safe.ts',
        content: 'export const ok = true;\n',
        truncated: false,
      },
    ]);
    expect(result.warnings.length).toBe(mentions.length - 1);
    for (const warning of result.warnings) {
      expect(warning.toLowerCase()).toMatch(/outside|blocked|traversal|symlink/);
    }
  });

  it('skips binary files (0x00 in first 8 KB), missing files, and directories with warnings', async () => {
    const binaryPath = path.join(workspaceDir, 'src', 'image.bin');
    const binaryBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]);
    fs.writeFileSync(binaryPath, binaryBuf);

    const textPath = path.join(workspaceDir, 'src', 'notes.md');
    fs.writeFileSync(textPath, '# Notes\n', 'utf8');

    const result = await resolveFileMentions(workspaceDir, [
      'src/image.bin',
      'src/missing.ts',
      'src',
      'src/notes.md',
    ]);

    expect(result.attachments).toEqual([
      {
        relativePath: 'src/notes.md',
        content: '# Notes\n',
        truncated: false,
      },
    ]);
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings[0].toLowerCase()).toContain('binary');
    expect(result.warnings[1].toLowerCase()).toMatch(/missing|not found|unreadable/);
    expect(result.warnings[2].toLowerCase()).toMatch(/directory|not a file/);
  });

  it('truncates files larger than 262_144 bytes deterministically without splitting UTF-8 characters', async () => {
    expect(DEFAULT_MAX_BYTES_PER_FILE).toBe(262_144);

    // Build a buffer slightly over 256 KB ending near boundary with 3-byte UTF-8 chars ('€').
    const prefix = 'a'.repeat(DEFAULT_MAX_BYTES_PER_FILE - 1);
    const largeContent = `${prefix}€€€trailing`;
    const largePath = path.join(workspaceDir, 'src', 'large.txt');
    fs.writeFileSync(largePath, largeContent, 'utf8');

    const result = await resolveFileMentions(workspaceDir, ['src/large.txt']);

    expect(result.warnings).toEqual([]);
    expect(result.attachments).toHaveLength(1);

    const attachment = result.attachments[0];
    expect(attachment.relativePath).toBe('src/large.txt');
    expect(attachment.truncated).toBe(true);
    expect(attachment.content.endsWith('\n/* [truncated at 256 KB] */')).toBe(true);
    expect(attachment.content).not.toContain('\uFFFD');

    const bodyWithoutMarker = attachment.content.slice(
      0,
      attachment.content.length - '\n/* [truncated at 256 KB] */'.length
    );
    expect(Buffer.byteLength(bodyWithoutMarker, 'utf8')).toBeLessThanOrEqual(
      DEFAULT_MAX_BYTES_PER_FILE
    );
    expect(bodyWithoutMarker).toBe(prefix);
  });
});

describe('AskHandler', () => {
  let tmpRoot: string;
  let workspaceDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ask-handler-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('builds system + user prompt with @file blocks, emits warnings, streams deltas, and computes cloud telemetry from provider usage', async () => {
    fs.writeFileSync(
      path.join(workspaceDir, 'src', 'index.ts'),
      'export const answer = 42;\n',
      'utf8'
    );

    let capturedMessages: ChatMessage[] = [];
    let capturedModelId = '';

    const router = new ModelRouter({
      adapterFactory: (provider) =>
        createStubAdapter(provider, async function* (input) {
          capturedMessages = input.messages;
          capturedModelId = input.modelId;
          yield { textDelta: 'The answer ' };
          yield { textDelta: 'is 42.' };
          yield { usage: { inputTokens: 1200, outputTokens: 300 } };
        }),
    });

    router.setCredentials('openai', 'sk-test-openai-key-12345');
    router.setRouting({
      agent: { provider: 'openai', modelId: 'gpt-4o' },
    });

    const handler = new AskHandler(router);
    const deltas: string[] = [];
    const warnings: string[] = [];

    const telemetry = await handler.runAsk(
      {
        requestId: 'req-cloud-1',
        workspaceRoot: workspaceDir,
        prompt: 'What is exported?',
        fileMentions: ['src\\index.ts', '../outside.txt'],
      },
      {
        onDelta: (text) => deltas.push(text),
        onWarning: (msg) => warnings.push(msg),
      }
    );

    expect(capturedModelId).toBe('gpt-4o');
    expect(capturedMessages).toHaveLength(2);
    expect(capturedMessages[0].role).toBe('system');
    expect(capturedMessages[0].content.length).toBeGreaterThan(0);
    expect(capturedMessages[1].role).toBe('user');
    expect(capturedMessages[1].content).toContain('src/index.ts');
    expect(capturedMessages[1].content).toContain('export const answer = 42;');
    expect(capturedMessages[1].content).toContain('What is exported?');

    expect(warnings).toHaveLength(1);
    expect(deltas.join('')).toBe('The answer is 42.');

    expect(telemetry.provider).toBe('openai');
    expect(telemetry.modelId).toBe('gpt-4o');
    expect(telemetry.inputTokens).toBe(1200);
    expect(telemetry.outputTokens).toBe(300);
    expect(telemetry.isLocal).toBe(false);
    expect(telemetry.estimatedCostUsd).toBeGreaterThan(0);
    expect(telemetry.contextWindow).toBe(128_000);
    expect(telemetry.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('falls back to Math.ceil(chars / 4) when provider omits usage and returns $0 cost for local models', async () => {
    fs.writeFileSync(
      path.join(workspaceDir, 'src', 'hello.ts'),
      'console.log("hi");\n',
      'utf8'
    );

    let capturedMessages: ChatMessage[] = [];

    const router = new ModelRouter({
      adapterFactory: (provider) =>
        createStubAdapter(provider, async function* (input) {
          capturedMessages = input.messages;
          yield { textDelta: 'Hello' };
          yield { textDelta: ' world!' }; // 12 chars total -> ceil(12/4) = 3
        }),
    });

    router.setCredentials('ollama', null, 'http://127.0.0.1:11434');
    router.setRouting({
      default: { provider: 'ollama', modelId: 'qwen2.5-coder:7b' },
    });

    const handler = new AskHandler(router);
    const deltas: string[] = [];
    const onWarning = vi.fn();

    const telemetry = await handler.runAsk(
      {
        requestId: 'req-local-1',
        workspaceRoot: workspaceDir,
        prompt: 'Explain hello.ts',
        fileMentions: ['src/hello.ts'],
        role: 'agent',
      },
      {
        onDelta: (text) => deltas.push(text),
        onWarning,
      }
    );

    expect(onWarning).not.toHaveBeenCalled();
    expect(deltas.join('')).toBe('Hello world!');

    const totalInputChars = capturedMessages.reduce(
      (sum, msg) => sum + msg.content.length,
      0
    );

    expect(telemetry.provider).toBe('ollama');
    expect(telemetry.modelId).toBe('qwen2.5-coder:7b');
    expect(telemetry.inputTokens).toBe(Math.ceil(totalInputChars / 4));
    expect(telemetry.outputTokens).toBe(Math.ceil('Hello world!'.length / 4));
    expect(telemetry.isLocal).toBe(true);
    expect(telemetry.estimatedCostUsd).toBe(0);
    expect(telemetry.contextWindow).toBe(32_768);
    expect(telemetry.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('aborts cleanly when AbortSignal triggers mid-stream', async () => {
    const controller = new AbortController();

    const router = new ModelRouter({
      adapterFactory: (provider) =>
        createStubAdapter(provider, async function* (input) {
          yield { textDelta: 'part-1 ' };
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5000);
            input.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });
          if (input.signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          yield { textDelta: 'part-2' };
        }),
    });

    router.setCredentials('openai', 'sk-test-abort-key-12345');
    router.setRouting({
      default: { provider: 'openai', modelId: 'gpt-4o-mini' },
    });

    const handler = new AskHandler(router);
    const deltas: string[] = [];

    const runPromise = handler.runAsk(
      {
        requestId: 'req-abort-1',
        workspaceRoot: workspaceDir,
        prompt: 'Stream something',
        fileMentions: [],
      },
      {
        onDelta: (text) => {
          deltas.push(text);
          controller.abort();
        },
        onWarning: () => {},
      },
      controller.signal
    );

    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(deltas).toEqual(['part-1 ']);
  });
});
