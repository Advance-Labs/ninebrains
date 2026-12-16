import { redactSecrets } from '@emdash/shared/logger';

/** Written by `main().catch` in `index.ts`. */
const FAILURE_PREFIX = 'workspace-server failed: ';

/**
 * The most useful line of a server log that ended in a failed start. A worker that cannot start
 * logs why, and the server only ends with "Worker exited before ready", so the last logged error
 * wins over the closing line.
 */
export function startFailureReason(log: string): string | undefined {
  let closing: string | undefined;
  let logged: string | undefined;
  for (const line of log.split('\n')) {
    if (line.startsWith(FAILURE_PREFIX)) closing = line.slice(FAILURE_PREFIX.length).trim();
    const entry = parseLogEntry(line);
    if (entry?.level === 'error' || entry?.level === 'fatal') {
      logged = errorText(entry.error) ?? logged;
    }
  }
  const reason = logged ?? closing;
  return reason ? redactSecrets(reason) : undefined;
}

function parseLogEntry(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string | undefined {
  if (typeof error === 'string') return error || undefined;
  if (typeof error !== 'object' || error === null || !('message' in error)) return undefined;
  return typeof error.message === 'string' ? error.message || undefined : undefined;
}
