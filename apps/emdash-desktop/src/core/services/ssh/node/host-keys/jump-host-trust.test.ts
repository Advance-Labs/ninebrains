import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ResolvedSshConfig } from '../config/resolve-ssh-config';
import { SshConnectionManager } from '../lifecycle/ssh-connection-manager';
import { MemoryHostKeyStore } from '../testing/memory-host-key-store';
import {
  generateHostKey,
  startSshTestServer,
  type SshTestServer,
} from '../testing/ssh-test-server';
import { spawnProxyJump } from '../transport/transports';
import { HostKeyTrust } from './host-key-trust';
import { JumpHostTrust } from './jump-host-trust';

function publicKeyLine(name: string, privateKey: string): string {
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  return `${name} ${parsed.type} ${parsed.getPublicSSH().toString('base64')}\n`;
}

function resolved(overrides: Partial<ResolvedSshConfig> = {}): ResolvedSshConfig {
  return {
    hostname: '127.0.0.1',
    user: 'alice',
    port: 22,
    identityFile: [],
    identityAgentDisabled: false,
    identitiesOnly: false,
    forwardAgent: false,
    ...overrides,
  };
}

let root: string;
beforeEach(async () => {
  // The space matters: macOS keeps app data in "Application Support".
  root = await mkdtemp(join(tmpdir(), 'nb jump trust '));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('JumpHostTrust config', () => {
  function trust(
    configs: Record<string, ResolvedSshConfig>,
    userKnownHosts: string[] = []
  ): JumpHostTrust {
    return new JumpHostTrust({
      stateDir: root,
      userKnownHosts,
      includeConfigs: [],
      resolveSshConfig: async (alias) => {
        const config = configs[alias];
        if (!config) throw new Error('unknown alias');
        return config;
      },
    });
  }
  const read = async (subject: JumpHostTrust, spec: string) =>
    await readFile(join(root, (await subject.prepare(spec)).file), 'utf8');

  it('records unknown hops and pins known ones, nested hops included', async () => {
    const hashedName = '[outer.test]:2222';
    const salt = randomBytes(20);
    const hash = createHmac('sha1', salt).update(hashedName).digest('base64');
    const userFile = join(root, 'user_known_hosts');
    await writeFile(
      userFile,
      publicKeyLine(`|1|${salt.toString('base64')}|${hash}`, generateHostKey())
    );
    const config = await read(
      trust(
        {
          inner: resolved({ hostname: 'inner.test', proxyJump: 'outer' }),
          outer: resolved({ hostname: 'outer.test', port: 2222 }),
        },
        [userFile]
      ),
      'inner'
    );

    expect(config).toContain('Host outer\n  StrictHostKeyChecking yes');
    expect(config).toContain('Host *\n  StrictHostKeyChecking accept-new');
  });

  it('keeps an explicit StrictHostKeyChecking yes from the user', async () => {
    const config = await read(
      trust({ bastion: resolved({ strictHostKeyChecking: true }) }),
      'bastion'
    );
    expect(config).toContain('Host bastion\n  StrictHostKeyChecking yes');
  });

  it('rejects unsafe ProxyJump values', async () => {
    await expect(trust({}).prepare('-oProxyCommand=evil')).rejects.toThrow('Invalid ProxyJump');
  });
});

const hasSsh = spawnSync('ssh', ['-V']).error === undefined;

describe.skipIf(!hasSsh)('ProxyJump through real OpenSSH', () => {
  const servers: SshTestServer[] = [];
  const managers: SshConnectionManager[] = [];
  let store: MemoryHostKeyStore;
  let trust: JumpHostTrust;

  beforeEach(() => {
    store = new MemoryHostKeyStore();
    trust = new JumpHostTrust({
      stateDir: root,
      userKnownHosts: [],
      includeConfigs: [],
      resolveSshConfig: async (alias) => resolved({ hostname: alias }),
    });
  });
  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.disconnectAll();
    for (const server of servers.splice(0)) await server.close();
  });

  async function serve(key: string, options: { port?: number; allowNone?: boolean } = {}) {
    const server = await startSshTestServer([key], options);
    servers.push(server);
    return server;
  }
  async function connect(jumpSpec: string, port: number) {
    const manager = new SshConnectionManager({ hostKeys: new HostKeyTrust(store) });
    managers.push(manager);
    await manager.createConnection('machine', async () => {
      const transport = spawnProxyJump(jumpSpec, '127.0.0.1', port, await trust.prepare(jumpSpec));
      return {
        config: {
          host: '127.0.0.1',
          port,
          username: 'alice',
          password: 'secret',
          sock: transport.sock,
          readyTimeout: 15_000,
        },
        cleanup: transport.cleanup,
        debugLogs: transport.debugLogs,
      };
    });
    await manager.disconnectAll();
  }
  async function replace(server: SshTestServer, key: string) {
    servers.splice(servers.indexOf(server), 1);
    await server.close();
    return await serve(key, { port: server.port, allowNone: true });
  }

  it('remembers each hop, then refuses a changed one until it is forgotten', async () => {
    const destination = await serve(generateHostKey());
    const outer = await serve(generateHostKey(), { allowNone: true });
    const inner = await serve(generateHostKey(), { allowNone: true });
    const spec = `alice@127.0.0.1:${outer.port},alice@127.0.0.1:${inner.port}`;

    await connect(spec, destination.port);

    const hops = await trust.describe(spec);
    expect(hops.map(({ role, port }) => ({ role, port }))).toEqual([
      { role: 'jump', port: outer.port },
      { role: 'jump', port: inner.port },
    ]);
    for (const hop of hops) expect(hop.trusted?.fingerprint).toMatch(/^SHA256:/);
    await connect(spec, destination.port);

    // A different key type is the case `accept-new` would wave through.
    for (const [hop, key] of [
      [outer, generateHostKey('ecdsa')],
      [inner, generateHostKey()],
    ] as const) {
      const before = destination.connections;
      const impostor = await replace(hop, key);
      await expect(connect(spec, destination.port)).rejects.toMatchObject({ kind: 'host-key' });
      expect(impostor.authAttempts).toEqual([]);
      expect(destination.connections).toBe(before);

      await trust.forget('127.0.0.1', hop.port);
      await connect(spec, destination.port);
    }
  }, 60_000);
});
