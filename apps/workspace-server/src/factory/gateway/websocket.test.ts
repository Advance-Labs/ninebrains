import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  client,
  connect,
  createController,
  defineContract,
  openWebSocketTransport,
  procedure,
  reconnectingTransport,
  serve,
  WEBSOCKET_MAX_MESSAGE_BYTES,
  websocketTransport,
  type WireMessage,
  type WireTransport,
} from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient, type WebSocket as ServerSocket } from 'ws';
import { z } from 'zod';
import { createGatewaySockets, type GatewaySocketsOptions } from './websocket';

const contract = defineContract({
  echo: procedure({ input: z.string(), output: z.string() }),
  repeat: procedure({ input: z.number(), output: z.string() }),
});
const controller = createController(contract, {
  echo: (value) => value,
  repeat: (length) => 'x'.repeat(length),
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(options?: GatewaySocketsOptions) {
  const sockets = createGatewaySockets(options);
  const server = createServer();
  const peers: { socket: ServerSocket; transport: WireTransport; codes: number[] }[] = [];
  server.on('upgrade', (request, socket, head) => {
    sockets.upgrade(request, socket, head, (ws) => {
      const transport = websocketTransport(ws);
      const codes: number[] = [];
      ws.on('close', (code) => codes.push(code));
      serve(transport, controller);
      peers.push({ socket: ws, transport, codes });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await sockets.dispose();
    server.close();
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/wire`;
  return { url, peers, sockets };
}

// The client side is Node's own global WebSocket, the one the desktop uses.
async function dial(url: string) {
  const socket = new WebSocket(url);
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener('close', (event) => resolve(event.code))
  );
  const transport = await openWebSocketTransport(socket);
  cleanups.push(() => transport.close?.());
  return { socket, transport, closed, api: client(contract, connect(transport)) };
}

describe('gateway WebSockets', () => {
  it('serves calls, including large ones under the cap', async () => {
    const { url } = await start();
    const { api } = await dial(url);
    await expect(api.echo('héllo')).resolves.toBe('héllo');
    const large = 'y'.repeat(WEBSOCKET_MAX_MESSAGE_BYTES - 1024);
    await expect(api.echo(large)).resolves.toBe(large);
  });

  it('keeps binary chunks intact in both directions', async () => {
    const { url, peers } = await start();
    const { transport } = await dial(url);
    const data = new Uint8Array(256).map((_, index) => index);
    const chunk: WireMessage = { kind: 'blob-chunk', channel: 'c', seq: 1, data };
    const atClient: WireMessage[] = [];
    transport.onMessage((message) => atClient.push(message));
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    const atServer: WireMessage[] = [];
    peers[0]!.transport.onMessage((message) => atServer.push(message));

    transport.post(chunk);
    peers[0]!.transport.post(chunk);

    await vi.waitFor(() => {
      expect(atServer).toEqual([chunk]);
      expect(atClient).toEqual([chunk]);
    });
  });

  it('closes a peer that sends more than 1 MiB', async () => {
    const { url } = await start();
    const { socket, closed } = await dial(url);
    socket.send(new Uint8Array(WEBSOCKET_MAX_MESSAGE_BYTES + 1));
    await expect(closed).resolves.toBe(1009);
  });

  it('answers a result over the cap with an error and stays connected', async () => {
    const { url } = await start();
    const { api } = await dial(url);
    await expect(api.repeat(WEBSOCKET_MAX_MESSAGE_BYTES)).rejects.toMatchObject({
      code: 'SERIALIZATION',
    });
    await expect(api.echo('still here')).resolves.toBe('still here');
  });

  it('closes cleanly from the client', async () => {
    const { url, peers } = await start();
    const { transport, closed } = await dial(url);
    await vi.waitFor(() => expect(peers).toHaveLength(1));
    const disconnected = vi.fn();
    peers[0]!.transport.onDisconnect(disconnected);

    transport.close?.();

    await expect(closed).resolves.toBe(1000);
    await vi.waitFor(() => expect(peers[0]!.codes).toEqual([1000]));
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('tells clients it is going away when disposed', async () => {
    const { url, sockets } = await start();
    const { closed } = await dial(url);
    await sockets.dispose();
    await expect(closed).resolves.toBe(1001);
  });

  it('drops a peer that stops answering pings and keeps one that answers', async () => {
    const { url, peers } = await start({ pingIntervalMs: 50 });
    const { api } = await dial(url);
    const silent = new WsClient(url, { autoPong: false });
    silent.on('error', () => {});
    const silentClosed = new Promise<number>((resolve) => silent.on('close', resolve));

    await expect(silentClosed).resolves.toBe(1006);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(api.echo('alive')).resolves.toBe('alive');
    expect(peers).toHaveLength(2);
  });

  it('works under reconnectingTransport', async () => {
    const { url, peers } = await start();
    const transport = reconnectingTransport(() => openWebSocketTransport(new WebSocket(url)), {
      backoffMs: [10],
    });
    cleanups.push(() => transport.close());
    const api = client(contract, connect(transport));
    await transport.ready();
    await expect(api.echo('one')).resolves.toBe('one');

    const reconnected = new Promise<void>((resolve) => transport.onReconnect(resolve));
    peers[0]!.socket.terminate();
    await reconnected;

    await expect(api.echo('two')).resolves.toBe('two');
    expect(peers).toHaveLength(2);
  });
});
