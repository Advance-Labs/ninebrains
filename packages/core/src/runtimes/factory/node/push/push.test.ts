import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
  type ECDH,
} from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@emdash/shared';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPush } from '.';
import {
  createInMemoryFactoryRuntime,
  pushPayloadSchema,
  sha256Hex,
  type FactoryRuntime,
  type PushPayload,
  type PushSubscription,
  type SecretStore,
} from '../../api';
import { createFakeSecretStore } from '../../api/fakes/ports';
import { createDelivery } from '../delivery';

const SUBJECT = 'mailto:ops@example.test';
const PAYLOAD: PushPayload = { v: 1, kind: 'needs_you', count: 2, ref: null };
const OPTS = { urgency: 'normal', ttlSec: 3600 } as const;

const push = (secrets: SecretStore = createFakeSecretStore(), vapidSubject?: string) =>
  createPush({
    clock: new ManualClock(0),
    config: { stateDir: '', vapidSubject: vapidSubject ?? SUBJECT },
    secrets,
  });

/** The browser's half: a subscription and the keys that open what is sent to it. */
function browser(endpoint = 'https://web.push.apple.com/abc') {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const auth = randomBytes(16);
  const sub: PushSubscription = {
    endpoint,
    p256dh: keys.getPublicKey('base64url'),
    auth: auth.toString('base64url'),
  };
  return { sub, open: (body: Uint8Array) => JSON.parse(decrypt(Buffer.from(body), keys, auth)) };
}

/** RFC 8291 over one RFC 8188 record, written here so the library does not check itself. */
function decrypt(body: Buffer, keys: ECDH, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const senderKey = body.subarray(21, 21 + body[20]!);
  const record = body.subarray(21 + body[20]!);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), keys.getPublicKey(), senderKey]);
  const ikm = Buffer.from(hkdfSync('sha256', keys.computeSecret(senderKey), auth, info, 32));
  const derive = (label: string, length: number) =>
    Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(label), length));
  const decipher = createDecipheriv(
    'aes-128-gcm',
    derive('Content-Encoding: aes128gcm\0', 16),
    derive('Content-Encoding: nonce\0', 12)
  );
  decipher.setAuthTag(record.subarray(-16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString(); // 0x02 ends the last record
}

type Request = [url: string, init: RequestInit];
const fetchMock = vi.fn<(...request: Request) => Promise<Response>>();
const errors = vi.spyOn(console, 'error');
const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 201 }));
  errors.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

describe('the VAPID key', () => {
  it('is made on the first start and kept across restarts', async () => {
    const secrets = createFakeSecretStore();
    push(secrets);
    await vi.waitFor(async () =>
      expect((await secrets.get('vapid-private.jwk')).success).toBe(true)
    );

    const key = await push(secrets).applicationServerKey();
    const point = Buffer.from(key!, 'base64url');
    expect([point.length, point[0]]).toEqual([65, 4]);
    expect(await push(secrets).applicationServerKey()).toBe(key);
  });

  it('is not made without a subject, and nothing is sent', async () => {
    const secrets = createFakeSecretStore();
    const sender = push(secrets, '');
    expect(await sender.applicationServerKey()).toBeNull();
    expect(await sender.send(browser().sub, PAYLOAD, OPTS)).toEqual(err('rejected'));
    expect(await secrets.get('vapid-private.jwk')).toEqual(err('missing'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is never replaced or logged when the stored one cannot be read', async () => {
    const secrets = createFakeSecretStore();
    await secrets.set('vapid-private.jwk', 'sekret{');
    const sender = push(secrets);
    expect(await sender.applicationServerKey()).toBeNull();
    expect(await sender.send(browser().sub, PAYLOAD, OPTS)).toEqual(err('rejected'));
    expect(await secrets.get('vapid-private.jwk')).toEqual(ok('sekret{'));
    expect(errors).toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toContain('sekret');
  });

  it('is not used when it could not be stored, and is retried', async () => {
    const secrets = createFakeSecretStore();
    const set = vi.spyOn(secrets, 'set').mockResolvedValue(err('unsafe_permissions'));
    const sender = push(secrets);
    expect(await sender.applicationServerKey()).toBeNull();
    set.mockRestore();
    expect(await sender.applicationServerKey()).toEqual(expect.any(String));
  });

  it('refuses a subject that is not mailto: or https:', async () => {
    expect(await push(undefined, 'ops@example.test').applicationServerKey()).toBeNull();
  });
});

describe('send', () => {
  it('encrypts exactly the payload and signs for the push service', async () => {
    const sender = push();
    const { sub, open } = browser();
    expect(await sender.send(sub, PAYLOAD, OPTS)).toEqual(ok());

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(sub.endpoint);
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect([headers.get('ttl'), headers.get('urgency')]).toEqual(['3600', 'normal']);
    expect(open(init.body as Uint8Array)).toEqual(PAYLOAD);

    const [, jwt, key] = /^vapid t=(.+), k=(.+)$/.exec(headers.get('authorization')!)!;
    expect(key).toBe(await sender.applicationServerKey());
    const [header, claims, signature] = jwt!.split('.');
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({
      aud: 'https://web.push.apple.com',
      sub: SUBJECT,
    });
    const point = Buffer.from(key!, 'base64url');
    const publicKey = createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
    });
    const signed = Buffer.from(`${header}.${claims}`);
    const options = { key: publicKey, dsaEncoding: 'ieee-p1363' } as const;
    expect(verify('sha256', signed, options, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('refuses a payload with an extra key', async () => {
    const payload = { ...PAYLOAD, title: 'owner/repo' } as PushPayload;
    await expect(push().send(browser().sub, payload, OPTS)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'gone'],
    [410, 'gone'],
    [302, 'rejected'],
    [400, 'rejected'],
    [403, 'rejected'],
    [429, 'network'],
    [503, 'network'],
  ] as const)('reports HTTP %i as %s', async (status, error) => {
    fetchMock.mockResolvedValue(new Response(null, { status }));
    expect(await push().send(browser().sub, PAYLOAD, OPTS)).toEqual(err(error));
  });

  it('reports an unreachable push service as a network failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    expect(await push().send(browser().sub, PAYLOAD, OPTS)).toEqual(err('network'));
  });

  it('calls a subscription it cannot encrypt for gone', async () => {
    const sub = { ...browser().sub, p256dh: 'short' };
    expect(await push().send(sub, PAYLOAD, OPTS)).toEqual(err('gone'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('push health on the host', () => {
  /** Tuesday 2026-12-22 10:59 in America/Toronto, a minute before the weekly test push. */
  async function host() {
    const stateDir = mkdtempSync(join(tmpdir(), 'factory-push-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const clock = new ManualClock(Date.UTC(2026, 11, 22, 15, 59));
    const runtime: FactoryRuntime = createInMemoryFactoryRuntime({
      clock,
      config: { stateDir, vapidSubject: SUBJECT },
      parts: { push: createPush, delivery: createDelivery },
    });
    cleanups.push(() => runtime.dispose());
    const { devices } = runtime;
    const codeHash = await sha256Hex('code');
    devices.createPairing(codeHash);
    const registered = await devices.register({
      codeHash,
      attestation: { attestationObject: 'credential', clientDataJSON: 'c' },
      mac: 'mac',
      label: 'iPhone',
    });
    if (!registered.success) throw new Error(registered.error.type);
    const id = registered.data.deviceId;
    devices.activate(id);
    const phone = browser();
    devices.setPushSubscription(id, phone.sub);
    return { runtime, devices, id, phone, clock, status: () => runtime.monitor.status().push };
  }

  it('sends the weekly test push once, and its ack counts', async () => {
    const { devices, id, phone, clock, status } = await host();
    expect(status()).toMatchObject({ activeSubscriptions: 1, consecutiveFailures: 0 });
    await clock.advanceBy(60_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const payload = pushPayloadSchema.parse(phone.open(fetchMock.mock.calls[0]![1].body as Buffer));
    expect(payload).toEqual({ v: 1, kind: 'test', count: 0, ref: expect.any(String) });
    expect(devices.ackTestPush?.(id, 'an old ref')).toBe(false);
    expect(devices.get(id)?.lastTestPushAckAt).toBeNull();
    expect(devices.ackTestPush?.(id, payload.ref!)).toBe(true);
    expect(devices.get(id)?.lastTestPushAckAt).toBe(clock.now());
  });

  it('counts a failed send and clears it on the next one that works', async () => {
    const { clock, status } = await host();
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    await clock.advanceBy(60_000);
    await vi.waitFor(() => expect(status().consecutiveFailures).toBe(1));
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    await clock.advanceBy(120_000);
    await vi.waitFor(() => expect(status().consecutiveFailures).toBe(0));
  });

  it('drops a subscription the push service no longer knows', async () => {
    const { devices, id, clock, status } = await host();
    fetchMock.mockResolvedValue(new Response(null, { status: 410 }));
    await clock.advanceBy(60_000);
    await vi.waitFor(() => expect(devices.get(id)?.pushSubscription).toBeNull());
    await vi.waitFor(() =>
      expect(status()).toMatchObject({ activeSubscriptions: 0, consecutiveFailures: 1 })
    );
    await clock.advanceBy(120_000);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('keeps a subscription the phone renewed while the old one was failing', async () => {
    const { devices, id, clock, status } = await host();
    const next = browser('https://web.push.apple.com/next').sub;
    fetchMock.mockImplementationOnce(async () => {
      devices.setPushSubscription(id, next);
      return new Response(null, { status: 410 });
    });
    await clock.advanceBy(60_000);
    await vi.waitFor(() => expect(status().consecutiveFailures).toBe(1));
    expect(devices.get(id)?.pushSubscription).toEqual(next);
  });
});
