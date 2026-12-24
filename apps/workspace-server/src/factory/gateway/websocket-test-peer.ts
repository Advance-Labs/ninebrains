/**
 * Test only: global setup for the desktop's browser Vitest project. It runs the gateway's WebSocket
 * server in Node so the Wire transport is exercised against Chromium's own `WebSocket`. It lives
 * here so `ws` and its types stay out of the desktop's programs.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createController,
  defineContract,
  procedure,
  serve,
  websocketTransport,
} from '@emdash/wire/rpc';
import type { TestProject } from 'vitest/node';
import { z } from 'zod';
import { createGatewaySockets } from './websocket';

declare module 'vitest' {
  interface ProvidedContext {
    wireWebSocketUrl: string;
  }
}

const contract = defineContract({
  echo: procedure({ input: z.string(), output: z.string() }),
  repeat: procedure({ input: z.number(), output: z.string() }),
});

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const controller = createController(contract, {
    echo: (value) => value,
    repeat: (length) => 'x'.repeat(length),
  });
  const sockets = createGatewaySockets();
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    sockets.upgrade(request, socket, head, (ws) => serve(websocketTransport(ws), controller));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  project.provide('wireWebSocketUrl', `ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return async () => {
    await sockets.dispose();
    server.close();
  };
}
