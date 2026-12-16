import { mkdtemp, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { catalogContract } from '@emdash/core/runtimes/catalog/api';
import {
  CatalogRuntime,
  createCatalogController,
  createInMemoryCatalogStore,
} from '@emdash/core/runtimes/catalog/node';
import { PROTOCOL_VERSION, workspaceWireContract } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { client as createClient, connect, streamTransport } from '@emdash/wire/rpc';
import { observe, remote, snapshot } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestWorkspaceWireController } from '../testing/controller';
import { serveSocket, type SocketServeHandle } from './serve-socket';
import { serveStdio } from './serve-stdio';

const handles: SocketServeHandle[] = [];
const disposers: Array<() => void> = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const handle of handles.splice(0)) await handle.dispose();
});

describe('serveSocket', () => {
  it('serves the wire handshake over a Unix socket', async () => {
    const handle = await serveTestSocket();
    const connection = await connectToSocket(handle.socketPath);

    const result = await connection.client.initialize(initializeInput());

    expect(result).toMatchObject({
      success: true,
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    connection.dispose();
  });

  it('serves multiple concurrent clients through one controller', async () => {
    const handle = await serveTestSocket();
    const first = await connectToSocket(handle.socketPath);
    const second = await connectToSocket(handle.socketPath);

    await expect(first.client.health(undefined)).resolves.toMatchObject({
      status: 'ok',
      protocolVersion: PROTOCOL_VERSION,
    });
    await expect(second.client.health(undefined)).resolves.toMatchObject({
      status: 'ok',
      protocolVersion: PROTOCOL_VERSION,
    });

    first.dispose();
    second.dispose();
  });

  it.skipIf(process.platform === 'win32')('counts open connections in health', async () => {
    const handle = await serveTestSocket();
    const first = await connectToSocket(handle.socketPath);
    await expect(first.client.health(undefined)).resolves.toMatchObject({ connectedClients: 1 });

    const second = await connectToSocket(handle.socketPath);
    await expect(second.client.health(undefined)).resolves.toMatchObject({ connectedClients: 2 });

    second.dispose();
    await vi.waitFor(async () =>
      expect(await first.client.health(undefined)).toMatchObject({ connectedClients: 1 })
    );
    first.dispose();
  });

  it.skipIf(process.platform === 'win32')(
    'shows one client the catalog change another made',
    async () => {
      const runtime = new CatalogRuntime({ store: createInMemoryCatalogStore() });
      const catalog = createTestWire(catalogContract, createCatalogController(runtime));
      const handle = await serveTestSocket({ catalog: catalog.client });
      const mac = await connectToSocket(handle.socketPath);
      const windows = await connectToSocket(handle.socketPath);
      const scope = createScope({ label: 'catalog-client' });
      const records = remote(workspaceWireContract.catalog.records, windows.client.catalog.records);

      try {
        const state = records(undefined).states.snapshot;
        observe(state, () => {}, { scope });
        await vi.waitFor(() => expect(snapshot(state).value?.projects).toEqual({}));
        await mac.client.catalog.createProject({
          id: 'p1',
          createdAt: 1,
          repositoryWorkspaceId: 'repo-1',
          name: 'Ninebrains',
        });
        await vi.waitFor(() =>
          expect(snapshot(state).value?.projects['p1']?.name).toBe('Ninebrains')
        );
      } finally {
        await scope.dispose();
        await records.dispose();
        mac.dispose();
        windows.dispose();
        await catalog.dispose();
        runtime.dispose();
      }
    }
  );

  it('replaces a stale socket file before listening', async () => {
    const socketPath = await tempSocketPath();
    await writeFile(socketPath, '');

    const handle = await serveSocket(createTestWorkspaceWireController(), { socketPath });
    handles.push(handle);
    const connection = await connectToSocket(handle.socketPath);

    await expect(connection.client.health(undefined)).resolves.toMatchObject({ status: 'ok' });
    connection.dispose();
  });

  it('unlinks the socket file on dispose', async () => {
    const handle = await serveTestSocket();
    const socketPath = handle.socketPath;

    await handle.dispose();
    handles.splice(handles.indexOf(handle), 1);

    await expect(connectToRawSocket(socketPath)).rejects.toThrow();
  });
});

describe('serveStdio', () => {
  it('serves the wire handshake over stdio streams', async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const disposeServer = serveStdio(createTestWorkspaceWireController(), {
      input: clientToServer,
      output: serverToClient,
    });
    disposers.push(disposeServer);

    const transport = streamTransport(serverToClient, clientToServer);
    disposers.push(() => transport.close?.());
    const wireClient = createClient(workspaceWireContract, connect(transport));

    const result = await wireClient.initialize(initializeInput());

    expect(result).toMatchObject({
      success: true,
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    expect(await wireClient.health(undefined)).not.toHaveProperty('connectedClients');
  });
});

async function serveTestSocket(
  runtimes: Parameters<typeof createTestWorkspaceWireController>[0] = {}
): Promise<SocketServeHandle> {
  const handle = await serveSocket(createTestWorkspaceWireController(runtimes), {
    socketPath: await tempSocketPath(),
  });
  handles.push(handle);
  return handle;
}

function initializeInput() {
  return {
    protocolVersion: PROTOCOL_VERSION,
    client: { id: 'test-client', appVersion: 'test' },
  };
}

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-workspace-wire-'));
  return join(dir, 'workspace.sock');
}

async function connectToSocket(socketPath: string) {
  const socket = await connectToRawSocket(socketPath);
  const transport = streamTransport(socket, socket);
  return {
    client: createClient(workspaceWireContract, connect(transport)),
    dispose() {
      transport.close?.();
      socket.destroy();
    },
  };
}

function connectToRawSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const cleanup = (): void => {
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };
    const onConnect = (): void => {
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error): void => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}
