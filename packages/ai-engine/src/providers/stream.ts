import { formatRedactedError, redactSecrets } from './redact.js';

const MAX_ERROR_BODY_LENGTH = 1000;

export function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

export async function readHttpError(
  response: Response,
  secrets: Array<string | undefined>
): Promise<Error> {
  const rawBody = await response.text().catch(() => '');
  const trimmed = rawBody.trim().slice(0, MAX_ERROR_BODY_LENGTH);
  const definedSecrets = secrets.filter(
    (s): s is string => typeof s === 'string' && s.length > 0
  );
  const safeBody = trimmed ? redactSecrets(trimmed, definedSecrets) : '';
  const statusLabel = `HTTP ${response.status}${
    response.statusText ? ` ${response.statusText}` : ''
  }`.trim();
  return new Error(safeBody ? `${statusLabel}: ${safeBody}` : statusLabel);
}

export async function* iterStreamLines(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let completed = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        yield rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        newlineIdx = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      yield buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
    }
    completed = true;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  }
}

export async function* iterSseData(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<string> {
  let dataLines: string[] = [];

  for await (const line of iterStreamLines(body)) {
    if (line === '') {
      if (dataLines.length > 0) {
        yield dataLines.join('\n');
        dataLines = [];
      }
      continue;
    }

    if (line.startsWith('data:')) {
      const payload = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
      dataLines.push(payload);
    }
  }

  if (dataLines.length > 0) {
    yield dataLines.join('\n');
  }
}

export async function* iterNdjson<T = unknown>(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<T> {
  for await (const line of iterStreamLines(body)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    yield JSON.parse(trimmed) as T;
  }
}

export function safeTestConnectionError(
  err: unknown,
  secrets: Array<string | undefined>
): { ok: false; models: []; error: string } {
  return {
    ok: false,
    models: [],
    error: formatRedactedError(err, secrets),
  };
}
