/** Here, not beside the slice: Core features may not import the factory runtime's node and testing entries. */
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  acceptFactoryConnection,
  createInMemoryFactoryRuntime,
  type FactoryRuntime,
} from '@emdash/core/runtimes/factory/api';
import { createVerifier } from '@emdash/core/runtimes/factory/node';
import { createVirtualAuthenticator } from '@emdash/core/runtimes/factory/testing';
import type { Secret } from '@emdash/shared';
import { ManualClock } from '@emdash/shared/testing';
import type { WebSocketLike, WireMessage } from '@emdash/wire/rpc';
import { websocketTransport } from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFactoryClient,
  FactoryVersionError,
  openNodeSocket,
  PresenceRefusedError,
  presenceReason,
} from '@core/features/machines/node/factory-identity/client';
import {
  createFactoryIdentity,
  createPinnedPhones,
  type FactorySecretSink,
} from '@core/features/machines/node/factory-identity/identity';
import {
  pairPhone,
  revokePhone,
  type PairPhoneOptions,
} from '@core/features/machines/node/factory-identity/pairing';

const HOST = 'nb.example.ts.net';
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function memorySink() {
  const rows = new Map<string, string>();
  const sink: FactorySecretSink = {
    getSecret: async (key) => (rows.has(key) ? { expose: () => rows.get(key)! } : null),
    setSecret: async (key, value: Secret<string>) => void rows.set(key, value.expose()),
    deleteSecret: async (key) => void rows.delete(key),
  };
  return { rows, sink };
}

type Listener = (event: { data: unknown }) => void;

/** Two ends of one WebSocket, in memory. Text and binary keep their types, as on the network. */
function socketPair() {
  const end = () => {
    const listeners: Record<string, Listener[]> = {};
    const emit = (type: string, data?: unknown) =>
      queueMicrotask(() => listeners[type]?.forEach((listener) => listener({ data })));
    const socket = {
      binaryType: 'arraybuffer',
      readyState: 1,
      peer: undefined as unknown as { emit: typeof emit; socket: { readyState: number } },
      send(data: Uint8Array | string) {
        const copy = typeof data === 'string' ? data : new Uint8Array(data).buffer;
        socket.peer.emit('message', copy);
      },
      close() {
        if (socket.readyState !== 1) return;
        socket.readyState = 3;
        socket.peer.socket.readyState = 3;
        emit('close');
        socket.peer.emit('close');
      },
      addEventListener: (type: string, cb: Listener) => void (listeners[type] ??= []).push(cb),
    };
    return { emit, socket };
  };
  const [left, right] = [end(), end()];
  left.socket.peer = right;
  right.socket.peer = left;
  return [left.socket, right.socket] as unknown as [
    WebSocketLike,
    WebSocketLike & { send(data: Uint8Array | string): void },
  ];
}

/** The gateway: the challenge goes out as text, everything after it as wire frames. */
function acceptSocket(
  runtime: FactoryRuntime,
  socket: ReturnType<typeof socketPair>[1],
  edit: (challenge: Record<string, unknown>) => unknown = (challenge) => challenge
) {
  const transport = websocketTransport(socket);
  acceptFactoryConnection(
    {
      ...transport,
      post: (message: WireMessage) =>
        'type' in message
          ? socket.send(JSON.stringify(edit(message as unknown as Record<string, unknown>)))
          : transport.post(message),
    },
    runtime
  );
}

async function setup({
  authorize = true,
  edit = undefined as Parameters<typeof acceptSocket>[2],
} = {}) {
  const clock = new ManualClock(1_000_000);
  const runtime = createInMemoryFactoryRuntime({
    clock,
    config: { stateDir: '', rpId: HOST },
    parts: { verifier: createVerifier },
  });
  const { rows, sink } = memorySink();
  const identity = createFactoryIdentity(sink);
  const pinned = createPinnedPhones(sink);
  if (authorize) runtime.devices.authorizeDesktop(await identity.publicKey(), 'Mac');
  const confirmPresence = vi.fn(async (_reason: string) => true);
  const opened: { url: string; headers: Record<string, string>; socket: WebSocketLike }[] = [];
  const client = createFactoryClient({
    gatewayUrl: `https://${HOST}`,
    identity,
    confirmPresence,
    clock,
    openSocket: (url, headers) => {
      const [near, far] = socketPair();
      opened.push({ url, headers, socket: near });
      acceptSocket(runtime, far, edit);
      return near;
    },
  });
  cleanups.push(
    () => runtime.dispose(),
    () => client.dispose()
  );
  return { clock, runtime, rows, sink, identity, pinned, confirmPresence, opened, client };
}

describe('desktop factory identity', () => {
  it('makes one key, keeps it, and never makes a second one for racing first callers', async () => {
    const { rows, sink } = memorySink();
    const identity = createFactoryIdentity(sink);
    const [a, b] = await Promise.all([identity.publicKey(), identity.publicKey()]);
    expect(a).toBe(b);
    expect(await createFactoryIdentity(sink).publicKey()).toBe(a);
    expect(rows.size).toBe(1);
    expect(await identity.rotate()).not.toBe(a);
  });

  it('does not replace a key it cannot read', async () => {
    const { rows, sink } = memorySink();
    rows.set('ninebrains.factory.desktop-key', '{}');
    await expect(createFactoryIdentity(sink).publicKey()).rejects.toThrow();
    expect(rows.get('ninebrains.factory.desktop-key')).toBe('{}');
  });
});

describe('desktop factory client', () => {
  it('connects as the authorized desktop, with the Origin of the host it dials', async () => {
    const { client, opened, identity } = await setup();
    await client.ready();
    expect(opened).toMatchObject([
      { url: `wss://${HOST}/wire`, headers: { origin: `https://${HOST}` } },
    ]);
    expect(await client.api.devices.list()).toMatchObject({
      success: true,
      data: [{ id: await identity.publicKey(), role: 'desktop' }],
    });
  });

  it('sends that Origin on the real socket', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    cleanups.push(() => server.close());
    await once(server, 'listening');
    const upgraded = once(server, 'upgrade') as Promise<[IncomingMessage, { destroy(): void }]>;
    const { port } = server.address() as AddressInfo;
    openNodeSocket(`ws://127.0.0.1:${port}/wire`, { origin: `https://${HOST}` });
    const [request, socket] = await upgraded;
    socket.destroy();
    expect(request.headers.origin).toBe(`https://${HOST}`);
  });

  it('refuses any other host name', async () => {
    const { identity } = await setup();
    for (const gatewayUrl of [
      'http://nb.example.ts.net',
      'https://nb.example.com',
      'https://nb.example.ts.net.evil.test',
      'https://nb.example.ts.net:444',
      'https://user@nb.example.ts.net',
    ]) {
      const openSocket = vi.fn();
      const deps = { identity, confirmPresence: async () => true, openSocket };
      expect(() => createFactoryClient({ ...deps, gatewayUrl })).toThrow();
      expect(openSocket).not.toHaveBeenCalled();
    }
  });

  it('gives up on another major version, and keeps trying a host that does not know it yet', async () => {
    const other = await setup({ edit: (challenge) => ({ ...challenge, apiVersion: '2.0' }) });
    await expect(other.client.ready()).rejects.toBeInstanceOf(FactoryVersionError);
    await other.clock.advanceBy(60_000);
    expect(other.opened).toHaveLength(1);

    const early = await setup({ authorize: false });
    await vi.waitFor(() => expect(early.opened).toHaveLength(1));
    await vi.waitFor(() => expect(early.opened[0]!.socket.readyState).toBe(3));
    early.runtime.devices.authorizeDesktop(await early.identity.publicKey(), 'Mac');
    await vi.waitFor(async () => {
      await early.clock.advanceBy(1_000);
      expect(early.opened.length).toBeGreaterThan(1);
    });
    await early.client.ready();
  });

  it('refuses a hello signed for another nonce', async () => {
    const { opened } = await setup({ edit: (c) => ({ ...c, connNonce: 'another-connection' }) });
    await vi.waitFor(() => expect(opened[0]?.socket.readyState).toBe(3));
  });

  it('asks for presence before exactly the gated calls, and sends nothing when refused', async () => {
    const { client, runtime, confirmPresence } = await setup();
    await client.ready();
    await client.api.devices.list();
    await client.api.factory.pause({ reason: 'lunch' });
    expect(confirmPresence).not.toHaveBeenCalled();

    confirmPresence.mockResolvedValue(false);
    await expect(client.api.factory.resume()).rejects.toBeInstanceOf(PresenceRefusedError);
    expect(runtime.heartbeat.current().paused).toBe(true);
    confirmPresence.mockResolvedValue(true);
    await client.api.factory.resume();
    expect(runtime.heartbeat.current().paused).toBe(false);

    for (const path of [
      'monitor.configure',
      'hostCaps.set',
      'factory.resume',
      'devices.createPhonePairing',
      'devices.activate',
      'devices.revoke',
      'proposals.consume',
    ]) {
      expect(presenceReason(path, undefined)).not.toBeNull();
    }
    expect(presenceReason('escalations.answer', { binding: { choiceId: 'send' } })).not.toBeNull();
    expect(presenceReason('escalations.answer', { binding: { choiceId: 'deny' } })).toBeNull();
    expect(presenceReason('escalations.publish', {})).toBeNull();
  });
});

describe('pairing a phone from the desktop', () => {
  async function pairing(options: Partial<PairPhoneOptions> = {}) {
    const h = await setup();
    await h.client.ready();
    let showCode!: (code: string) => void;
    const code = new Promise<string>((resolve) => (showCode = resolve));
    const onFingerprint = vi.fn();
    const result = pairPhone({
      client: h.client,
      pinned: h.pinned,
      clock: h.clock,
      onCode: (url) => showCode(url.split(`https://${HOST}/pair#`)[1]!),
      onFingerprint,
      ...options,
    });
    return { ...h, code: await code, onFingerprint, result };
  }

  it('pins and activates the phone that holds the code, after presence names its fingerprint', async () => {
    const h = await pairing();
    const key = createVirtualAuthenticator(HOST);
    const registered = await h.runtime.devices.register(key.register(h.code));
    if (!registered.success) throw new Error(registered.error.type);
    const { deviceId, token } = registered.data;
    expect(await h.runtime.devices.authenticatePhone(token)).toBeNull();

    expect(await h.result).toMatchObject({ success: true, data: { deviceId } });
    const [fingerprint] = h.onFingerprint.mock.calls[0]!;
    expect(h.confirmPresence).toHaveBeenLastCalledWith(expect.stringContaining(fingerprint));
    expect(h.confirmPresence).toHaveBeenCalledTimes(2); // one for the code, one for the key
    expect((await h.runtime.devices.authenticatePhone(token))?.id).toBe(deviceId);
    expect((await h.pinned.get(deviceId))?.credential.credentialId).toBe(
      Buffer.from(key.credentialId).toString('base64url')
    );
    expect(JSON.stringify(h.runtime.devices.list())).not.toContain(h.code);

    await revokePhone(h.client, h.pinned, deviceId);
    expect(await h.pinned.list()).toEqual([]);
    expect(await h.runtime.devices.authenticatePhone(token)).toBeNull();
  });

  it('pins nothing for a registration not derived from its code', async () => {
    const h = await pairing();
    const relay = createVirtualAuthenticator(HOST).register('a guess');
    const { codeHash } = createVirtualAuthenticator(HOST).register(h.code);
    await h.runtime.devices.register({ ...relay, codeHash });
    expect(await h.result).toEqual({ success: false, error: { type: 'untrusted_registration' } });
    expect(await h.pinned.list()).toEqual([]);
    expect(h.runtime.devices.list().every((d) => d.role === 'desktop' || !d.activatedAt)).toBe(
      true
    );
  });

  it('pins nothing when the person refuses', async () => {
    const h = await pairing();
    h.confirmPresence.mockResolvedValue(false);
    await h.runtime.devices.register(createVirtualAuthenticator(HOST).register(h.code));
    expect(await h.result).toEqual({ success: false, error: { type: 'presence_refused' } });
    expect(await h.pinned.list()).toEqual([]);
  });

  it('tells the desktop when someone else used the code while it was asking', async () => {
    const h = await pairing();
    h.confirmPresence.mockImplementation(async () => {
      await h.runtime.devices.register(createVirtualAuthenticator(HOST).register(h.code));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return true;
    });
    await h.runtime.devices.register(createVirtualAuthenticator(HOST).register(h.code));
    expect(await h.result).toEqual({ success: false, error: { type: 'voided' } });
    expect(await h.pinned.list()).toEqual([]);
  });

  it('tells the desktop when two registrations race, without asking for presence', async () => {
    const h = await pairing();
    await Promise.all(
      [1, 2].map(() =>
        h.runtime.devices.register(createVirtualAuthenticator(HOST).register(h.code))
      )
    );
    expect(await h.result).toEqual({ success: false, error: { type: 'voided' } });
    expect(h.confirmPresence).toHaveBeenCalledOnce(); // for the code
    expect(h.runtime.devices.list().filter((d) => d.role === 'phone' && !d.revokedAt)).toEqual([]);
  });

  it('ends when the code expires or the person cancels', async () => {
    const h = await pairing();
    await h.clock.advanceBy(10 * 60_000);
    expect(await h.result).toEqual({ success: false, error: { type: 'expired' } });
    const abort = new AbortController();
    const cancelled = await pairing({ signal: abort.signal });
    abort.abort();
    expect(await cancelled.result).toEqual({ success: false, error: { type: 'cancelled' } });
  });
});
