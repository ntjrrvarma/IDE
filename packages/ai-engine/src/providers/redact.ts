const COMMON_SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AIza[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+\S+/gi,
  /key=[^&\s]+/gi,
];

const REDACTED = '[REDACTED]';

/**
 * Redacts all provided non-empty secrets and common credential patterns from text.
 */
export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;

  const uniqueSecrets = Array.from(
    new Set(
      secrets.filter(
        (secret): secret is string =>
          typeof secret === 'string' && secret.trim().length > 0
      )
    )
  ).sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    result = result.split(secret).join(REDACTED);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length > 0) {
      result = result.split(encoded).join(REDACTED);
    }
  }

  for (const pattern of COMMON_SECRET_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }

  return result;
}

export function formatRedactedError(
  err: unknown,
  secrets: Array<string | undefined>
): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  const definedSecrets = secrets.filter(
    (s): s is string => typeof s === 'string' && s.length > 0
  );
  return redactSecrets(raw, definedSecrets);
}

export function toSafeError(
  err: unknown,
  secrets: Array<string | undefined>
): Error {
  const safeMessage = formatRedactedError(err, secrets);
  if (err instanceof Error && err.message === safeMessage) {
    return err;
  }
  return new Error(safeMessage);
}
