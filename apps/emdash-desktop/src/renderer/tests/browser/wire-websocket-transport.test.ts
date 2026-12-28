// Ninebrains: Wire over Chromium's native WebSocket. The server is the browser project's global setup.
import {
  client,
  connect,
  defineContract,
  openWebSocketTransport,
  procedure,
  WEBSOCKET_MAX_MESSAGE_BYTES,
} from '@emdash/wire/rpc';
import { describe, expect, inject, it } from 'vitest';
import { z } from 'zod';

declare module 'vitest' {
  interface ProvidedContext {
    wireWebSocketUrl: string;
  }
}

const contract = defineContract({
  echo: procedure({ input: z.string(), output: z.string() }),
  repeat: procedure({ input: z.number(), output: z.string() }),
});

describe('websocketTransport in a browser', () => {
  it('calls, refuses a result over the cap and closes cleanly', async () => {
    const socket = new WebSocket(inject('wireWebSocketUrl'));
    const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener('close', resolve));
    const transport = await openWebSocketTransport(socket);
    const api = client(contract, connect(transport));

    await expect(api.echo('héllo')).resolves.toBe('héllo');
    await expect(api.repeat(WEBSOCKET_MAX_MESSAGE_BYTES)).rejects.toMatchObject({
      code: 'SERIALIZATION',
    });
    await expect(api.echo('still here')).resolves.toBe('still here');

    transport.close?.();
    await expect(closed).resolves.toMatchObject({ code: 1000, wasClean: true });
  });
});
