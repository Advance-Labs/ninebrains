import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEndpointStore } from './hook-endpoint-store';
import { TuiHookServer } from './hook-server';

describe('TuiHookServer with a saved endpoint', () => {
  let directory: string;
  let path: string;
  const servers: TuiHookServer[] = [];
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'hook-endpoint-'));
    path = join(directory, 'state', 'hooks.json');
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  function setup(logger = noopLogger) {
    const handler = vi.fn(async () => {});
    const server = new TuiHookServer(handler, logger, new HookEndpointStore(path));
    servers.push(server);
    return { server, handler };
  }

  it('still receives reports from an agent started before a restart', async () => {
    const first = setup();
    const endpoint = await first.server.ensureStarted();
    first.server.stop();

    const second = setup();
    expect(await second.server.ensureStarted()).toEqual(endpoint);
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/hook`, {
      method: 'POST',
      headers: {
        'x-emdash-token': endpoint.token,
        'x-emdash-pty-id': 'conversation-1',
        'x-emdash-event-type': 'stop',
      },
      body: '{}',
    });

    expect(response.status).toBe(200);
    expect(second.handler).toHaveBeenCalledOnce();
  });

  it('takes a new port and a new token when the port is in use, without logging a token', async () => {
    const first = setup();
    const endpoint = await first.server.ensureStarted();
    first.server.stop();
    const squatter = await listen(endpoint.port);
    const log = vi.fn();
    const logger = { ...noopLogger, debug: log, info: log, warn: log, error: log };
    try {
      const { server } = setup(logger);
      const replacement = await server.ensureStarted();

      expect(replacement.port).not.toBe(endpoint.port);
      expect(replacement.token).not.toBe(endpoint.token);
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(replacement);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).toContain(String(replacement.port));
      expect(logged).not.toContain(endpoint.token);
      expect(logged).not.toContain(replacement.token);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });

  it.each(['not json', '{"port":0,"token":"x"}', '{"port":80}'])(
    'replaces an unusable file: %s',
    async (content) => {
      const store = new HookEndpointStore(path);
      await store.save({ port: 1, token: '00000000-0000-4000-8000-000000000000' });
      await writeFile(path, content);
      const endpoint = await setup().server.ensureStarted();
      expect(await store.load()).toEqual(endpoint);
    }
  );

  it.skipIf(process.platform === 'win32')('keeps the file private', async () => {
    const first = setup();
    const endpoint = await first.server.ensureStarted();
    first.server.stop();
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    // Somebody else may have read the token, so it is not used again.
    await chmod(path, 0o644);
    const replacement = await setup().server.ensureStarted();
    expect(replacement.token).not.toBe(endpoint.token);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

function listen(port: number): Promise<Server> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
