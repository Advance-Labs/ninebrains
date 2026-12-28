import type { WebSocketLike } from '@emdash/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { openGateway } from './host';

class FakeSocket extends EventTarget {
  binaryType = '';
  readyState = 0;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  });
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  say(data: string) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

const challenge = { type: 'challenge', connNonce: 'n', serverTime: 1, apiVersion: '1.0' };
const opening = (timeoutMs?: number) => {
  const socket = new FakeSocket();
  const connect = vi.fn(() => socket as unknown as WebSocketLike);
  return { socket, connect, link: openGateway('wss://h.test/wire', { connect, timeoutMs })() };
};

describe('openGateway', () => {
  it('resolves with the challenge the server speaks first', async () => {
    const { socket, connect, link } = opening();
    socket.open();
    socket.say(JSON.stringify(challenge));
    expect((await link).challenge).toEqual(challenge);
    expect(connect).toHaveBeenCalledWith('wss://h.test/wire');
  });

  it('fails when the socket closes first', async () => {
    const { socket, link } = opening();
    socket.close();
    await expect(link).rejects.toThrow();
  });

  it.each(['not json', '{"type":"other"}'])('closes on %s', async (data) => {
    const { socket, link } = opening();
    socket.open();
    socket.say(data);
    await expect(link).rejects.toThrow();
    expect(socket.close).toHaveBeenCalled();
  });

  it('gives up on a host that never answers', async () => {
    const { socket, link } = opening(10);
    await expect(link).rejects.toThrow();
    expect(socket.close).toHaveBeenCalled();
  });
});
