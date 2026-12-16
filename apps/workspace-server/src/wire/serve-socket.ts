import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { WireHealth } from '@emdash/core/workspace-server';
import type { Controller, WireTransport } from '@emdash/wire/rpc';
import { createWireSessionHub, streamTransport } from '@emdash/wire/rpc';
import { DEFAULT_WORKSPACE_SERVER_SOCKET_PATH } from '../daemon/paths';

export type SocketServeOptions = {
  socketPath?: string;
};

export type SocketServeHandle = {
  socketPath: string;
  dispose(): Promise<void>;
};

export async function serveSocket(
  controller: Controller,
  options: SocketServeOptions = {}
): Promise<SocketServeHandle> {
  const socketPath = options.socketPath ?? DEFAULT_WORKSPACE_SERVER_SOCKET_PATH;
  const server = createServer();
  const sockets = new Set<Socket>();
  const hub = createWireSessionHub(withConnectedClients(controller, () => sockets.size));

  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  await unlinkStaleSocket(socketPath);

  server.on('connection', (socket) => {
    socket.on('error', () => {
      // The wire transport observes close/end; individual socket errors do not
      // need to crash the daemon.
    });
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    hub.open(randomUUID(), socketTransport(socket));
  });

  await listen(server, socketPath);

  return {
    socketPath,
    async dispose() {
      await hub.dispose();
      await closeServer(server);
      await unlink(socketPath).catch(() => {});
    },
  };
}

/** Adds the number of open sockets to `health`. Stdio has no such count, so it lives here. */
function withConnectedClients(controller: Controller, count: () => number): Controller {
  return {
    async call(path, input, meta) {
      const output = await controller.call(path, input, meta);
      if (path !== 'health') return output;
      return { ...(output as WireHealth), connectedClients: count() } satisfies WireHealth;
    },
    resolveLive: (topic) => controller.resolveLive(topic),
    acquireLive: (topic) => controller.acquireLive(topic),
    dispose: async () => {
      await controller.dispose?.();
    },
  };
}

async function unlinkStaleSocket(socketPath: string): Promise<void> {
  if (!existsSync(socketPath)) return;
  const live = await canConnect(socketPath);
  if (live) {
    throw new Error(`Workspace server socket is already in use: ${socketPath}`);
  }
  await unlink(socketPath);
}

function canConnect(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function socketTransport(socket: Socket): WireTransport {
  const transport = streamTransport(socket, socket);
  return {
    ...transport,
    close() {
      transport.close?.();
      socket.destroy();
    },
  };
}
