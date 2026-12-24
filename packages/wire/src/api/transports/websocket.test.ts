import { describe, expect, it, vi } from 'vitest';
import { connect } from '../connect';
import type { WireMessage } from '../protocol';
import { reconnectingTransport } from './reconnecting';
import {
  openWebSocketTransport,
  WEBSOCKET_MAX_MESSAGE_BYTES,
  WEBSOCKET_TOO_BIG_CLOSE_CODE,
  websocketTransport,
} from './websocket';

// Real sockets are covered in the workspace server (Node) and the desktop browser project.
class FakeSocket {
  binaryType = 'blob';
  readyState = 1;
  readonly sent: Uint8Array[] = [];
  readonly closes: (number | undefined)[] = [];
  private readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>();

  addEventListener(type: string, cb: (event: { data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closes.push(code);
    this.readyState = 2;
  }
  emit(type: string, data?: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb({ data });
  }
}

const big: WireMessage = {
  kind: 'call',
  id: '1',
  path: 'p',
  input: 'x'.repeat(WEBSOCKET_MAX_MESSAGE_BYTES),
};

describe('websocketTransport', () => {
  it('carries JSON and binary frames and ignores text messages', () => {
    const sender = new FakeSocket();
    const receiver = new FakeSocket();
    const out = websocketTransport(sender);
    const messages: WireMessage[] = [];
    websocketTransport(receiver).onMessage((message) => messages.push(message));
    expect(receiver.binaryType).toBe('arraybuffer');

    const chunk: WireMessage = {
      kind: 'blob-chunk',
      channel: 'c',
      seq: 0,
      data: new Uint8Array([0, 255, 128]),
    };
    out.post({ kind: 'cancel', id: 'a' });
    out.post(chunk);
    receiver.emit('message', '{"type":"challenge"}');
    for (const frame of sender.sent) receiver.emit('message', new Uint8Array(frame).buffer);

    expect(messages).toEqual([{ kind: 'cancel', id: 'a' }, chunk]);
    expect(receiver.closes).toEqual([]);
  });

  it('refuses to send a message over the cap and leaves the socket open', () => {
    const socket = new FakeSocket();
    const transport = websocketTransport(socket);

    expect(() => transport.post(big)).toThrowError(
      expect.objectContaining({ code: 'SERIALIZATION' })
    );
    expect(socket.sent).toEqual([]);
    expect(socket.closes).toEqual([]);
  });

  it.each([
    [
      'a message over the cap',
      new ArrayBuffer(WEBSOCKET_MAX_MESSAGE_BYTES + 1),
      WEBSOCKET_TOO_BIG_CLOSE_CODE,
    ],
    ['a declared frame over the cap', new Uint8Array([0, 0xff, 0, 0, 0]).buffer, 1000],
    ['an unknown frame type', new Uint8Array([9, 0, 0, 0, 0]).buffer, 1000],
  ])('closes the socket on %s', (_name, data, code) => {
    const socket = new FakeSocket();
    const transport = websocketTransport(socket);
    const disconnected = vi.fn();
    transport.onDisconnect(disconnected);

    socket.emit('message', data);
    socket.emit('close');

    expect(socket.closes[0]).toBe(code);
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('closes normally and refuses to post on a closed transport', () => {
    const socket = new FakeSocket();
    const transport = websocketTransport(socket);
    transport.close?.();
    expect(socket.closes[0]).toBe(1000);
    expect(() => transport.post({ kind: 'cancel', id: 'a' })).toThrow();
  });

  it('resolves once the socket opens and rejects when it closes first', async () => {
    const opening = Object.assign(new FakeSocket(), { readyState: 0 });
    const opened = openWebSocketTransport(opening);
    opening.readyState = 1;
    opening.emit('open');
    await expect(opened).resolves.toBeDefined();

    const failing = Object.assign(new FakeSocket(), { readyState: 0 });
    const failed = openWebSocketTransport(failing);
    failing.emit('close');
    await expect(failed).rejects.toMatchObject({ code: 'DISCONNECTED' });

    const closed = Object.assign(new FakeSocket(), { readyState: 3 });
    await expect(openWebSocketTransport(closed)).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });

  it('keeps a reconnecting link up when one message is too big to send', async () => {
    const socket = new FakeSocket();
    const connectOnce = vi.fn(async () => websocketTransport(socket));
    const transport = reconnectingTransport(connectOnce);
    await transport.ready();

    expect(() => transport.post(big)).toThrow();
    transport.post({ kind: 'cancel', id: 'a' });

    expect(connectOnce).toHaveBeenCalledTimes(1);
    expect(socket.sent).toHaveLength(1);
    transport.close();
  });

  it.each([
    ['posted on a live link', true],
    ['held until the link is up', false],
  ])('rejects only the oversized call of a connection, %s', async (_name, waitForLink) => {
    const socket = new FakeSocket();
    const peer = new FakeSocket();
    const reply = websocketTransport(peer);
    const transport = reconnectingTransport(async () => websocketTransport(socket));
    if (waitForLink) await transport.ready();
    const connection = connect(transport, { callTimeoutMs: 1000 });

    const oversized = connection.call('p', 'x'.repeat(WEBSOCKET_MAX_MESSAGE_BYTES));
    const rejected = expect(oversized).rejects.toMatchObject({
      code: 'SERIALIZATION',
      delivery: 'not-sent',
    });
    const next = connection.call('p', 'small');
    await rejected;

    expect(socket.sent).toHaveLength(1);
    const sent: WireMessage[] = [];
    const decoder = new FakeSocket();
    websocketTransport(decoder).onMessage((message) => sent.push(message));
    decoder.emit('message', new Uint8Array(socket.sent[0]).buffer);
    reply.post({ kind: 'result', id: (sent[0] as { id: string }).id, ok: true, value: 'ok' });
    socket.emit('message', new Uint8Array(peer.sent[0]).buffer);

    await expect(next).resolves.toBe('ok');
    connection.dispose();
    transport.close();
  });
});
