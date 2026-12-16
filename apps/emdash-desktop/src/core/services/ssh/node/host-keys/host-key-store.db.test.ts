import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { kv } from '@core/services/app-db/node/schema';
import { AppDbHostKeyStore } from './host-key-store';

describe('AppDbHostKeyStore', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let store: AppDbHostKeyStore;
  const key = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:first' };

  beforeEach(async () => {
    fixture = await openFixture('empty');
    store = new AppDbHostKeyStore(fixture.db, () => 1);
  });
  afterEach(() => fixture.close());

  it('stores by host and port, ignoring case and IPv6 brackets', async () => {
    expect(await store.get({ host: 'Example.com', port: 22 })).toBeNull();
    await store.remember({ host: 'Example.com', port: 22 }, key);
    await store.remember({ host: '[::1]', port: 22 }, key);

    expect(await store.get({ host: 'example.COM', port: 22 })).toEqual(key);
    expect(await store.get({ host: '::1', port: 22 })).toEqual(key);
    expect(await store.get({ host: 'example.com', port: 2222 })).toBeNull();
  });

  it('never replaces a trusted key without an explicit forget', async () => {
    const address = { host: 'example.com', port: 22 };
    const replacement = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:second' };
    await store.remember(address, key);

    expect(await store.remember(address, replacement)).toEqual(key);

    await store.forget(address);
    expect(await store.remember(address, replacement)).toEqual(replacement);
  });

  it('fails instead of reporting a damaged entry as unknown', async () => {
    const address = { host: 'example.com', port: 22 };
    await store.remember(address, key);
    await fixture.db
      .update(kv)
      .set({ value: 'broken' })
      .where(eq(kv.key, 'ssh-host-keys:[example.com]:22'));

    await expect(store.get(address)).rejects.toThrow();
  });
});
