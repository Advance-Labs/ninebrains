import { createConnection } from 'node:net';
import { client, connect, streamTransport, type WireTransport } from '@emdash/wire/rpc';

export { client, connect };

export function socketTransportForPath(path: string): Promise<WireTransport> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('error', reject);
    socket.once('connect', () => {
      const transport = streamTransport(socket, socket);
      resolve({ ...transport, close: () => void socket.destroy() });
    });
  });
}
