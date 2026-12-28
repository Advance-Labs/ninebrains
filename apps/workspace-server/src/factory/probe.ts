import { createConnection } from 'node:net';
import { runWithTimeout } from '@emdash/shared/scheduling';
import { client, connect, streamTransport } from '@emdash/wire/rpc';
import { factoryStatusContract } from './main';

/** Asks a running factory for its status over its own socket (R4-25): root or `nbfactory` only. */
export async function probeFactory(socketPath: string, timeoutMs = 5_000) {
  const socket = createConnection(socketPath);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const wire = client(factoryStatusContract, connect(streamTransport(socket, socket)));
    return await runWithTimeout((signal) => wire.doctor(undefined, { signal }), { timeoutMs });
  } finally {
    socket.destroy();
  }
}

export type FactoryStatus = Awaited<ReturnType<typeof probeFactory>>;
