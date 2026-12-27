/** Test support: the gateway over in-memory sockets, and a secret store in memory. */
import { acceptFactoryConnection, type FactoryRuntime } from '@emdash/core/runtimes/factory/api';
import type { Secret } from '@emdash/shared';
import type { WebSocketLike, WireMessage } from '@emdash/wire/rpc';
import { websocketTransport } from '@emdash/wire/rpc';
import type { FactorySecretSink } from '@core/features/machines/node/factory-identity/identity';

export function memorySink() {
  const rows = new Map<string, string>();
  const sink: FactorySecretSink = {
    getSecret: async (key) => (rows.has(key) ? { expose: () => rows.get(key)! } : null),
    setSecret: async (key, value: Secret<string>) => void rows.set(key, value.expose()),
    deleteSecret: async (key) => void rows.delete(key),
  };
  return { rows, sink };
}

type Listener = (event: { data: unknown }) => void;

/** Two ends of one WebSocket, in memory. Text and binary keep their types, as on the network. */
export function socketPair() {
  const end = () => {
    const listeners: Record<string, Listener[]> = {};
    const emit = (type: string, data?: unknown) =>
      queueMicrotask(() => listeners[type]?.forEach((listener) => listener({ data })));
    const socket = {
      binaryType: 'arraybuffer',
      readyState: 1,
      peer: undefined as unknown as { emit: typeof emit; socket: { readyState: number } },
      send(data: Uint8Array | string) {
        const copy = typeof data === 'string' ? data : new Uint8Array(data).buffer;
        socket.peer.emit('message', copy);
      },
      close() {
        if (socket.readyState !== 1) return;
        socket.readyState = 3;
        socket.peer.socket.readyState = 3;
        emit('close');
        socket.peer.emit('close');
      },
      addEventListener: (type: string, cb: Listener) => void (listeners[type] ??= []).push(cb),
    };
    return { emit, socket };
  };
  const [left, right] = [end(), end()];
  left.socket.peer = right;
  right.socket.peer = left;
  return [left.socket, right.socket] as unknown as [
    WebSocketLike,
    WebSocketLike & { send(data: Uint8Array | string): void },
  ];
}

/** The gateway: the challenge goes out as text, everything after it as wire frames. */
export function acceptSocket(
  runtime: FactoryRuntime,
  socket: ReturnType<typeof socketPair>[1],
  edit: (challenge: Record<string, unknown>) => unknown = (challenge) => challenge
) {
  const transport = websocketTransport(socket);
  acceptFactoryConnection(
    {
      ...transport,
      post: (message: WireMessage) =>
        'type' in message
          ? socket.send(JSON.stringify(edit(message as unknown as Record<string, unknown>)))
          : transport.post(message),
    },
    runtime
  );
}
