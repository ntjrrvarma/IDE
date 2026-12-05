import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPrereqs } from './check-prereqs.mjs';
import {
  applyPatchSeries,
  applyProductConfig,
  mountContribLayer,
} from './patch-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const forkConfigPath = path.join(__dirname, 'fork-config.json');
const patchesDir = path.join(repoRoot, 'patches');
const contribSrcDir = path.join(repoRoot, 'packages', 'vscode-ai-contrib');
const upstreamDir = path.join(repoRoot, '.upstream', 'vscode');

function parseArgs(argv) {
  let dryRun = false;
  let skipBuild = false;
  let target = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-build') {
      skipBuild = true;
    } else if (arg === '--target') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --target');
      }
      target = value;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
      if (!target) {
        throw new Error('Missing value for --target=');
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { dryRun, skipBuild, target };
}

function runCommand(cmd, args, cwd) {
  if (process.platform === 'win32' && cmd === 'npm') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...args], {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
    });
    return;
  }
  execFileSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    windowsHide: true,
  });
}

function resolveGulpTask(target) {
  switch (target) {
    case 'win32-x64':
      return 'vscode-win32-x64';
    case 'darwin-arm64':
      return 'vscode-darwin-arm64';
    default:
      throw new Error(`Unsupported build target: ${target}`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const forkConfig = JSON.parse(fs.readFileSync(forkConfigPath, 'utf8'));

  const defaultTarget = `${process.platform}-${process.arch}`;
  const target = args.target ?? defaultTarget;

  if (!Array.isArray(forkConfig.targets) || !forkConfig.targets.includes(target)) {
    throw new Error(
      `Invalid target '${target}'. Supported targets: ${(forkConfig.targets ?? []).join(', ')}`
    );
  }

  const gulpTask = resolveGulpTask(target);

  if (args.dryRun) {
    const prereqs = checkPrereqs();
    const lines = [
      `[dry-run] Bootstrap plan for ${forkConfig.productName} (${target}):`,
      `  1. Prerequisites: ${prereqs.ok ? 'OK' : `missing/errors (${prereqs.errors.length})`}`,
      `  2. Shallow clone ${forkConfig.upstreamRepo} @ ${forkConfig.upstreamTag} -> ${upstreamDir}`,
      `  3. Apply patch series from ${patchesDir}`,
      `  4. Apply Open VSX + branding overrides to product.json (${forkConfig.extensionsGallery.serviceUrl})`,
      `  5. Mount ${contribSrcDir} -> ${path.join(upstreamDir, 'src', 'vs', 'workbench', 'contrib', 'ai')}`,
      args.skipBuild
        ? '  6. Build skipped (--skip-build)'
        : `  6. Run code-oss build: npm ci && npm run gulp ${gulpTask}`,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  const prereqs = checkPrereqs();
  if (!prereqs.ok) {
    throw new Error(
      `Prerequisite check failed:\n${prereqs.errors.map((e) => `  - ${e}`).join('\n')}`
    );
  }
  for (const warning of prereqs.warnings) {
    process.stderr.write(`WARNING: ${warning}\n`);
  }

  if (!fs.existsSync(upstreamDir)) {
    fs.mkdirSync(path.dirname(upstreamDir), { recursive: true });
    runCommand(
      'git',
      [
        'clone',
        '--depth',
        '1',
        '--branch',
        forkConfig.upstreamTag,
        forkConfig.upstreamRepo,
        upstreamDir,
      ],
      repoRoot
    );
  } else {
    process.stdout.write(
      `Using existing upstream clone at ${upstreamDir}; resetting working tree to ${forkConfig.upstreamTag}...\n`
    );
    runCommand('git', ['checkout', '--', '.'], upstreamDir);
    runCommand('git', ['clean', '-fd'], upstreamDir);
  }

  const { applied } = applyPatchSeries(upstreamDir, patchesDir);
  process.stdout.write(
    `Applied ${applied.length} patch(es): ${applied.join(', ') || 'none'}\n`
  );

  applyProductConfig(upstreamDir, forkConfig);
  process.stdout.write('Applied Open VSX and branding overrides to product.json\n');

  const { targetDir } = mountContribLayer(upstreamDir, contribSrcDir);
  process.stdout.write(`Mounted AI contrib layer at ${targetDir}\n`);

  if (args.skipBuild) {
    process.stdout.write('Skipping code-oss platform build (--skip-build)\n');
    return;
  }

  runCommand('npm', ['ci'], upstreamDir);
  runCommand('npm', ['run', 'gulp', gulpTask], upstreamDir);

  if (target === 'darwin-arm64') {
    process.stdout.write(
      'Build complete. Run scripts/sign-macos-local.sh <path-to-.app> to sign locally.\n'
    );
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
