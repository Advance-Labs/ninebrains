import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import ssh2 from 'ssh2';

export type SshTestServer = {
  port: number;
  /** Every authentication method the client attempted, `none` included. */
  authAttempts: string[];
  connections: number;
  close(): Promise<void>;
};

export function generateHostKey(type: 'ed25519' | 'ecdsa' = 'ed25519'): string {
  return type === 'ed25519'
    ? generateEd25519Key()
    : ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 }).private;
}

/**
 * An unencrypted OpenSSH private key. Not from ssh2: its generator strips leading zero bytes from
 * the public key, so about 1 in 256 of its ed25519 keys is "Malformed OpenSSH private key".
 */
function generateEd25519Key(): string {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.from(jwk.x!, 'base64url');
  const seed = Buffer.from(jwk.d!, 'base64url');
  const uint32 = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value);
    return buffer;
  };
  const field = (value: Buffer | string) => {
    const bytes = Buffer.from(value);
    return Buffer.concat([uint32(bytes.length), bytes]);
  };
  const publicFields = Buffer.concat([field('ssh-ed25519'), field(publicKey)]);
  const check = randomBytes(4);
  const secret = Buffer.concat([
    check,
    check,
    publicFields,
    field(Buffer.concat([seed, publicKey])),
    field(''),
  ]);
  const padding = Buffer.from([1, 2, 3, 4, 5, 6, 7]).subarray(0, -secret.length & 7);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    field('none'),
    field('none'),
    field(''),
    uint32(1),
    field(publicFields),
    field(Buffer.concat([secret, padding])),
  ]).toString('base64');
  const lines = body.match(/.{1,70}/g)!.join('\n');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/** A real in-process SSH server on loopback. It can also forward, so it works as a jump host. */
export async function startSshTestServer(
  hostKeys: string[],
  options: { port?: number; allowNone?: boolean } = {}
): Promise<SshTestServer> {
  const authAttempts: string[] = [];
  const clients = new Set<{ end(): void }>();
  const server = new ssh2.Server({ hostKeys }, (client) => {
    state.connections += 1;
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', (context) => {
      authAttempts.push(context.method);
      const accepted =
        (options.allowNone && context.method === 'none') ||
        (context.method === 'password' && context.password === 'secret');
      if (accepted) context.accept();
      else context.reject(['password']);
    });
    client.on('tcpip', (accept, reject, info) => {
      const upstream = connect(info.destPort, info.destIP);
      upstream.once('error', () => reject());
      upstream.once('connect', () => {
        const channel = accept();
        channel.on('error', () => {});
        upstream.on('error', () => {});
        channel.pipe(upstream).pipe(channel);
      });
    });
  });
  server.listen(options.port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const state: SshTestServer = {
    port: address.port,
    authAttempts,
    connections: 0,
    async close() {
      for (const client of clients) client.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return state;
}
