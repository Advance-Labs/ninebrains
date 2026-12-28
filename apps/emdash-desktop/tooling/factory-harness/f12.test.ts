/** F12: what the gateway refuses, over TLS as the phone and the desktop reach it. */
import { existsSync } from 'node:fs';
import { request } from 'node:https';
import {
  canonicalJson,
  FACTORY_ACCESS,
  factoryContract,
  randomToken,
  sha256Hex,
} from '@emdash/core/runtimes/factory/api';
import { createVirtualAuthenticator } from '@emdash/core/runtimes/factory/testing';
import { workspaceWireContract } from '@emdash/core/workspace-server';
import type { WireMessage, WireTransport } from '@emdash/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFactoryClient,
  openNodeSocket,
} from '@core/features/machines/node/factory-identity/client';
import { pairPhone } from '@core/features/machines/node/factory-identity/pairing';
import { hello, openGateway } from '../../../mobile/src/lib/host';
import { HOST, ORIGIN, SECOND, startHostWorld, type HostWorld } from './host-world';

let world: HostWorld;
beforeEach(async () => {
  world = await startHostWorld();
});
afterEach(() => world.stop());

function http(path: string, headers: Record<string, string>, body?: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const method = body === undefined ? 'GET' : 'POST';
    const outgoing = request({ host: HOST, path, method, headers, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    });
    outgoing.on('error', reject);
    outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const connectAs = (headers: Record<string, string>, host = HOST) =>
  openGateway(`wss://${host}/wire`, { connect: (url) => openNodeSocket(url, headers) })();

const dropped = (transport: WireTransport) =>
  new Promise<void>((resolve) => transport.onDisconnect(() => resolve()));

/** A call a real client would not make. */
function raw(transport: WireTransport, path: string, input: unknown = {}): Promise<WireMessage> {
  const id = randomToken(8);
  return new Promise((resolve) => {
    transport.onMessage((message) => 'id' in message && message.id === id && resolve(message));
    transport.post({ kind: 'call', id, path, input });
  });
}

describe('a connection', () => {
  it('needs the exact Host and Origin', async () => {
    expect(await http('/', { host: 'evil.example' })).toBe(403);
    expect(await http('/', { origin: 'https://evil.example' })).toBe(403);
    expect(await http('/push-ack', { origin: 'https://evil.example' }, {})).toBe(403);
    const upgrade = { connection: 'Upgrade', upgrade: 'websocket' };
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: `http://${HOST}` },
      { host: 'evil.example', origin: ORIGIN },
      {},
    ]) {
      expect(await http('/wire', { ...upgrade, ...headers } as Record<string, string>)).toBe(403);
    }
    await expect(connectAs({ origin: ORIGIN })).resolves.toBeDefined();
  });

  it('has 5 seconds for its first frame, and forged headers are not a login', async () => {
    const { transport } = await connectAs({ origin: ORIGIN });
    const gone = dropped(transport);
    await world.advance(5 * SECOND, SECOND);
    await gone;
    // Right Host and Origin from any local program: without a token there is no session.
    const { transport: forged } = await connectAs({ origin: ORIGIN });
    const refused = dropped(forged);
    forged.post({ kind: 'call', id: '1', path: 'fleet.counts', input: {} });
    await refused;
  });

  it('ends when its device is revoked, and the token is dead', async () => {
    const mac = await world.desktop();
    const phone = await world.pairPhone(mac);
    const { transport } = await phone.connect();
    const gone = dropped(transport);
    await mac.client.api.devices.revoke({ id: phone.deviceId });
    await gone;
    await expect(phone.connect()).rejects.toThrow('refused');
  });

  it('is not there without a gateway in the config', async () => {
    const dark = await startHostWorld({ gateway: { gatewayListen: undefined } });
    try {
      expect(existsSync(dark.socketPath)).toBe(false);
    } finally {
      await dark.stop();
    }
  });
});

describe('the desktop', () => {
  it('takes no host name but the one it was given, and only a tailnet one', async () => {
    const mac = await world.desktop();
    const open = (gatewayUrl: string) =>
      createFactoryClient({
        gatewayUrl,
        identity: mac.identity,
        confirmPresence: async () => true,
        clock: world.clock,
      });
    for (const url of ['https://nb-host.example.com', `http://${HOST}`, `${ORIGIN}:8443`]) {
      expect(() => open(url)).toThrow();
    }
    // The name resolves to this very host, but its certificate is for another one.
    const other = open('https://other.example.ts.net');
    world.cleanups.push(() => other.dispose());
    await vi.waitFor(() => expect(other.problem()).toEqual({ type: 'unreachable' }));
  });

  it('cannot replay a hello signed for another connection', async () => {
    const mac = await world.desktop();
    const first = await connectAs({ origin: ORIGIN });
    const { connNonce } = first.challenge;
    const signed = {
      role: 'desktop' as const,
      deviceId: mac.deviceId,
      epoch: 'e',
      signature: await mac.identity.sign(canonicalJson({ op: 'hello', connNonce, epoch: 'e' })),
    };
    expect((await hello(async () => first, signed)).refused).toBe(false);
    expect((await hello(world.dial, signed)).refused).toBe(true);
  });
});

describe('a phone', () => {
  it('reaches only its own calls, and reads nothing before Face ID', async () => {
    const mac = await world.desktop();
    const phone = await world.pairPhone(mac);
    const locked = await phone.connect();
    const foreign = ['files.read', 'terminals.write', 'escalations.publish'];
    const notPhone = Object.keys(FACTORY_ACCESS).filter((path) => !FACTORY_ACCESS[path]!.phone);
    const afterUv = Object.keys(FACTORY_ACCESS).filter(
      (path) => FACTORY_ACCESS[path]!.phone === 'uv'
    );
    expect(afterUv).toEqual(
      expect.arrayContaining(['escalations.list', 'fleet.rows', 'digest.list', 'monitor.status'])
    );
    for (const path of [...foreign, ...notPhone, ...afterUv]) {
      expect(JSON.stringify(await raw(locked.transport, path)), path).toContain('forbidden');
    }
    expect(world.open()).toEqual([]);

    const session = await phone.unlocked();
    for (const path of [...foreign, ...notPhone]) {
      expect(JSON.stringify(await raw(session.transport, path)), path).toContain('forbidden');
    }
    expect(await session.wire.monitor.status()).toMatchObject({ success: true });
  });

  it('cannot aim pushes at the host itself', async () => {
    const mac = await world.desktop();
    const { wire } = await (await world.pairPhone(mac)).connect();
    for (const endpoint of ['http://127.0.0.1/x', 'https://127.0.0.1/x', 'https://evil.example/']) {
      const result = await wire.devices.setPushSubscription({ endpoint, p256dh: 'p', auth: 'a' });
      expect(result).toMatchObject({ success: false, error: { type: 'endpoint_forbidden' } });
    }
  });

  it('acks only its own newest test push', async () => {
    const mac = await world.desktop();
    const phone = await world.pairPhone(mac);
    const { devices } = world.runtime;
    devices.noteTestPush!(phone.deviceId, 'old');
    devices.noteTestPush!(phone.deviceId, 'new');
    const ack = (deviceToken: string, ref: string) =>
      http('/push-ack', { origin: ORIGIN }, { deviceToken, ref });
    expect(await ack('guess', 'new')).toBe(403);
    expect(await ack(phone.token, 'old')).toBe(403);
    expect(devices.get(phone.deviceId)!.lastTestPushAckAt).toBeNull();
    expect(await ack(phone.token, 'new')).toBe(204);
  });
});

it('the workspace server serves no factory procedure', () => {
  const names = Object.keys(workspaceWireContract);
  for (const name of Object.keys(factoryContract)) expect(names).not.toContain(name);
});

describe('pairing', () => {
  const start = (mac: Awaited<ReturnType<HostWorld['desktop']>>, onCode: (url: string) => void) =>
    pairPhone({
      client: mac.client,
      pinned: mac.pinned,
      clock: world.clock,
      onCode,
      onFingerprint: () => {},
    });
  const usable = (token: string) =>
    hello(world.dial, { role: 'phone', deviceToken: token }).then((session) => !session.refused);

  it('pins nothing that a relay registered, and never activates it', async () => {
    const mac = await world.desktop();
    await world.pairPhone(mac); // the control: a phone that has the code

    let token = '';
    const refused = await start(mac, (url) => {
      // A relay reads the hash of the code at the host, never the code.
      void (async () => {
        const session = await hello(world.dial, { role: 'none' });
        if (session.refused) throw new Error('refused');
        const forged = createVirtualAuthenticator(HOST).register('not-the-code');
        const codeHash = await sha256Hex(new URL(url).hash.slice(1));
        const result = await session.wire.devices.register({ ...forged, codeHash });
        if (result.success) token = result.data.token;
      })();
    });
    expect(refused).toMatchObject({ success: false, error: { type: 'untrusted_registration' } });
    expect(await mac.pinned.list()).toHaveLength(1);
    await vi.waitFor(() => expect(token).not.toBe(''));
    expect(await usable(token)).toBe(false);
  });

  it('voids the code and revokes both when two phones race for it', async () => {
    const mac = await world.desktop();
    let first: ReturnType<HostWorld['register']>;
    mac.presence.mockImplementation(async (reason) => {
      // Somebody else registers while the person compares the digits.
      if (reason.startsWith('pair the phone')) await world.register(code);
      return true;
    });
    let code = '';
    const paired = await start(mac, (url) => {
      code = url;
      first = world.register(url);
    });
    expect(paired).toMatchObject({ success: false, error: { type: 'voided' } });
    expect(await mac.pinned.list()).toEqual([]);
    const { result } = await first!;
    if (!result.success) throw new Error('not registered');
    expect(await usable(result.data.token)).toBe(false);
    const phones = world.runtime.devices.list().filter((device) => device.role === 'phone');
    expect(phones.every((device) => device.revokedAt !== null)).toBe(true);
  });

  it('pins nothing when the fingerprint was not confirmed', async () => {
    const mac = await world.desktop();
    mac.presence.mockImplementation(async (reason) => !reason.startsWith('pair the phone'));
    let registered: ReturnType<HostWorld['register']>;
    const paired = await start(mac, (url) => void (registered = world.register(url)));
    expect(paired).toMatchObject({ success: false, error: { type: 'presence_refused' } });
    expect(await mac.pinned.list()).toEqual([]);
    const { result } = await registered!;
    if (!result.success) throw new Error('not registered');
    expect(await usable(result.data.token)).toBe(false); // registered, never activated
  });
});
