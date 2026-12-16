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
    ? ssh2.utils.generateKeyPairSync('ed25519').private
    : ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 }).private;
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
