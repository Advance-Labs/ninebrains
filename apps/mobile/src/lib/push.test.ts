import { toBase64Url } from '@emdash/core/runtimes/factory/api';
import { describe, expect, it, vi } from 'vitest';
import { ensurePush } from './push';
import { pinServiceWorker } from './service-worker';

const key = new Uint8Array([4, 1, 2, 3]);

function manager(subscribedWith: Uint8Array | null) {
  const unsubscribe = vi.fn(async () => true);
  const subscription = (serverKey: Uint8Array) => ({
    options: { applicationServerKey: serverKey.buffer },
    unsubscribe,
    toJSON: () => ({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }),
  });
  return {
    unsubscribe,
    getSubscription: vi.fn(async () => (subscribedWith ? subscription(subscribedWith) : null)),
    subscribe: vi.fn(async (_options: PushSubscriptionOptionsInit) => subscription(key)),
  };
}

describe('push subscription', () => {
  it('subscribes, and keeps a subscription made with the current key', async () => {
    const fresh = manager(null);
    expect(await ensurePush(fresh as never, toBase64Url(key))).toEqual({
      endpoint: 'https://web.push.apple.com/x',
      p256dh: 'p',
      auth: 'a',
    });
    expect(fresh.subscribe).toHaveBeenCalledOnce();
    const current = manager(key);
    await ensurePush(current as never, toBase64Url(key));
    expect(current.subscribe).not.toHaveBeenCalled();
  });

  it('resubscribes when the host changed its key', async () => {
    const old = manager(new Uint8Array([9, 9]));
    await ensurePush(old as never, toBase64Url(key));
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(old.subscribe).toHaveBeenCalledOnce();
  });
});

describe('service worker pin', () => {
  it('drops workers at other scopes and replaces the root one in place', async () => {
    const registration = (scope: string) => ({
      scope: `https://h.test${scope}`,
      unregister: vi.fn(async () => true),
    });
    const root = registration('/');
    const stranger = registration('/assets/');
    const container = {
      getRegistrations: async () => [root, stranger],
      register: vi.fn(async () => ({})),
    };
    await pinServiceWorker(container as never, '/sw.abc.js');
    // Unregistering the root worker would also drop its push subscription.
    expect(root.unregister).not.toHaveBeenCalled();
    expect(stranger.unregister).toHaveBeenCalledOnce();
    expect(container.register).toHaveBeenCalledWith('/sw.abc.js');
  });
});
