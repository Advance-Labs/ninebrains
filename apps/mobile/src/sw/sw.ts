/// <reference lib="webworker" />
import { loadDevice } from '../lib/store';
import { handlePush, respond } from './handlers';

declare const self: ServiceWorkerGlobalScope;
/** Every file of this build; `vite.config.ts` writes the list in. */
declare const __SHELL__: string[];

const CACHE = 'ninebrains-shell';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(__SHELL__))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      // Drop the previous build's files.
      for (const request of await cache.keys()) {
        if (!__SHELL__.includes(new URL(request.url).pathname)) await cache.delete(request);
      }
      await self.clients.claim();
    })
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(caches.open(CACHE).then((cache) => respond(request, cache, (r) => fetch(r))));
});

self.addEventListener('push', (event) => {
  let payload: unknown = null;
  try {
    payload = event.data?.json();
  } catch {
    // Not JSON: handlePush still shows a fixed string.
  }
  event.waitUntil(
    handlePush(payload, {
      show: (title, options) => self.registration.showNotification(title, options),
      deviceToken: async () => (await loadDevice())?.token ?? null,
      fetch: (url, init) => fetch(url, init),
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windows) => windows[0]?.focus() ?? self.clients.openWindow('/needs-you'))
  );
});
