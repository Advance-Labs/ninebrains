/**
 * Wire over a WebSocket, written against the native `WebSocket` shape only (browsers, Electron,
 * Node's global client), so this package takes no dependency. The `ws` server socket has the same
 * shape. One Wire frame per binary message; text messages are not Wire and are ignored, which lets
 * a server speak first (the factory gateway's challenge).
 *
 * The native API cannot send pings, so dead peers are found by the server (it pings, and a browser
 * or Node client answers on its own). A client that must notice a silent server calls something.
 */
import { WireError, type WireTransport } from '../protocol';
import { streamTransport } from './stream';

export const WEBSOCKET_MAX_MESSAGE_BYTES = 1024 * 1024;
/** Native `close()` accepts only 1000 and 3000-4999, so 1009 cannot be sent from here. */
export const WEBSOCKET_TOO_BIG_CLOSE_CODE = 4009;

const CONNECTING = 0;
const OPEN = 1;

export type WebSocketLike = {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(code?: number): void;
  addEventListener(type: 'message', cb: (event: { data: unknown }) => void): void;
  addEventListener(type: 'open' | 'close' | 'error', cb: () => void): void;
};

export function websocketTransport(socket: WebSocketLike): WireTransport {
  socket.binaryType = 'arraybuffer';
  // `ws` throws on an 'error' with no listener; 'close' always follows and is what matters.
  socket.addEventListener('error', () => {});

  const transport: WireTransport = streamTransport(
    {
      on(event: string, cb: (chunk: Uint8Array) => void) {
        if (event === 'close') socket.addEventListener('close', cb as () => void);
        if (event !== 'data') return;
        socket.addEventListener('message', ({ data }) => {
          if (!(data instanceof ArrayBuffer)) return;
          if (data.byteLength <= WEBSOCKET_MAX_MESSAGE_BYTES) return cb(new Uint8Array(data));
          socket.close(WEBSOCKET_TOO_BIG_CLOSE_CODE);
          transport.close?.();
        });
      },
    },
    {
      write(frame) {
        if (socket.readyState !== OPEN) throw new Error('WebSocket is not open');
        const bytes = frame as Uint8Array<ArrayBuffer>;
        if (bytes.byteLength > WEBSOCKET_MAX_MESSAGE_BYTES) {
          throw new WireError('SERIALIZATION', 'Message exceeds the 1 MiB WebSocket cap', {
            delivery: 'not-sent',
          });
        }
        socket.send(bytes);
      },
    },
    { maxFrameBytes: WEBSOCKET_MAX_MESSAGE_BYTES }
  );
  // A bad frame disconnects the stream; the socket must go with it.
  transport.onDisconnect(() => socket.close(1000));

  return {
    ...transport,
    close() {
      socket.close(1000);
      transport.close?.();
    },
  };
}

/**
 * Resolves with a transport once `socket` is open, for `reconnectingTransport`'s `connectOnce`.
 * Listeners are attached before it returns, so call it in the same tick as `new WebSocket(url)`.
 */
export function openWebSocketTransport(socket: WebSocketLike): Promise<WireTransport> {
  const transport = websocketTransport(socket);
  if (socket.readyState === OPEN) return Promise.resolve(transport);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new WireError('DISCONNECTED', 'WebSocket closed before it opened'));
    if (socket.readyState !== CONNECTING) return fail();
    socket.addEventListener('open', () => resolve(transport));
    socket.addEventListener('close', fail);
  });
}
