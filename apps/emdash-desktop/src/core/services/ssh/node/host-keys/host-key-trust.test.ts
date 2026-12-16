import ssh2 from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SshConnectionManager } from '../lifecycle/ssh-connection-manager';
import { MemoryHostKeyStore } from '../testing/memory-host-key-store';
import {
  generateHostKey,
  startSshTestServer,
  type SshTestServer,
} from '../testing/ssh-test-server';
import { describeHostKey, SshHostKeyChangedError } from './host-key';
import { HostKeyTrust } from './host-key-trust';

const keyA = generateHostKey();
const keyB = generateHostKey();
const ecdsaKey = generateHostKey('ecdsa');

function fingerprintOf(privateKey: string): string {
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  return describeHostKey(parsed.getPublicSSH()).fingerprint;
}

describe('host-key trust against a real SSH server', () => {
  const servers: SshTestServer[] = [];
  const managers: SshConnectionManager[] = [];

  async function serve(hostKeys: string[], port?: number) {
    const server = await startSshTestServer(hostKeys, { port });
    servers.push(server);
    return server;
  }

  function client(store: MemoryHostKeyStore, port: number, password = 'secret') {
    const manager = new SshConnectionManager({ hostKeys: new HostKeyTrust(store) });
    managers.push(manager);
    return {
      manager,
      connect: () =>
        manager.createConnection('machine', async () => ({
          config: { host: '127.0.0.1', port, username: 'alice', password },
          cleanup() {},
          debugLogs: [],
        })),
    };
  }

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.disconnectAll();
    for (const server of servers.splice(0)) await server.close();
  });

  it('remembers the key on the first successful connection', async () => {
    const server = await serve([keyA]);
    const store = new MemoryHostKeyStore();
    const { manager, connect } = client(store, server.port);

    await connect();

    expect(manager.isConnected('machine')).toBe(true);
    expect(await store.get({ host: '127.0.0.1', port: server.port })).toEqual({
      algorithm: 'ssh-ed25519',
      fingerprint: fingerprintOf(keyA),
    });
  });

  it('does not remember a host that refused the sign-in', async () => {
    const server = await serve([keyA]);
    const store = new MemoryHostKeyStore();

    await expect(client(store, server.port, 'wrong').connect()).rejects.toMatchObject({
      kind: 'authentication',
    });

    expect(store.keys.size).toBe(0);
  });

  it('connects again when the key matches', async () => {
    const server = await serve([keyA]);
    const store = new MemoryHostKeyStore();
    await client(store, server.port).connect();
    const remember = vi.spyOn(store, 'remember');

    await client(store, server.port).connect();

    expect(server.connections).toBe(2);
    expect(remember).not.toHaveBeenCalled();
  });

  it('refuses a changed key before any authentication, until the old key is removed', async () => {
    const first = await serve([keyA]);
    const store = new MemoryHostKeyStore();
    const address = { host: '127.0.0.1', port: first.port };
    const original = client(store, first.port);
    await original.connect();
    await original.manager.disconnectAll();
    await servers.pop()!.close();
    const impostor = await serve([keyB], first.port);

    const error = await client(store, impostor.port)
      .connect()
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(SshHostKeyChangedError);
    expect(error).toMatchObject({
      kind: 'host-key',
      change: {
        role: 'destination',
        trusted: { fingerprint: fingerprintOf(keyA) },
        presented: { fingerprint: fingerprintOf(keyB) },
      },
    });
    expect(impostor.connections).toBe(1);
    expect(impostor.authAttempts).toEqual([]);
    expect((await store.get(address))?.fingerprint).toBe(fingerprintOf(keyA));

    await store.forget(address);
    await client(store, impostor.port).connect();
    expect((await store.get(address))?.fingerprint).toBe(fingerprintOf(keyB));
  });

  it('keeps trusting a host that adds a second key type', async () => {
    const first = await serve([ecdsaKey]);
    const store = new MemoryHostKeyStore();
    const original = client(store, first.port);
    await original.connect();
    await original.manager.disconnectAll();
    await servers.pop()!.close();
    await serve([keyA, ecdsaKey], first.port);

    await expect(client(store, first.port).connect()).resolves.toBeDefined();
  });

  it('refuses a known host that only offers another key type', async () => {
    const first = await serve([ecdsaKey]);
    const store = new MemoryHostKeyStore();
    const original = client(store, first.port);
    await original.connect();
    await original.manager.disconnectAll();
    await servers.pop()!.close();
    const impostor = await serve([keyA], first.port);

    await expect(client(store, first.port).connect()).rejects.toMatchObject({ kind: 'host-key' });
    expect(impostor.authAttempts).toEqual([]);
  });

  it('refuses to connect when trusted keys cannot be read', async () => {
    const server = await serve([keyA]);
    const store = new MemoryHostKeyStore();
    vi.spyOn(store, 'get').mockRejectedValue(new Error('database is locked'));

    await expect(client(store, server.port).connect()).rejects.toThrow(
      'Could not read the trusted SSH host key'
    );
    expect(server.authAttempts).toEqual([]);
  });

  it('does not hand out a connection whose new key could not be saved', async () => {
    const server = await serve([keyA]);
    const store = new MemoryHostKeyStore();
    vi.spyOn(store, 'remember').mockRejectedValue(new Error('disk full'));
    const { manager, connect } = client(store, server.port);

    await expect(connect()).rejects.toThrow('Could not save the SSH host key');
    expect(manager.isConnected('machine')).toBe(false);
  });
});
