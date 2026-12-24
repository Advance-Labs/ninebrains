/**
 * What the service worker does. Self-contained on purpose (no runtime imports): the notification
 * text is fixed strings only, so nothing a push carries can reach the lock screen.
 */

export interface PushDeps {
  show(title: string, options: NotificationOptions): Promise<void>;
  deviceToken(): Promise<string | null>;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

/** A push always shows something: iOS revokes a subscription that receives silent pushes. */
export async function handlePush(payload: unknown, deps: PushDeps): Promise<void> {
  const data = (typeof payload === 'object' && payload !== null ? payload : {}) as {
    kind?: unknown;
    count?: unknown;
    ref?: unknown;
  };
  const kind = data.kind === 'digest' || data.kind === 'test' ? data.kind : 'needs_you';
  const count = Number.isInteger(data.count) && (data.count as number) > 0 ? data.count : 1;
  const title = {
    needs_you: `Ninebrains: ${String(count)} item(s) need you`,
    digest: 'Ninebrains: digest ready',
    test: 'Ninebrains: weekly check',
  }[kind];
  await deps.show(title, { tag: `ninebrains-${kind}`, icon: '/icons/icon-192.png' });

  if (kind !== 'test' || typeof data.ref !== 'string') return;
  const deviceToken = await deps.deviceToken();
  if (!deviceToken) return;
  await deps.fetch('/push-ack', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceToken, ref: data.ref }),
  });
}

/**
 * The network first, so a new build is picked up. When it fails or answers with an error (a 502
 * while the factory service is down), the cache: the shell for a navigation, so the offline banner
 * renders, and the hashed asset itself otherwise.
 */
export async function respond(
  request: Request,
  cache: { match(key: Request | string): Promise<Response | undefined> },
  fetch: (request: Request) => Promise<Response>
): Promise<Response> {
  const fallback = request.mode === 'navigate' ? '/index.html' : request;
  try {
    const response = await fetch(request);
    if (response.ok) return response;
    return (await cache.match(fallback)) ?? response;
  } catch (error) {
    const cached = await cache.match(fallback);
    if (cached) return cached;
    throw error;
  }
}
