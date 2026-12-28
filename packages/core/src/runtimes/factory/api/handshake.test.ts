import { ManualClock } from '@emdash/shared/testing';
import { client, connect, memoryTransportPair, type WireMessage } from '@emdash/wire/rpc';
import { remote, snapshot } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { permissionInput } from '../testing/rules';
import { canonicalJson, sha256, sha256Hex, toBase64Url } from './canonical';
import { factoryContract, type ChallengeFrame } from './contract';
import type { AuthHello } from './devices';
import { acceptFactoryConnection } from './handshake';
import { createInMemoryFactoryRuntime } from './in-memory';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function connectTo(runtime: ReturnType<typeof createInMemoryFactoryRuntime>) {
  const pair = memoryTransportPair();
  const frames: unknown[] = [];
  let closed = false;
  pair.left.onMessage((message) => frames.push(message));
  pair.left.onDisconnect?.(() => (closed = true));
  acceptFactoryConnection(pair.right, runtime);
  return { pair, frames, isClosed: () => closed };
}

const registration = async () => ({
  codeHash: await sha256Hex('code'),
  attestation: { attestationObject: 'x', clientDataJSON: 'c' },
  mac: 'm',
  label: 'iPhone',
});

describe('factory handshake', () => {
  const setup = () => {
    const clock = new ManualClock(1_000);
    return { clock, runtime: createInMemoryFactoryRuntime({ clock }) };
  };

  it('speaks first with the challenge', async () => {
    const { runtime } = setup();
    const { frames } = connectTo(runtime);
    await flush();
    expect(frames).toEqual([
      { type: 'challenge', connNonce: expect.any(String), serverTime: 1_000, apiVersion: '1.0' },
    ]);
  });

  it('closes a connection that sends nothing for 5 s', async () => {
    const { clock, runtime } = setup();
    const { isClosed } = connectTo(runtime);
    await clock.advanceBy(4_999);
    expect(isClosed()).toBe(false);
    await clock.advanceBy(1);
    expect(isClosed()).toBe(true);
  });

  it.each<[string, WireMessage]>([
    ['another call', { kind: 'call', id: '1', path: 'devices.list', input: undefined }],
    ['an attach', { kind: 'attach', id: '1', topic: 'fleet.counts.value' }],
    ['a bad hello', { kind: 'call', id: '1', path: 'auth.hello', input: { role: 'admin' } }],
  ])('closes on %s before auth.hello', async (_name, message) => {
    const { runtime } = setup();
    const { pair, isClosed } = connectTo(runtime);
    pair.left.post(message);
    await flush();
    expect(isClosed()).toBe(true);
  });

  it('authenticates a desktop by signature over the nonce, then serves its allowlist', async () => {
    const { runtime } = setup();
    const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const { publicKey, privateKey } = keys as Exclude<typeof keys, { algorithm: unknown }>;
    const raw = await crypto.subtle.exportKey('raw', publicKey);
    const device = runtime.devices.authorizeDesktop(toBase64Url(new Uint8Array(raw)), 'Mac');
    const hello = async (connNonce: string) => {
      const data = new TextEncoder().encode(canonicalJson({ op: 'hello', connNonce, epoch: 'e1' }));
      const signature = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, data);
      return {
        role: 'desktop' as const,
        deviceId: device.id,
        epoch: 'e1',
        signature: toBase64Url(new Uint8Array(signature)),
      };
    };

    const replay = connectTo(runtime);
    replay.pair.left.post({
      kind: 'call',
      id: '1',
      path: 'auth.hello',
      input: await hello('another-connection'),
    });
    await vi.waitFor(() => expect(replay.isClosed()).toBe(true));

    const good = connectTo(runtime);
    await flush();
    const { connNonce } = good.frames[0] as ChallengeFrame;
    const wire = client(factoryContract, connect(good.pair.left));
    expect(await wire.auth.hello(await hello(connNonce))).toEqual({
      success: true,
      data: { role: 'desktop', deviceId: device.id },
    });
    expect(await wire.escalations.publish(permissionInput())).toMatchObject({ success: true });
    await expect(
      wire.devices.setPushSubscription({ endpoint: 'https://a.test', p256dh: '', auth: '' })
    ).rejects.toThrow(/forbidden/);
    const list = remote(factoryContract.escalations.list, wire.escalations.list);
    const state = list(undefined).states.value;
    await state.refresh();
    expect(snapshot(state).value).toHaveLength(1);
    await list.dispose();

    runtime.devices.revoke(device.id);
    expect(good.isClosed()).toBe(true);
  });

  it('lets an unpaired connection only register', async () => {
    const { runtime } = setup();
    const { pair } = connectTo(runtime);
    await flush();
    const wire = client(factoryContract, connect(pair.left));
    expect(await wire.auth.hello({ role: 'none' })).toMatchObject({ success: true });
    runtime.devices.createPairing(await sha256Hex('code'));
    expect(await wire.devices.register(await registration())).toMatchObject({ success: true });
  });

  async function unpaired(runtime: ReturnType<typeof createInMemoryFactoryRuntime>) {
    const connection = connectTo(runtime);
    connection.pair.left.post({
      kind: 'call',
      id: '0',
      path: 'auth.hello',
      input: { role: 'none' },
    });
    await vi.waitFor(() => expect(connection.frames).toHaveLength(2));
    return connection;
  }

  it('closes an unpaired connection that does not register within 5 s', async () => {
    const { clock, runtime } = setup();
    const { isClosed } = await unpaired(runtime);
    await clock.advanceBy(4_999);
    expect(isClosed()).toBe(false);
    await clock.advanceBy(1);
    expect(isClosed()).toBe(true);
  });

  it('closes an unpaired connection after one register call', async () => {
    const { runtime } = setup();
    const { pair, frames, isClosed } = await unpaired(runtime);
    pair.left.post({ kind: 'call', id: '1', path: 'devices.register', input: {} });
    await vi.waitFor(() => expect(isClosed()).toBe(true));
    expect(frames[2]).toMatchObject({ kind: 'result', id: '1' });
  });

  it.each<[string, WireMessage]>([
    ['another call', { kind: 'call', id: '1', path: 'devices.list', input: undefined }],
    ['an attach', { kind: 'attach', id: '1', topic: 'fleet.counts.value' }],
  ])('closes an unpaired connection on %s', async (_name, message) => {
    const { runtime } = setup();
    const { pair, isClosed } = await unpaired(runtime);
    pair.left.post(message);
    await flush();
    expect(isClosed()).toBe(true);
  });

  it('gives an activated phone the push key without a UV session, but no unpaired one', async () => {
    const { runtime } = setup();
    runtime.devices.createPairing(await sha256Hex('code'));
    const registered = await runtime.devices.register(await registration());
    if (!registered.success) throw new Error(registered.error.type);
    const open = async (hello: AuthHello) => {
      const { pair } = connectTo(runtime);
      await flush();
      const wire = client(factoryContract, connect(pair.left));
      await wire.auth.hello(hello);
      return wire;
    };
    // An unpaired connection may only register: any other call ends it.
    const stranger = await open({ role: 'none' });
    await expect(stranger.devices.pushKey()).rejects.toThrow();

    runtime.devices.activate(registered.data.deviceId);
    const phone = await open({ role: 'phone', deviceToken: registered.data.token });
    // No key until the push owner has made one.
    expect(await phone.devices.pushKey()).toEqual({
      success: true,
      data: { applicationServerKey: null },
    });
    vi.spyOn(runtime.push, 'applicationServerKey').mockResolvedValue('BKey');
    expect(await phone.devices.pushKey()).toEqual({
      success: true,
      data: { applicationServerKey: 'BKey' },
    });
  });

  it('opens a UV session for a phone with an assertion over the connection nonce', async () => {
    const { runtime } = setup();
    runtime.devices.createPairing(await sha256Hex('code'));
    const registered = await runtime.devices.register(await registration());
    if (!registered.success) throw new Error(registered.error.type);
    runtime.devices.activate(registered.data.deviceId);
    const { pair, frames } = connectTo(runtime);
    await flush();
    const { connNonce } = frames[0] as ChallengeFrame;
    const wire = client(factoryContract, connect(pair.left));
    await wire.auth.hello({ role: 'phone', deviceToken: registered.data.token });
    await expect(wire.digest.list({ since: 0 })).rejects.toThrow(/forbidden/);
    const signature = toBase64Url(await sha256(canonicalJson({ op: 'uv', connNonce })));
    expect(
      await wire.auth.uv({ assertion: { authenticatorData: 'a', clientDataJSON: 'c', signature } })
    ).toMatchObject({ success: true });
    expect(await wire.digest.list({ since: 0 })).toEqual({ success: true, data: [] });
  });

  it('accepts one auth.uv per connection, so an assertion cannot be replayed', async () => {
    const { clock, runtime } = setup();
    runtime.devices.createPairing(await sha256Hex('code'));
    const registered = await runtime.devices.register(await registration());
    if (!registered.success) throw new Error(registered.error.type);
    runtime.devices.activate(registered.data.deviceId);
    const { pair, frames, isClosed } = connectTo(runtime);
    await flush();
    const { connNonce } = frames[0] as ChallengeFrame;
    const wire = client(factoryContract, connect(pair.left));
    await wire.auth.hello({ role: 'phone', deviceToken: registered.data.token });
    const signature = toBase64Url(await sha256(canonicalJson({ op: 'uv', connNonce })));
    const assertion = { authenticatorData: 'a', clientDataJSON: 'c', signature };
    await wire.auth.uv({ assertion });

    await clock.advanceBy(10 * 60_000);
    expect(await wire.auth.uv({ assertion })).toMatchObject({ error: { type: 'nonce_used' } });
    await clock.advanceBy(5 * 60_000);
    expect(isClosed()).toBe(true);
  });

  it('closes a phone connection when its UV session lapses, so live reads stop', async () => {
    const { clock, runtime } = setup();
    runtime.devices.createPairing(await sha256Hex('code'));
    const registered = await runtime.devices.register(await registration());
    if (!registered.success) throw new Error(registered.error.type);
    runtime.devices.activate(registered.data.deviceId);
    const { pair, frames, isClosed } = connectTo(runtime);
    await flush();
    const { connNonce } = frames[0] as ChallengeFrame;
    const wire = client(factoryContract, connect(pair.left));
    await wire.auth.hello({ role: 'phone', deviceToken: registered.data.token });
    const signature = toBase64Url(await sha256(canonicalJson({ op: 'uv', connNonce })));
    await wire.auth.uv({ assertion: { authenticatorData: 'a', clientDataJSON: 'c', signature } });

    await clock.advanceBy(15 * 60_000 - 1);
    expect(isClosed()).toBe(false);
    await clock.advanceBy(1);
    expect(isClosed()).toBe(true);
  });

  it('drops a peer that disconnects between auth.hello and the reply', async () => {
    const { runtime } = setup();
    let finish!: (device: null) => void;
    vi.spyOn(runtime.devices, 'authenticatePhone').mockReturnValue(
      new Promise((resolve) => (finish = resolve))
    );
    const close = vi.fn();
    const pair = memoryTransportPair();
    acceptFactoryConnection({ ...pair.right, close }, runtime);
    pair.left.post({
      kind: 'call',
      id: '1',
      path: 'auth.hello',
      input: { role: 'phone', deviceToken: 't' },
    });
    await flush();
    pair.disconnect();
    expect(close).toHaveBeenCalled();
    finish(null);
    await flush();
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes, without an unhandled rejection, when authentication throws', async () => {
    const { runtime } = setup();
    vi.spyOn(runtime.devices, 'authenticatePhone').mockRejectedValue(new Error('store down'));
    const { pair, isClosed } = connectTo(runtime);
    pair.left.post({
      kind: 'call',
      id: '1',
      path: 'auth.hello',
      input: { role: 'phone', deviceToken: 't' },
    });
    await vi.waitFor(() => expect(isClosed()).toBe(true));
  });

  it('releases the device listener and UV timer when the peer disconnects', async () => {
    const { clock, runtime } = setup();
    runtime.devices.createPairing(await sha256Hex('code'));
    const registered = await runtime.devices.register(await registration());
    if (!registered.success) throw new Error(registered.error.type);
    runtime.devices.activate(registered.data.deviceId);
    const stop = vi.fn();
    vi.spyOn(runtime.devices, 'onChange').mockReturnValue(stop);
    const close = vi.fn();
    const pair = memoryTransportPair();
    const frames: unknown[] = [];
    pair.left.onMessage((message) => frames.push(message));
    acceptFactoryConnection({ ...pair.right, close }, runtime);
    await flush();
    const { connNonce } = frames[0] as ChallengeFrame;
    const wire = client(factoryContract, connect(pair.left));
    await wire.auth.hello({ role: 'phone', deviceToken: registered.data.token });
    const signature = toBase64Url(await sha256(canonicalJson({ op: 'uv', connNonce })));
    await wire.auth.uv({ assertion: { authenticatorData: 'a', clientDataJSON: 'c', signature } });

    pair.disconnect();
    expect(stop).toHaveBeenCalledOnce();
    await clock.advanceBy(15 * 60_000);
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes a phone connection that paused once the factory resumes, so no replay', async () => {
    const { runtime } = setup();
    runtime.devices.createPairing(await sha256Hex('code'));
    const registered = await runtime.devices.register(await registration());
    if (!registered.success) throw new Error(registered.error.type);
    runtime.devices.activate(registered.data.deviceId);
    const pausingPhone = async () => {
      const connection = connectTo(runtime);
      await flush();
      const { connNonce } = connection.frames[0] as ChallengeFrame;
      const wire = client(factoryContract, connect(connection.pair.left));
      await wire.auth.hello({ role: 'phone', deviceToken: registered.data.token });
      const challenge = canonicalJson({ op: 'factory.pause', connNonce });
      const signature = toBase64Url(await sha256(challenge));
      const assertion = { authenticatorData: 'a', clientDataJSON: 'c', signature };
      return { ...connection, pause: () => wire.factory.pause({ reason: 'stop', assertion }) };
    };

    const first = await pausingPhone();
    const idle = connectTo(runtime);
    idle.pair.left.post({
      kind: 'call',
      id: '1',
      path: 'auth.hello',
      input: { role: 'phone', deviceToken: registered.data.token },
    });
    await flush();
    expect(await first.pause()).toMatchObject({ success: true });
    expect(first.isClosed()).toBe(false);

    runtime.heartbeat.resume('desktop');
    expect(first.isClosed()).toBe(true);
    expect(idle.isClosed()).toBe(false);
    await expect(first.pause()).rejects.toThrow();
    expect(runtime.heartbeat.current().paused).toBe(false);

    const second = await pausingPhone();
    expect(await second.pause()).toMatchObject({ success: true });
    expect(runtime.heartbeat.current().paused).toBe(true);
  });
});
