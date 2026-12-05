import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarSupervisor } from '../packages/vscode-ai-contrib/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sidecarEntryPath = path.join(
  repoRoot,
  'packages',
  'ai-engine',
  'dist',
  'index.js'
);

async function main() {
  if (!fs.existsSync(sidecarEntryPath)) {
    throw new Error(
      `Built sidecar entrypoint not found at ${sidecarEntryPath}. Run "npm run build" first.`
    );
  }

  const supervisor = new SidecarSupervisor({
    sidecarEntryPath,
    readyTimeoutMs: 10_000,
    requestTimeoutMs: 15_000,
  });

  try {
    await supervisor.start();

    const ping = await supervisor.request('health.ping', {});
    if (!ping.ok) {
      throw new Error('Sidecar health.ping returned ok=false');
    }

    const discovery = await supervisor.request('providers.discoverLocal', {});

    process.stdout.write(
      `Sidecar health.ping: ok=true (uptimeMs=${ping.uptimeMs ?? 0})\n`
    );
    process.stdout.write('Local LLM provider probe summary:\n');

    for (const status of discovery.statuses) {
      const state = status.reachable ? 'reachable' : 'unreachable';
      const detail = status.error ? ` (${status.error})` : '';
      process.stdout.write(
        `  - ${status.provider} @ ${status.baseUrl}: ${state}${detail}\n`
      );
    }

    process.stdout.write(
      `Detected local models (${discovery.models.length}): ${
        discovery.models.length > 0
          ? discovery.models.map((m) => `${m.provider}:${m.id}`).join(', ')
          : 'none'
      }\n`
    );
  } finally {
    await supervisor.stop();
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    process.stderr.write(
      `Sidecar smoke test failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  });
