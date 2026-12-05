import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_MAX_BYTES_PER_FILE = 262_144;

const BINARY_PROBE_BYTES = 8192;
const TRUNCATION_MARKER = '\n/* [truncated at 256 KB] */';

export interface FileAttachment {
  relativePath: string;
  content: string;
  truncated: boolean;
}

export interface ResolveFileMentionsResult {
  attachments: FileAttachment[];
  warnings: string[];
}

function isInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = path.relative(rootReal, targetPath);
  if (rel === '' || rel === '.') {
    return true;
  }
  const firstSegment = rel.split(/[\\/]/)[0];
  return firstSegment !== '..' && !path.isAbsolute(rel);
}

function toPosixRelativePath(rootReal: string, targetPath: string): string {
  const rel = path.relative(rootReal, targetPath);
  return rel.split(path.sep).join('/').replace(/\\/g, '/');
}

function decodeUtf8SafePrefix(buffer: Buffer, maxBytes: number): string {
  let end = Math.min(buffer.length, maxBytes);
  if (end <= 0) {
    return '';
  }

  let leadIndex = end - 1;
  let steps = 0;
  while (
    leadIndex > 0 &&
    steps < 3 &&
    (buffer[leadIndex] & 0xc0) === 0x80
  ) {
    leadIndex -= 1;
    steps += 1;
  }

  const leadByte = buffer[leadIndex];
  let expectedLength = 1;
  if ((leadByte & 0x80) === 0) {
    expectedLength = 1;
  } else if ((leadByte & 0xe0) === 0xc0) {
    expectedLength = 2;
  } else if ((leadByte & 0xf0) === 0xe0) {
    expectedLength = 3;
  } else if ((leadByte & 0xf8) === 0xf0) {
    expectedLength = 4;
  }

  if (leadIndex + expectedLength > end) {
    end = leadIndex;
  }

  return buffer.subarray(0, end).toString('utf8');
}

/**
 * Resolves workspace-relative `@file` mentions within a strict workspace jail.
 * Blocks traversal and out-of-workspace symlinks, skips binary/missing/directory
 * targets with warnings, and deterministically truncates files exceeding `maxBytesPerFile`.
 */
export async function resolveFileMentions(
  workspaceRoot: string,
  mentions: string[],
  maxBytesPerFile: number = DEFAULT_MAX_BYTES_PER_FILE
): Promise<ResolveFileMentionsResult> {
  let rootReal: string;
  try {
    rootReal = await fs.realpath(workspaceRoot);
  } catch {
    rootReal = path.resolve(workspaceRoot);
  }

  const byteLimit =
    Number.isFinite(maxBytesPerFile) && maxBytesPerFile > 0
      ? Math.floor(maxBytesPerFile)
      : DEFAULT_MAX_BYTES_PER_FILE;

  const attachments: FileAttachment[] = [];
  const warnings: string[] = [];
  const seenPaths = new Set<string>();

  for (const mention of mentions) {
    if (mention.trim().length === 0) {
      warnings.push('Skipping empty file mention');
      continue;
    }

    const normalizedMention = mention.replace(/\\/g, '/');

    if (process.platform !== 'win32' && /^[a-zA-Z]:\//.test(normalizedMention)) {
      warnings.push(`Blocked path outside workspace: '${mention}'`);
      continue;
    }

    const candidatePath = path.isAbsolute(normalizedMention)
      ? path.resolve(normalizedMention)
      : path.resolve(rootReal, normalizedMention);

    if (!isInsideRoot(rootReal, candidatePath)) {
      warnings.push(`Blocked path outside workspace: '${mention}'`);
      continue;
    }

    let targetReal: string;
    try {
      targetReal = await fs.realpath(candidatePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        warnings.push(`Skipping missing file '${mention}'`);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`Skipping unreadable file '${mention}': ${message}`);
      }
      continue;
    }

    if (!isInsideRoot(rootReal, targetReal)) {
      warnings.push(`Blocked symlink outside workspace: '${mention}'`);
      continue;
    }

    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(targetReal);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Skipping unreadable file '${mention}': ${message}`);
      continue;
    }

    if (!stat.isFile()) {
      warnings.push(`Skipping directory or non-file path '${mention}'`);
      continue;
    }

    const relativePath = toPosixRelativePath(rootReal, candidatePath);
    if (seenPaths.has(relativePath)) {
      continue;
    }
    seenPaths.add(relativePath);

    let buffer: Buffer;
    try {
      buffer = await fs.readFile(targetReal);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Skipping unreadable file '${relativePath}': ${message}`);
      continue;
    }

    const probeLength = Math.min(buffer.length, BINARY_PROBE_BYTES);
    if (buffer.subarray(0, probeLength).includes(0)) {
      warnings.push(`Skipping binary file '${relativePath}'`);
      continue;
    }

    const truncated = buffer.length > byteLimit;
    const content = truncated
      ? `${decodeUtf8SafePrefix(buffer, byteLimit)}${TRUNCATION_MARKER}`
      : buffer.toString('utf8');

    attachments.push({
      relativePath,
      content,
      truncated,
    });
  }

  return { attachments, warnings };
}
