/**
 * The server half of the gateway's WebSocket transport (N-02). It takes upgrades that the caller has
 * already checked (Host, Origin, path: N-03's), caps messages at 1 MiB and drops peers that stop
 * answering pings. Wrap the socket in `websocketTransport` once it may speak Wire.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WEBSOCKET_MAX_MESSAGE_BYTES } from '@emdash/wire/rpc';
import { WebSocketServer, type WebSocket } from 'ws';

export type GatewaySocketsOptions = { pingIntervalMs?: number; closeGraceMs?: number };

export type GatewaySockets = {
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onOpen: (socket: WebSocket) => void
  ): void;
  /** Closes every socket as "going away", then kills the ones that do not answer. */
  dispose(): Promise<void>;
};

export function createGatewaySockets({
  pingIntervalMs = 30_000,
  closeGraceMs = 1_000,
}: GatewaySocketsOptions = {}): GatewaySockets {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: WEBSOCKET_MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  const answered = new WeakSet<WebSocket>();
  const pinger = setInterval(() => {
    for (const socket of server.clients) {
      if (answered.delete(socket)) socket.ping();
      else socket.terminate();
    }
  }, pingIntervalMs);
  pinger.unref();

  return {
    upgrade(request, socket, head, onOpen) {
      server.handleUpgrade(request, socket, head, (ws) => {
        // Before anything else: an oversize frame during authentication must not crash the process.
        ws.on('error', () => {});
        ws.on('pong', () => answered.add(ws));
        answered.add(ws);
        onOpen(ws);
      });
    },
    dispose() {
      clearInterval(pinger);
      for (const socket of server.clients) socket.close(1001);
      const kill = setTimeout(() => {
        for (const socket of server.clients) socket.terminate();
      }, closeGraceMs);
      return new Promise((resolve) =>
        server.close(() => {
          clearTimeout(kill);
          resolve();
        })
      );
    },
  };
}
