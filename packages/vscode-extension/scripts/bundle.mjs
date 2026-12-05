import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extRoot, '..', '..');
const distDir = path.join(extRoot, 'dist');

async function main() {
  await fs.rm(distDir, { recursive: true, force: true });
  await fs.mkdir(distDir, { recursive: true });

  // 1. Bundle VS Code extension host entrypoint (CJS, vscode external)
  await esbuild.build({
    entryPoints: [path.join(extRoot, 'src', 'extension.ts')],
    outfile: path.join(distDir, 'extension.js'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['vscode'],
    sourcemap: false,
    minify: false,
  });

  // 2. Bundle self-contained local AI sidecar (ESM with createRequire shim for ws)
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'packages', 'ai-engine', 'src', 'index.ts')],
    outfile: path.join(distDir, 'sidecar.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    banner: {
      js: "import { createRequire as __openCursorCreateRequire } from 'node:module'; const require = __openCursorCreateRequire(import.meta.url);",
    },
    sourcemap: false,
    minify: false,
  });

  console.log('Bundled dist/extension.js and dist/sidecar.mjs');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
