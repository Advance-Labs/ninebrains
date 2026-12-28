/** What one monitor source returns, and the HTTP they share. Text from a source is untrusted data. */
import type { FactoryEvent, Proposal } from '../../api/events';
import type { MonitorStatus } from '../../api/monitor';

export type SourceError = NonNullable<MonitorStatus['linear']['error']>;

export interface PollContext {
  /** Exactly what this source's last committed poll returned; empty on the first one. */
  cursors: Readonly<Record<string, string>>;
  now: number;
  signal: AbortSignal;
}

/** The monitor commits `events` and `cursors` together, and drops events it has already stored. */
export interface SourcePoll {
  /** False when an optional source has no credential. */
  enabled: boolean;
  events: FactoryEvent[];
  proposals: Proposal[];
  /** Replaces the source's cursors. What failed keeps its old one, so it is read again. */
  cursors: Record<string, string>;
  error: SourceError | null;
  /** Do not poll again before this time. */
  retryAt: number | null;
}

/** Re-read this much before each cursor: a write can become visible after a newer one. */
export const OVERLAP_MS = 60_000;
export const MAX_TEXT = 8000;

export class SourceFailure extends Error {
  constructor(
    readonly kind: SourceError,
    readonly retryAt: number | null = null
  ) {
    super(kind);
  }
}

/** Never throws the cause: it can hold the request, and so the token. */
export async function requestJson(
  request: typeof fetch,
  url: string,
  init: RequestInit & { signal: AbortSignal }
): Promise<{ status: number; headers: Headers; body: unknown }> {
  try {
    const response = await request(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([init.signal, AbortSignal.timeout(30_000)]),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // a proxy's error page: the status decides
    }
    return { status: response.status, headers: response.headers, body };
  } catch {
    throw new SourceFailure('network');
  }
}

export function retryAfter(headers: Headers, now: number): number | null {
  const seconds = Number(headers.get('retry-after') ?? NaN);
  return seconds > 0 ? now + seconds * 1000 : null;
}
