/** Here, not beside the slice: Core features may not import the factory runtime's node and testing entries. */
import { createInMemoryFactoryRuntime } from '@emdash/core/runtimes/factory/api';
import { createVerifier } from '@emdash/core/runtimes/factory/node';
import { createVirtualAuthenticator } from '@emdash/core/runtimes/factory/testing';
import { ManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PairPhoneProgress } from '@core/features/machines/api/factory-host';
import { createFactoryClient } from '@core/features/machines/node/factory-identity/client';
import {
  createFactoryHostService,
  STATUS_WAIT_MS,
} from '@core/features/machines/node/factory-identity/host-service';
import {
  createFactoryIdentity,
  createPinnedPhones,
} from '@core/features/machines/node/factory-identity/identity';
import { acceptSocket, memorySink, socketPair } from './factory-host-fixture';

const HOST = 'nb.example.ts.net';
const GATEWAY = { machineId: 'm1', gatewayUrl: `https://${HOST}` };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup({
  stored = GATEWAY as unknown,
  authorize = true,
  offline = false,
  edit = undefined as Parameters<typeof acceptSocket>[2],
} = {}) {
  const clock = new ManualClock(1_000_000);
  const runtime = createInMemoryFactoryRuntime({
    clock,
    config: { stateDir: '', rpId: HOST },
    parts: { verifier: createVerifier },
  });
  const identity = createFactoryIdentity(memorySink().sink);
  const pinnedPhones = createPinnedPhones(memorySink().sink);
  if (authorize) runtime.devices.authorizeDesktop(await identity.publicKey(), 'Mac');
  const confirmPresence = vi.fn(async (_reason: string) => true);
  const opened: string[] = [];
  const net = { offline };
  let saved = stored;
  const service = createFactoryHostService({
    settings: { get: async () => saved, set: async (next) => void (saved = next) },
    confirmPresence,
    clock,
    open: (gatewayUrl) => ({
      identity,
      pinnedPhones,
      client: createFactoryClient({
        gatewayUrl,
        identity,
        confirmPresence,
        clock,
        openSocket: (url) => {
          opened.push(url);
          const [near, far] = socketPair();
          if (net.offline) far.close();
          else acceptSocket(runtime, far, edit);
          return near;
        },
      }),
    }),
  });
  cleanups.push(
    () => runtime.dispose(),
    () => service.dispose()
  );
  const overview = async () => {
    const result = service.overview();
    const settled = result.then(() => true);
    // The service waits a moment for a first connection, on the manual clock. Real time comes
    // first, so that a busy machine does not look like a host that is off.
    await vi.waitFor(async () => {
      if (!(await Promise.race([settled, new Promise((r) => setTimeout(r, 200, false))]))) {
        await clock.advanceBy(STATUS_WAIT_MS);
        throw new Error('still waiting');
      }
    });
    const seen = await result;
    if (!seen.success) throw new Error(seen.error.message);
    return seen.data;
  };
  const pair = async (signal = new AbortController().signal) => {
    const steps: PairPhoneProgress[] = [];
    const result = service.pairPhone((step) => steps.push(step), signal);
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    const [first] = steps;
    if (first?.step !== 'code') throw new Error('no code');
    return { steps, result, first, code: first.url.split('#')[1]! };
  };
  const register = async (code: string, key = createVirtualAuthenticator(HOST)) => {
    const registered = await runtime.devices.register(key.register(code));
    if (!registered.success) throw new Error(registered.error.type);
    return registered.data;
  };
  return {
    ...{ clock, runtime, identity, pinnedPhones, confirmPresence, opened, net, service },
    ...{ overview, pair, register, saved: () => saved },
  };
}

describe('the factory host of a machine', () => {
  it('starts its followers on each client, and stops them before that client goes', async () => {
    const h = await setup({ stored: null });
    await h.service.loaded();
    const seen: string[] = [];
    const unfollow = h.service.follow(({ client }) => {
      seen.push(`start ${client.host}`);
      return () => seen.push(`stop ${client.host} ${h.service.current() ? 'live' : 'gone'}`);
    });
    expect(seen).toEqual([]);
    await h.service.setGateway(GATEWAY);
    await h.service.setGateway({ ...GATEWAY, gatewayUrl: 'https://nb-2.example.ts.net' });
    expect(seen).toEqual([`start ${HOST}`, `stop ${HOST} gone`, 'start nb-2.example.ts.net']);
    unfollow();
    unfollow();
    await h.service.detach();
    await h.service.setGateway(GATEWAY);
    expect(seen.slice(3)).toEqual(['stop nb-2.example.ts.net live']);
  });

  it('has nothing to show, and dials nowhere, until a gateway is set', async () => {
    const h = await setup({ stored: null });
    expect(await h.overview()).toMatchObject({ attachment: null, desktopKey: null, devices: [] });
    expect(h.opened).toEqual([]);
  });

  it('attaches after presence names the host, and remembers it', async () => {
    const h = await setup({ stored: null });
    h.confirmPresence.mockResolvedValueOnce(false);
    expect(await h.service.setGateway(GATEWAY)).toMatchObject({ error: { type: 'presence' } });
    expect(h.confirmPresence).toHaveBeenCalledWith(expect.stringContaining(HOST));
    expect(h.saved()).toBeNull();
    expect(h.opened).toEqual([]);

    expect(await h.service.setGateway(GATEWAY)).toMatchObject({ success: true });
    expect(h.saved()).toEqual(GATEWAY);
    expect(await h.overview()).toMatchObject({
      attachment: GATEWAY,
      connection: 'connected',
      desktopKey: await h.identity.publicKey(),
      host: { apiVersion: '1.0' },
      devices: [{ role: 'desktop', thisDesktop: true, repair: false, push: null }],
    });
  });

  it('refuses another kind of address, and a second machine', async () => {
    const h = await setup();
    const other = { machineId: 'm2', gatewayUrl: 'https://two.example.ts.net' };
    expect(await h.service.setGateway(other)).toMatchObject({
      error: { type: 'attached_elsewhere' },
    });
    for (const gatewayUrl of ['http://nb.example.ts.net', 'https://evil.test', `${HOST}`]) {
      expect(await h.service.setGateway({ machineId: 'm1', gatewayUrl })).toMatchObject({
        error: { type: 'invalid' },
      });
    }
    expect(h.confirmPresence).not.toHaveBeenCalled();
    expect(h.saved()).toEqual(GATEWAY);
  });

  it('says why it is not connected', async () => {
    const offline = await setup({ offline: true });
    expect(await offline.overview()).toMatchObject({ connection: 'unreachable' });
    const unknown = await setup({ authorize: false });
    expect(await unknown.overview()).toMatchObject({ connection: 'refused' });
    const newer = await setup({ edit: (challenge) => ({ ...challenge, apiVersion: '2.0' }) });
    expect(await newer.overview()).toMatchObject({
      connection: 'version_mismatch',
      host: { version: null, apiVersion: '2.0' },
    });
    // The client gave up for good; the same address again reconnects without a question.
    const dialled = newer.opened.length;
    await newer.service.setGateway(GATEWAY);
    await vi.waitFor(() => expect(newer.opened.length).toBe(dialled + 1));
    expect(newer.confirmPresence).not.toHaveBeenCalled();
  });

  it('detaches: forgets the address and the phones it trusted', async () => {
    const h = await setup();
    const { code, result } = await h.pair();
    await h.register(code);
    await result;
    expect(await h.pinnedPhones.list()).toHaveLength(1);
    await h.service.detach();
    expect(await h.pinnedPhones.list()).toEqual([]);
    expect(h.saved()).toEqual({ machineId: null, gatewayUrl: null });
    expect(await h.overview()).toMatchObject({ attachment: null, devices: [] });
  });
});

describe('pairing a phone from Devices', () => {
  it('drops the code when a registration arrives, shows the digits, then pins', async () => {
    const h = await setup();
    await h.overview();
    const { steps, result, first, code } = await h.pair();
    expect(first).toEqual({
      step: 'code',
      url: `https://${HOST}/pair#${code}`,
      expiresAt: h.clock.now() + 10 * 60_000,
    });
    const { deviceId } = await h.register(code);
    expect(await result).toMatchObject({ success: true });
    expect(steps.map(({ step }) => step)).toEqual(['code', 'checking', 'confirm']);
    expect(steps[2]).toEqual({
      step: 'confirm',
      fingerprint: expect.stringMatching(/^\d{3} \d{3}$/),
    });

    const seen = await h.overview();
    const phone = seen.devices.find(({ role }) => role === 'phone');
    expect(phone).toMatchObject({
      id: deviceId,
      repair: false,
      push: { subscribed: false, lastAckAt: null },
    });
    expect(JSON.stringify(seen)).not.toMatch(/tokenHash|credential|publicKeyCose|endpoint/);
  });

  it.each([
    [
      'a registration whose MAC does not match',
      'untrusted_registration',
      async (h: Awaited<ReturnType<typeof setup>>, code: string) => {
        const relay = createVirtualAuthenticator(HOST).register('a guess');
        const { codeHash } = createVirtualAuthenticator(HOST).register(code);
        await h.runtime.devices.register({ ...relay, codeHash });
      },
    ],
    [
      'a fingerprint nobody confirmed',
      'presence_refused',
      async (h: Awaited<ReturnType<typeof setup>>, code: string) => {
        h.confirmPresence.mockResolvedValue(false);
        await h.register(code);
      },
    ],
    [
      'a second registration for the code',
      'voided',
      async (h: Awaited<ReturnType<typeof setup>>, code: string) => {
        await Promise.all([h.register(code), h.register(code)].map((r) => r.catch(() => {})));
      },
    ],
  ])('pins nothing for %s', async (_name, type, act) => {
    const h = await setup();
    await h.overview();
    const { code, result } = await h.pair();
    await act(h, code);
    expect(await result).toEqual({ success: false, error: { type } });
    expect(await h.pinnedPhones.list()).toEqual([]);
    expect((await h.overview()).devices.map(({ role }) => role)).toEqual(['desktop']);
  });

  it('ends without a pin when the person leaves, or detaches the host', async () => {
    const h = await setup();
    await h.overview();
    const abort = new AbortController();
    const left = await h.pair(abort.signal);
    abort.abort();
    expect(await left.result).toEqual({ success: false, error: { type: 'cancelled' } });
    const detached = await h.pair();
    await h.service.detach();
    expect(await detached.result).toEqual({ success: false, error: { type: 'cancelled' } });
    expect(await h.pinnedPhones.list()).toEqual([]);
  });
});

describe('the devices of a factory host', () => {
  it('asks to pair again when the phone was made for another host name', async () => {
    const h = await setup();
    await h.overview();
    const { code, result } = await h.pair();
    const { deviceId } = await h.register(code);
    await result;
    const phone = (await h.pinnedPhones.get(deviceId))!;
    await h.pinnedPhones.pin({
      ...phone,
      credential: { ...phone.credential, rpId: 'old.example.ts.net' },
    });
    const row = async () => (await h.overview()).devices.find(({ id }) => id === deviceId);
    expect(await row()).toMatchObject({ repair: true });
    await h.pinnedPhones.unpin(deviceId); // active on the host, never confirmed here
    expect(await row()).toMatchObject({ repair: true });
  });

  it('revokes with presence, never this desktop, and stops trusting a phone while offline', async () => {
    const h = await setup();
    await h.overview();
    const first = await h.pair();
    const { deviceId, token } = await h.register(first.code);
    await first.result;
    expect(await h.service.revokeDevice({ id: await h.identity.publicKey() })).toMatchObject({
      error: { type: 'invalid' },
    });

    h.confirmPresence.mockResolvedValueOnce(false);
    expect(await h.service.revokeDevice({ id: deviceId })).toMatchObject({
      error: { type: 'presence' },
    });
    expect(await h.pinnedPhones.list()).toHaveLength(1);
    expect(await h.service.revokeDevice({ id: deviceId })).toMatchObject({ success: true });
    expect(await h.pinnedPhones.list()).toEqual([]);
    expect(await h.runtime.devices.authenticatePhone(token)).toBeNull();

    const second = await h.pair();
    const offline = await h.register(second.code);
    await second.result;
    h.net.offline = true;
    await h.service.setGateway(GATEWAY); // reconnects, and now nobody answers
    expect(await h.overview()).toMatchObject({
      connection: 'unreachable',
      devices: [{ id: offline.deviceId, lastSeenAt: null }],
    });
    expect(await h.service.revokeDevice({ id: offline.deviceId })).toMatchObject({
      error: { type: 'host_not_told' },
    });
    expect(await h.pinnedPhones.list()).toEqual([]);
  });
});
