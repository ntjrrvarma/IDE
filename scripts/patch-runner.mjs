import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function runGit(repoDir, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

/**
 * Validates all *.patch files in lexical order with `git apply --check` before
 * applying any patch, ensuring an atomic abort on conflict with zero tree mutation.
 */
export function applyPatchSeries(repoDir, patchesDir) {
  if (!fs.existsSync(patchesDir)) {
    throw new Error(`Patches directory does not exist: ${patchesDir}`);
  }

  const patchNames = fs
    .readdirSync(patchesDir)
    .filter((name) => name.endsWith('.patch'))
    .sort();

  if (patchNames.length === 0) {
    return { applied: [] };
  }

  const patchPaths = patchNames.map((name) => path.resolve(patchesDir, name));

  // Verify every patch cleanly before mutating any file in repoDir.
  // Passing all patches in order checks both independent and stacked patches in memory.
  runGit(repoDir, ['apply', '--check', ...patchPaths]);

  const applied = [];
  for (let i = 0; i < patchPaths.length; i += 1) {
    runGit(repoDir, ['apply', patchPaths[i]]);
    applied.push(patchNames[i]);
  }

  return { applied };
}

/**
 * Copies packages/vscode-ai-contrib into <repoDir>/src/vs/workbench/contrib/ai
 * without copying node_modules or .git metadata.
 */
export function mountContribLayer(repoDir, contribSrcDir) {
  if (!fs.existsSync(contribSrcDir)) {
    throw new Error(`Contrib source directory does not exist: ${contribSrcDir}`);
  }

  const targetDir = path.join(repoDir, 'src', 'vs', 'workbench', 'contrib', 'ai');
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });

  fs.cpSync(contribSrcDir, targetDir, {
    recursive: true,
    force: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== 'node_modules' && base !== '.git';
    },
  });

  return { targetDir };
}

/**
 * Merges Open VSX extensionsGallery and branding fields into <repoDir>/product.json.
 */
export function applyProductConfig(repoDir, forkConfig) {
  const productPath = path.join(repoDir, 'product.json');
  const existing = fs.existsSync(productPath)
    ? JSON.parse(fs.readFileSync(productPath, 'utf8'))
    : {};

  const merged = {
    ...existing,
  };

  if (forkConfig.productName) {
    merged.nameShort = forkConfig.productName;
    merged.nameLong = forkConfig.productName;
  }
  if (forkConfig.applicationName) {
    merged.applicationName = forkConfig.applicationName;
  }
  if (forkConfig.dataFolderName) {
    merged.dataFolderName = forkConfig.dataFolderName;
  }
  if (forkConfig.extensionsGallery) {
    merged.extensionsGallery = {
      ...(existing.extensionsGallery ?? {}),
      ...forkConfig.extensionsGallery,
    };
  }

  fs.writeFileSync(productPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
}
