import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AskHandler, type AskEmit } from './chat/ask-handler.js';
import {
  DEFAULT_MAX_BYTES_PER_FILE,
  type FileAttachment,
  type ResolveFileMentionsResult,
  resolveFileMentions,
} from './context/file-context.js';
import {
  type AdapterAuth,
  type ChatMessage,
  type DiscoverLocalProvidersOptions,
  type DiscoverLocalProvidersResult,
  type ProviderAdapter,
  type StreamChatInput,
  type StreamChunk,
  type TestConnectionResult,
  createAdapter,
  discoverLocalProviders,
  redactSecrets,
} from './providers/index.js';
import {
  ModelRouter,
  type ModelRouterOptions,
  type ResolvedRoleModel,
  type SafeRouterConfig,
} from './router/model-router.js';
import {
  type SidecarServer,
  type StartSidecarServerOptions,
  startSidecarServer,
} from './server/ws-server.js';

export {
  AskHandler,
  DEFAULT_MAX_BYTES_PER_FILE,
  ModelRouter,
  createAdapter,
  discoverLocalProviders,
  redactSecrets,
  resolveFileMentions,
  startSidecarServer,
  type AdapterAuth,
  type AskEmit,
  type ChatMessage,
  type DiscoverLocalProvidersOptions,
  type DiscoverLocalProvidersResult,
  type FileAttachment,
  type ModelRouterOptions,
  type ProviderAdapter,
  type ResolveFileMentionsResult,
  type ResolvedRoleModel,
  type SafeRouterConfig,
  type SidecarServer,
  type StartSidecarServerOptions,
  type StreamChatInput,
  type StreamChunk,
  type TestConnectionResult,
};

async function runCli(): Promise<void> {
  const sessionToken = process.env.IDE_SIDECAR_TOKEN?.trim();
  if (!sessionToken) {
    process.stderr.write(
      'Missing required environment variable: IDE_SIDECAR_TOKEN\n'
    );
    process.exit(1);
    return;
  }

  const rawPort = process.env.IDE_SIDECAR_PORT;
  const port =
    rawPort !== undefined && rawPort.trim() !== '' ? Number(rawPort) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    process.stderr.write(
      `Invalid IDE_SIDECAR_PORT value: '${rawPort ?? ''}'\n`
    );
    process.exit(1);
    return;
  }

  const router = new ModelRouter();
  const askHandler = new AskHandler(router);
  const server = await startSidecarServer({
    sessionToken,
    router,
    askHandler,
    port,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });

  process.stdout.write(
    `${JSON.stringify({ ready: true, host: server.host, port: server.port })}\n`
  );
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  runCli().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Sidecar startup failed: ${message}\n`);
    process.exit(1);
  });
}
