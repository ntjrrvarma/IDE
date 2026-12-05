import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIN_NODE_MAJOR = 20;
const MIN_FREE_DISK_GB = 15;
const BYTES_PER_GB = 1024 ** 3;

function runCapture(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function probePythonVersion() {
  for (const bin of ['python3', 'python']) {
    const out = runCapture(bin, ['--version']);
    if (!out) {
      continue;
    }
    const match = out.match(/Python\s+(\d+\.\d+\.\d+)/i);
    if (match && match[1].startsWith('3.')) {
      return match[1];
    }
  }
  return null;
}

function probeGitVersion() {
  const out = runCapture('git', ['--version']);
  if (!out) {
    return null;
  }
  const match = out.match(/git\s+version\s+(\S+)/i);
  return match ? match[1] : out;
}

function probeVsBuildTools() {
  const programFilesX86 =
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const vswherePath = path.join(
    programFilesX86,
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe'
  );
  if (fs.existsSync(vswherePath)) {
    const out = runCapture(vswherePath, [
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ]);
    if (out && out.length > 0) {
      return true;
    }
  }
  if (process.env.VCToolsInstallDir && fs.existsSync(process.env.VCToolsInstallDir)) {
    return true;
  }
  return runCapture('where.exe', ['cl']) !== null;
}

function probeXcodeClt() {
  return runCapture('xcode-select', ['-p']) !== null;
}

function probeFreeDiskBytes(cwd) {
  try {
    const stat = fs.statfsSync(cwd);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

function parseMajor(versionStr) {
  if (!versionStr) {
    return NaN;
  }
  const cleaned = String(versionStr).trim().replace(/^v/i, '');
  const major = Number.parseInt(cleaned.split('.')[0] ?? '', 10);
  return Number.isFinite(major) ? major : NaN;
}

/**
 * Checks host build prerequisites for building the code-oss fork.
 * Accepts an optional probe object to override system detection in tests.
 */
export function checkPrereqs(probe = {}) {
  const platform = probe.platform ?? process.platform;
  const cwd = probe.cwd ?? process.cwd();
  const nodeVersion = probe.nodeVersion ?? process.versions.node;
  const pythonVersion =
    probe.pythonVersion !== undefined
      ? probe.pythonVersion
      : probePythonVersion();
  const gitVersion =
    probe.gitVersion !== undefined ? probe.gitVersion : probeGitVersion();
  const freeDiskBytes =
    probe.freeDiskBytes !== undefined
      ? probe.freeDiskBytes
      : probeFreeDiskBytes(cwd);

  const errors = [];
  const warnings = [];

  const nodeMajor = parseMajor(nodeVersion);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= MIN_NODE_MAJOR;
  if (!nodeOk) {
    errors.push(
      `Node.js >= ${MIN_NODE_MAJOR} is required (found: ${nodeVersion ?? 'none'})`
    );
  }

  const pythonMajor = parseMajor(pythonVersion);
  const pythonOk = Number.isFinite(pythonMajor) && pythonMajor === 3;
  if (!pythonOk) {
    errors.push(
      `Python 3 is required for node-gyp native modules (found: ${pythonVersion ?? 'none'})`
    );
  }

  const gitOk = Boolean(gitVersion);
  if (!gitOk) {
    errors.push('Git is required but was not found on PATH');
  }

  let buildToolsCheck;
  if (platform === 'win32') {
    const hasVs =
      probe.hasVsBuildTools !== undefined
        ? Boolean(probe.hasVsBuildTools)
        : probeVsBuildTools();
    if (!hasVs) {
      errors.push(
        'Missing Visual Studio C++ Build Tools (install "Desktop development with C++" / Microsoft.VisualStudio.Component.VC.Tools.x86.x64)'
      );
    }
    buildToolsCheck = {
      ok: hasVs,
      required: true,
      name: 'Visual Studio C++ Build Tools',
    };
  } else if (platform === 'darwin') {
    const hasXcode =
      probe.hasXcodeClt !== undefined
        ? Boolean(probe.hasXcodeClt)
        : probeXcodeClt();
    if (!hasXcode) {
      errors.push(
        'Missing Xcode Command Line Tools (run: xcode-select --install)'
      );
    }
    buildToolsCheck = {
      ok: hasXcode,
      required: true,
      name: 'Xcode Command Line Tools',
    };
  } else {
    buildToolsCheck = {
      ok: true,
      required: false,
      name: 'Platform C++ toolchain',
    };
  }

  const freeGb =
    freeDiskBytes !== null && Number.isFinite(freeDiskBytes)
      ? freeDiskBytes / BYTES_PER_GB
      : null;
  const diskWarn = freeGb !== null && freeGb < MIN_FREE_DISK_GB;
  if (diskWarn) {
    warnings.push(
      `Free disk space is ${freeGb.toFixed(1)} GB (< ${MIN_FREE_DISK_GB} GB recommended for code-oss clone and build)`
    );
  }

  return {
    ok: errors.length === 0,
    platform,
    checks: {
      node: {
        ok: nodeOk,
        version: nodeVersion,
        required: `>=${MIN_NODE_MAJOR}.0.0`,
      },
      python3: {
        ok: pythonOk,
        version: pythonVersion,
        required: '>=3.0.0',
      },
      git: {
        ok: gitOk,
        version: gitVersion,
      },
      buildTools: buildToolsCheck,
      disk: {
        ok: !diskWarn,
        warn: diskWarn,
        freeGb: freeGb !== null ? Number(freeGb.toFixed(2)) : null,
        recommendedMinGb: MIN_FREE_DISK_GB,
      },
    },
    errors,
    warnings,
  };
}

function formatReport(report) {
  const lines = [
    `Fork build prerequisites (${report.platform}):`,
    `  [${report.checks.node.ok ? 'OK' : 'FAIL'}] Node.js ${report.checks.node.version} (required ${report.checks.node.required})`,
    `  [${report.checks.python3.ok ? 'OK' : 'FAIL'}] Python 3 (${report.checks.python3.version ?? 'not found'})`,
    `  [${report.checks.git.ok ? 'OK' : 'FAIL'}] Git (${report.checks.git.version ?? 'not found'})`,
    `  [${report.checks.buildTools.ok ? 'OK' : 'FAIL'}] ${report.checks.buildTools.name}`,
    `  [${report.checks.disk.warn ? 'WARN' : 'OK'}] Free disk space: ${report.checks.disk.freeGb !== null ? `${report.checks.disk.freeGb} GB` : 'unknown'} (recommended >= ${report.checks.disk.recommendedMinGb} GB)`,
  ];

  for (const warning of report.warnings) {
    lines.push(`WARNING: ${warning}`);
  }
  for (const error of report.errors) {
    lines.push(`ERROR: ${error}`);
  }
  return lines.join('\n');
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const report = checkPrereqs();
  process.stdout.write(`${formatReport(report)}\n`);
  process.exit(report.ok ? 0 : 1);
}
