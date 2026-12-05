import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureUpstreamCheckout } from '../bootstrap-fork.mjs';
import { checkPrereqs } from '../check-prereqs.mjs';
import {
  applyPatchSeries,
  applyProductConfig,
  mountContribLayer,
} from '../patch-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const scriptsDir = path.join(repoRoot, 'scripts');
const patchesDir = path.join(repoRoot, 'patches');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initTempGitRepo(files) {
  const repoDir = makeTempDir('ide-fork-repo-');
  git(repoDir, ['init']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'initial']);
  return repoDir;
}

function createDiffPatch(baseFiles, modifiedFiles) {
  const scratchRepo = initTempGitRepo(baseFiles);
  for (const [relPath, content] of Object.entries(modifiedFiles)) {
    const absPath = path.join(scratchRepo, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return git(scratchRepo, ['diff']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('fork-config.json', () => {
  it('defines Open VSX endpoints, pinned upstreamTag, and target platforms', () => {
    const configPath = path.join(scriptsDir, 'fork-config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    expect(config.upstreamRepo).toBe('https://github.com/microsoft/vscode.git');
    expect(typeof config.upstreamTag).toBe('string');
    expect(config.upstreamTag.length).toBeGreaterThan(0);
    expect(config.extensionsGallery).toMatchObject({
      serviceUrl: 'https://open-vsx.org/vscode/gallery',
      itemUrl: 'https://open-vsx.org/vscode/item',
    });
    expect(config.targets).toContain('win32-x64');
    expect(config.targets).toContain('darwin-arm64');
  });
});

describe('checkPrereqs', () => {
  it('returns ok: true when all required tools and >= 15 GB disk are present', () => {
    const report = checkPrereqs({
      platform: 'win32',
      nodeVersion: '22.15.0',
      pythonVersion: '3.12.2',
      gitVersion: '2.47.1',
      hasVsBuildTools: true,
      freeDiskBytes: 30 * 1024 ** 3,
    });

    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('reports missing Windows Visual Studio Build Tools on win32', () => {
    const report = checkPrereqs({
      platform: 'win32',
      nodeVersion: '22.15.0',
      pythonVersion: '3.12.2',
      gitVersion: '2.47.1',
      hasVsBuildTools: false,
      freeDiskBytes: 30 * 1024 ** 3,
    });

    expect(report.ok).toBe(false);
    expect(report.errors.join('\n')).toMatch(/Visual Studio/i);
  });

  it('reports missing Xcode CLT on darwin', () => {
    const report = checkPrereqs({
      platform: 'darwin',
      nodeVersion: '22.15.0',
      pythonVersion: '3.12.2',
      gitVersion: '2.47.1',
      hasXcodeClt: false,
      freeDiskBytes: 30 * 1024 ** 3,
    });

    expect(report.ok).toBe(false);
    expect(report.errors.join('\n')).toMatch(/Xcode/i);
  });

  it('flags < 15 GB disk warning without failing ok when tools exist', () => {
    const report = checkPrereqs({
      platform: 'darwin',
      nodeVersion: '22.15.0',
      pythonVersion: '3.12.2',
      gitVersion: '2.47.1',
      hasXcodeClt: true,
      freeDiskBytes: 10 * 1024 ** 3,
    });

    expect(report.ok).toBe(true);
    expect(report.warnings.join('\n')).toMatch(/15\s*GB/i);
  });

  it('reports error when Node < 20, Python 3 missing, or Git missing', () => {
    const report = checkPrereqs({
      platform: 'win32',
      nodeVersion: '18.19.0',
      pythonVersion: null,
      gitVersion: null,
      hasVsBuildTools: true,
      freeDiskBytes: 25 * 1024 ** 3,
    });

    expect(report.ok).toBe(false);
    expect(report.errors.length).toBeGreaterThanOrEqual(3);
  });
});

describe('applyPatchSeries', () => {
  it('applies valid patches in lexical order', () => {
    const repoDir = initTempGitRepo({
      'a.txt': 'line1\n',
      'b.txt': 'alpha\n',
    });
    const tempPatches = makeTempDir('ide-patches-ok-');

    const patch1 = createDiffPatch(
      { 'a.txt': 'line1\n', 'b.txt': 'alpha\n' },
      { 'a.txt': 'line1\nline2\n', 'b.txt': 'alpha\n' }
    );
    const patch2 = createDiffPatch(
      { 'a.txt': 'line1\nline2\n', 'b.txt': 'alpha\n' },
      { 'a.txt': 'line1\nline2\n', 'b.txt': 'alpha\nbeta\n' }
    );

    fs.writeFileSync(path.join(tempPatches, '0002-second.patch'), patch2, 'utf8');
    fs.writeFileSync(path.join(tempPatches, '0001-first.patch'), patch1, 'utf8');

    const result = applyPatchSeries(repoDir, tempPatches);
    expect(result.applied).toEqual(['0001-first.patch', '0002-second.patch']);
    expect(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8')).toBe(
      'line1\nline2\n'
    );
    expect(fs.readFileSync(path.join(repoDir, 'b.txt'), 'utf8')).toBe(
      'alpha\nbeta\n'
    );
  });

  it('aborts atomically and leaves repo 100% unmodified when patch #2 fails dry-run check', () => {
    const repoDir = initTempGitRepo({
      'a.txt': 'original-a\n',
      'b.txt': 'original-b\n',
    });
    const tempPatches = makeTempDir('ide-patches-fail-');

    const patch1 = createDiffPatch(
      { 'a.txt': 'original-a\n', 'b.txt': 'original-b\n' },
      { 'a.txt': 'patched-a\n', 'b.txt': 'original-b\n' }
    );
    const badPatch2 = createDiffPatch(
      { 'a.txt': 'original-a\n', 'b.txt': 'nonexistent-context\n' },
      { 'a.txt': 'original-a\n', 'b.txt': 'patched-b\n' }
    );

    fs.writeFileSync(path.join(tempPatches, '0001-first.patch'), patch1, 'utf8');
    fs.writeFileSync(
      path.join(tempPatches, '0002-conflicting.patch'),
      badPatch2,
      'utf8'
    );

    expect(() => applyPatchSeries(repoDir, tempPatches)).toThrow();

    expect(git(repoDir, ['status', '--porcelain']).trim()).toBe('');
    expect(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8')).toBe(
      'original-a\n'
    );
    expect(fs.readFileSync(path.join(repoDir, 'b.txt'), 'utf8')).toBe(
      'original-b\n'
    );
  });
});

describe('mountContribLayer', () => {
  it('copies vscode-ai-contrib into src/vs/workbench/contrib/ai without node_modules', () => {
    const repoDir = makeTempDir('ide-mount-repo-');
    const contribSrc = makeTempDir('ide-contrib-src-');

    fs.mkdirSync(path.join(contribSrc, 'src'), { recursive: true });
    fs.mkdirSync(path.join(contribSrc, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(contribSrc, 'node_modules', 'ws'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(contribSrc, 'dist', 'workbench-registration.js'),
      'export {};\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(contribSrc, 'node_modules', 'ws', 'index.js'),
      'module.exports = {};\n',
      'utf8'
    );

    const { targetDir } = mountContribLayer(repoDir, contribSrc);
    expect(targetDir).toBe(
      path.join(repoDir, 'src', 'vs', 'workbench', 'contrib', 'ai')
    );
    expect(
      fs.existsSync(path.join(targetDir, 'dist', 'workbench-registration.js'))
    ).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'node_modules'))).toBe(false);
  });
});

describe('applyProductConfig', () => {
  it('merges Open VSX extensionsGallery and branding fields into product.json', () => {
    const repoDir = makeTempDir('ide-product-repo-');
    const productPath = path.join(repoDir, 'product.json');
    fs.writeFileSync(
      productPath,
      JSON.stringify(
        {
          nameShort: 'Code - OSS',
          nameLong: 'Code - OSS',
          applicationName: 'code-oss',
          quality: 'oss',
          extensionsGallery: {
            serviceUrl: 'https://marketplace.visualstudio.com/_apis/public/gallery',
            nlsBaseUrl: 'https://www.vscode-unpkg.net/_lp/',
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const forkConfig = JSON.parse(
      fs.readFileSync(path.join(scriptsDir, 'fork-config.json'), 'utf8')
    );
    applyProductConfig(repoDir, forkConfig);

    const updated = JSON.parse(fs.readFileSync(productPath, 'utf8'));
    expect(updated.quality).toBe('oss');
    expect(updated.nameShort).toBe(forkConfig.productName);
    expect(updated.nameLong).toBe(forkConfig.productName);
    expect(updated.applicationName).toBe(forkConfig.applicationName);
    expect(updated.dataFolderName).toBe(forkConfig.dataFolderName);
    expect(updated.extensionsGallery.serviceUrl).toBe(
      'https://open-vsx.org/vscode/gallery'
    );
    expect(updated.extensionsGallery.itemUrl).toBe(
      'https://open-vsx.org/vscode/item'
    );
  });
});

describe('upstream patch baselines and scripts', () => {
  it('ships minimal upstream patches and macOS signing script', () => {
    const patch1 = fs.readFileSync(
      path.join(patchesDir, '0001-open-vsx-and-branding.patch'),
      'utf8'
    );
    const patch2 = fs.readFileSync(
      path.join(patchesDir, '0002-register-ai-contrib.patch'),
      'utf8'
    );
    const signSh = fs.readFileSync(
      path.join(scriptsDir, 'sign-macos-local.sh'),
      'utf8'
    );

    expect(patch1).toContain('product.json');
    expect(patch1).toContain('https://open-vsx.org/vscode/gallery');
    expect(patch2).toContain('src/vs/workbench/workbench.desktop.main.ts');
    expect(patch2).toContain('./contrib/ai/dist/workbench-registration.js');
    expect(signSh).toContain('LOCAL_CERT_NAME');
    expect(signSh).toContain('safeStorage');
  });

  it('supports bootstrap-fork.mjs --dry-run and rejects unknown targets', () => {
    const out = execFileSync(
      process.execPath,
      [
        path.join(scriptsDir, 'bootstrap-fork.mjs'),
        '--dry-run',
        '--target',
        'win32-x64',
      ],
      { cwd: repoRoot, encoding: 'utf8' }
    );
    expect(out).toMatch(/dry-run/i);
    expect(out).toContain('win32-x64');

    expect(() =>
      execFileSync(
        process.execPath,
        [
          path.join(scriptsDir, 'bootstrap-fork.mjs'),
          '--dry-run',
          '--target',
          'linux-riscv64',
        ],
        { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' }
      )
    ).toThrow();
  });
});

describe('ensureUpstreamCheckout', () => {
  function createTaggedOriginRepo() {
    const originDir = initTempGitRepo({ 'version.txt': '1.0.0\n' });
    git(originDir, ['tag', '1.0.0']);
    fs.writeFileSync(path.join(originDir, 'version.txt'), '2.0.0\n', 'utf8');
    git(originDir, ['add', 'version.txt']);
    git(originDir, ['commit', '-m', 'bump to 2.0.0']);
    git(originDir, ['tag', '2.0.0']);
    return {
      originDir,
      originUrl: pathToFileURL(originDir).href,
    };
  }

  it('removes incomplete upstreamDir lacking .git and shallow-clones the pinned tag', () => {
    const { originUrl } = createTaggedOriginRepo();
    const workspaceDir = makeTempDir('ide-upstream-incomplete-');
    const upstreamDir = path.join(workspaceDir, '.upstream', 'vscode');

    // Simulate an aborted clone that left a stray directory without .git
    fs.mkdirSync(upstreamDir, { recursive: true });
    fs.writeFileSync(path.join(upstreamDir, 'partial.tmp'), 'stale', 'utf8');

    const result = ensureUpstreamCheckout({
      upstreamDir,
      upstreamRepo: originUrl,
      upstreamTag: '1.0.0',
      parentCwd: workspaceDir,
    });

    expect(result).toEqual({
      action: 'cloned',
      cleanedIncomplete: true,
      upstreamTag: '1.0.0',
    });
    expect(fs.existsSync(path.join(upstreamDir, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(upstreamDir, 'partial.tmp'))).toBe(false);
    expect(
      fs.readFileSync(path.join(upstreamDir, 'version.txt'), 'utf8').trim()
    ).toBe('1.0.0');
  });

  it('resets dirty working tree on matching tag and fetches+checks out when upstreamTag bumps', () => {
    const { originUrl } = createTaggedOriginRepo();
    const workspaceDir = makeTempDir('ide-upstream-sync-');
    const upstreamDir = path.join(workspaceDir, '.upstream', 'vscode');

    ensureUpstreamCheckout({
      upstreamDir,
      upstreamRepo: originUrl,
      upstreamTag: '1.0.0',
      parentCwd: workspaceDir,
    });

    // Dirty the working tree + add untracked file on same tag
    fs.writeFileSync(path.join(upstreamDir, 'version.txt'), 'dirty\n', 'utf8');
    fs.writeFileSync(path.join(upstreamDir, 'untracked.txt'), 'junk\n', 'utf8');

    const resetResult = ensureUpstreamCheckout({
      upstreamDir,
      upstreamRepo: originUrl,
      upstreamTag: '1.0.0',
      parentCwd: workspaceDir,
    });
    expect(resetResult).toEqual({
      action: 'reset',
      syncedTag: false,
      upstreamTag: '1.0.0',
    });
    expect(
      fs.readFileSync(path.join(upstreamDir, 'version.txt'), 'utf8').trim()
    ).toBe('1.0.0');
    expect(fs.existsSync(path.join(upstreamDir, 'untracked.txt'))).toBe(false);

    // Bump upstreamTag to 2.0.0 and verify fetch + checkout
    const updateResult = ensureUpstreamCheckout({
      upstreamDir,
      upstreamRepo: originUrl,
      upstreamTag: '2.0.0',
      parentCwd: workspaceDir,
    });
    expect(updateResult).toEqual({
      action: 'updated',
      syncedTag: true,
      upstreamTag: '2.0.0',
    });
    expect(
      fs.readFileSync(path.join(upstreamDir, 'version.txt'), 'utf8').trim()
    ).toBe('2.0.0');
  });
});
