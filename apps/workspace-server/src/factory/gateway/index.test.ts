import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalJson,
  createInMemoryFactoryRuntime,
  factoryContract,
  sha256Hex,
  toBase64Url,
  type ChallengeFrame,
  type FactoryRuntime,
} from '@emdash/core/runtimes/factory/api';
import { ManualClock } from '@emdash/shared/testing';
import { client, connect, websocketTransport, type WireMessage } from '@emdash/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { GATEWAY_CSP, parseListen, startGateway } from '.';

const HOST = 'nb.example.ts.net';
const ORIGIN = `https://${HOST}`;

let dir: string;
let socketPath: string;
let clock: ManualClock;
let runtime: FactoryRuntime;
let log: string[];
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nbg-'));
  socketPath = join(dir, 'run', 'gateway.sock');
  clock = new ManualClock(1_000);
  runtime = createInMemoryFactoryRuntime({ clock });
  log = [];
  cleanups.push(() => runtime.dispose());
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function start(extra: Record<string, string> = {}) {
  const gateway = await startGateway(
    runtime,
    { stateDir: dir, gatewayListen: socketPath, gatewayHost: HOST, ...extra },
    (line) => log.push(line)
  );
  cleanups.push(() => gateway.dispose());
  return gateway;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

function http(
  path: string,
  { method = 'GET', headers = {}, body = '' } = {} as {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path, method, headers: { host: HOST, ...headers } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function dial(headers: Record<string, string> = {}, path = '/wire') {
  const socket = new WebSocket(`ws+unix://${socketPath}:${path}`, {
    headers: { host: HOST, origin: ORIGIN, ...headers },
  });
  const transport = websocketTransport(socket);
  const frames: WireMessage[] = [];
  transport.onMessage((message) => frames.push(message));
  let greeting: ChallengeFrame | undefined;
  socket.on('message', (data, isBinary) => {
    if (!isBinary) greeting = JSON.parse(String(data)) as ChallengeFrame;
  });
  let refused: number | undefined;
  const closed = new Promise<void>((resolve) => {
    socket.on('close', () => resolve());
    socket.on('unexpected-response', (_req, res) => {
      refused = res.statusCode;
      socket.terminate();
      resolve();
    });
  });
  cleanups.push(() => socket.terminate());
  const challenge = async () => {
    await vi.waitFor(() => expect(greeting).toBeDefined());
    return greeting!;
  };
  return {
    socket,
    transport,
    frames,
    closed,
    challenge,
    refused: () => refused,
    api: () => client(factoryContract, connect(transport)),
  };
}

async function pairPhone() {
  runtime.devices.createPairing(await sha256Hex('code'));
  const registered = await runtime.devices.register({
    codeHash: await sha256Hex('code'),
    attestation: { attestationObject: 'x', clientDataJSON: 'c' },
    mac: 'm',
    label: 'iPhone',
  });
  if (!registered.success) throw new Error('register');
  return registered.data;
}

async function phoneSession() {
  const phone = await pairPhone();
  runtime.devices.activate(phone.deviceId);
  const connection = dial();
  await connection.challenge();
  const api = connection.api();
  const hello = await api.auth.hello({ role: 'phone', deviceToken: phone.token });
  expect(hello).toMatchObject({ success: true, data: { role: 'phone' } });
  return { ...phone, connection };
}

async function raw(connection: ReturnType<typeof dial>, path: string) {
  connection.transport.post({ kind: 'call', id: path, path, input: {} });
  await vi.waitFor(() =>
    expect(connection.frames.some((f) => f.kind === 'result' && f.id === path)).toBe(true)
  );
  return connection.frames.find((f) => f.kind === 'result' && f.id === path);
}

describe('gateway configuration', () => {
  it('opens no listener unless configured', async () => {
    const gateway = await startGateway(runtime, { stateDir: dir, gatewayHost: HOST }, (line) =>
      log.push(line)
    );
    await gateway.dispose();
    expect(await exists(socketPath)).toBe(false);
    expect(log).toEqual([]);
  });

  it('refuses a listener without a host name', async () => {
    await expect(
      startGateway(runtime, { stateDir: dir, gatewayListen: socketPath })
    ).rejects.toThrow(/gateway host/);
    expect(await exists(socketPath)).toBe(false);
  });

  it('takes a socket path or a privileged loopback port, nothing dev could squat', () => {
    expect(parseListen('/run/x/gateway.sock')).toEqual({ path: '/run/x/gateway.sock' });
    expect(parseListen('127.0.0.1:844')).toEqual({ host: '127.0.0.1', port: 844 });
    for (const bad of ['0.0.0.0:844', '127.0.0.1:8440', '844', 'gateway.sock', 'localhost:844']) {
      expect(() => parseListen(bad)).toThrow(/gateway listen/);
    }
  });

  it('serves a 0600 socket in a 0700 dir and prints the serve line', async () => {
    await start();
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'run'))).mode & 0o777).toBe(0o700);
    expect(log.join('')).toContain(`tailscale serve --bg --https=443 unix:${socketPath}`);
  });
});

describe('gateway static files', () => {
  async function app() {
    const dist = join(dir, 'dist');
    await mkdir(join(dist, 'assets'), { recursive: true });
    await writeFile(join(dist, 'index.html'), '<!doctype html>app');
    await writeFile(join(dist, 'assets', 'app.js'), 'js');
    await writeFile(join(dist, 'sw.abc123.js'), 'sw');
    await writeFile(join(dir, 'secret'), 'secret');
    await symlink(join(dir, 'secret'), join(dist, 'leak'));
    await start({ mobileDistDir: dist });
  }

  it('serves the app with the exact CSP and nosniff', async () => {
    await app();
    for (const path of ['/', '/pair', '/assets/app.js', '/sw.abc123.js']) {
      const response = await http(path);
      expect(response.status).toBe(200);
      expect(response.headers['content-security-policy']).toBe(GATEWAY_CSP);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
    expect(GATEWAY_CSP).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
        "connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; " +
        "form-action 'none'; frame-ancestors 'none'"
    );
  });

  it('clears storage on an unknown service worker path', async () => {
    await app();
    for (const path of ['/sw.js', '/sw.def456.js', '/assets/sw.abc123.js']) {
      const response = await http(path);
      expect(response.status).toBe(404);
      expect(response.headers['clear-site-data']).toBe('"storage"');
    }
  });

  it('serves nothing else', async () => {
    await app();
    for (const path of ['/leak', '/../secret', '/%2e%2e/secret', '/health', '/wire']) {
      expect((await http(path)).status).toBe(404);
    }
    expect((await http('/', { method: 'POST', headers: { origin: ORIGIN } })).status).toBe(405);
  });

  it('refuses a wrong Host and a wrong Origin', async () => {
    await app();
    expect((await http('/', { headers: { host: 'evil.test' } })).status).toBe(403);
    expect((await http('/', { headers: { origin: 'https://evil.test' } })).status).toBe(403);
    expect((await http('/', { headers: { origin: ORIGIN } })).status).toBe(200);
  });
});

describe('gateway wire', () => {
  it('refuses a wrong Host, Origin, missing Origin, path or query on upgrade', async () => {
    await start();
    const attempts = [
      dial({ host: 'evil.test' }),
      dial({ origin: 'https://evil.test' }),
      dial({ origin: '' }),
      dial({}, '/other'),
      dial({}, '/wire?token=x'),
    ];
    for (const attempt of attempts) {
      await attempt.closed;
      expect(attempt.refused()).toBe(403);
    }
  });

  it('destroys a refused upgrade even when the client never ends its side', async () => {
    const gateway = await start();
    const socket = netConnect({ path: socketPath, allowHalfOpen: true });
    cleanups.push(() => socket.destroy());
    socket.on('error', () => {});
    let response = '';
    socket.on('data', (chunk) => (response += chunk));
    socket.write(
      'GET /wire HTTP/1.1\r\nHost: evil.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    );
    await new Promise((resolve) => socket.once('end', resolve));
    expect(response).toContain('403');
    await gateway.dispose();
  });

  it('closes a connection with no first frame in 5 s', async () => {
    await start();
    const connection = dial();
    await connection.challenge();
    await clock.advanceBy(5_000);
    await connection.closed;
  });

  async function unpaired(headers: Record<string, string> = {}) {
    const connection = dial(headers);
    await connection.challenge();
    connection.transport.post({
      kind: 'call',
      id: '0',
      path: 'auth.hello',
      input: { role: 'none' },
    });
    return connection;
  }

  it('closes an unpaired connection after 5 s, or after one register call', async () => {
    await start();
    const idle = await unpaired();
    await vi.waitFor(() => expect(idle.frames).toHaveLength(1));
    await clock.advanceBy(5_000);
    await idle.closed;

    const registering = await unpaired();
    await vi.waitFor(() => expect(registering.frames).toHaveLength(1));
    registering.transport.post({ kind: 'call', id: '1', path: 'devices.register', input: {} });
    await registering.closed;
    expect(registering.frames[1]).toMatchObject({ kind: 'result', id: '1' });
  });

  it('rate limits unpaired connections per IP', async () => {
    await start();
    let refused = 0;
    for (let i = 0; i < 8; i++) {
      const connection = await unpaired({ 'x-forwarded-for': '100.64.0.7' });
      await vi.waitFor(() =>
        expect(connection.frames.length > 0 || connection.socket.readyState === 3).toBe(true)
      );
      if (connection.frames.length === 0) refused++;
    }
    expect(refused).toBe(2);
  });

  it('survives a hello and a close frame in one write', async () => {
    await start();
    const connection = dial();
    await connection.challenge();
    const { _socket } = connection.socket as unknown as { _socket: Socket };
    _socket.cork();
    connection.transport.post({
      kind: 'call',
      id: '0',
      path: 'auth.hello',
      input: { role: 'none' },
    });
    connection.socket.close();
    _socket.uncork();
    await connection.closed;
    await dial().challenge();
  });

  it('refuses forged headers without a token, and unactivated or revoked tokens', async () => {
    await start();
    const inert = await pairPhone();
    for (const deviceToken of ['', 'guess', inert.token]) {
      const connection = dial();
      await connection.challenge();
      connection.transport.post({
        kind: 'call',
        id: '1',
        path: 'auth.hello',
        input: { role: 'phone', deviceToken },
      });
      await connection.closed;
    }
    runtime.devices.activate(inert.deviceId);
    runtime.devices.revoke(inert.deviceId);
    const connection = dial();
    await connection.challenge();
    connection.transport.post({
      kind: 'call',
      id: '1',
      path: 'auth.hello',
      input: { role: 'phone', deviceToken: inert.token },
    });
    await connection.closed;
  });

  it('refuses a desktop hello signed for another connection', async () => {
    await start();
    const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const { publicKey, privateKey } = keys as Exclude<typeof keys, { algorithm: unknown }>;
    const raw = await crypto.subtle.exportKey('raw', publicKey);
    const { id } = runtime.devices.authorizeDesktop(toBase64Url(new Uint8Array(raw)), 'Mac');
    const hello = async (connNonce: string) => {
      const data = new TextEncoder().encode(canonicalJson({ op: 'hello', connNonce, epoch: 'e' }));
      const signature = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, data);
      return {
        role: 'desktop' as const,
        deviceId: id,
        epoch: 'e',
        signature: toBase64Url(new Uint8Array(signature)),
      };
    };

    const first = dial();
    const { connNonce } = await first.challenge();
    await expect(first.api().auth.hello(await hello(connNonce))).resolves.toMatchObject({
      success: true,
      data: { role: 'desktop' },
    });
    const replay = dial();
    await replay.challenge();
    replay.transport.post({
      kind: 'call',
      id: '1',
      path: 'auth.hello',
      input: await hello(connNonce),
    });
    await replay.closed;
  });

  it('closes open sockets as soon as the device is revoked', async () => {
    await start();
    const { connection, deviceId } = await phoneSession();
    runtime.devices.revoke(deviceId);
    await connection.closed;
  });

  it('serves only the role allowlist, and no read without a UV session', async () => {
    await start();
    const { connection } = await phoneSession();
    for (const path of [
      'files.read',
      'terminals.write',
      'catalog.read',
      'escalations.publish',
      'devices.list',
      'digest.list',
      'monitor.status',
    ]) {
      const result = await raw(connection, path);
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).toContain(`forbidden: ${path}`);
    }
  });

  it('refuses a push subscription off the allowlist', async () => {
    await start();
    const { connection } = await phoneSession();
    const api = connection.api();
    for (const endpoint of ['http://127.0.0.1/x', 'https://evil.test/x']) {
      await expect(
        api.devices.setPushSubscription({ endpoint, p256dh: 'p', auth: 'a' })
      ).resolves.toMatchObject({ success: false, error: { type: 'endpoint_forbidden' } });
    }
  });

  it('rate limits connections per device', async () => {
    await start();
    const { token } = await phoneSession();
    let refused = 0;
    for (let i = 0; i < 20; i++) {
      const connection = dial({ 'x-forwarded-for': `100.64.0.${i}` });
      await connection.challenge();
      connection.transport.post({
        kind: 'call',
        id: '1',
        path: 'auth.hello',
        input: { role: 'phone', deviceToken: token },
      });
      await vi.waitFor(() =>
        expect(connection.frames.length > 0 || connection.socket.readyState === 3).toBe(true)
      );
      if (connection.frames.length === 0) refused++;
    }
    expect(refused).toBeGreaterThan(0);
  });

  it('rate limits upgrades per IP', async () => {
    await start();
    const statuses: (number | undefined)[] = [];
    for (let i = 0; i < 40; i++) {
      const connection = dial({ 'x-forwarded-for': '100.64.0.9' });
      await Promise.race([connection.challenge(), connection.closed]);
      statuses.push(connection.refused());
    }
    expect(statuses).toContain(429);
  });

  it('tells clients it is going away on dispose', async () => {
    const gateway = await start();
    const connection = dial();
    await connection.challenge();
    await gateway.dispose();
    await connection.closed;
    expect(await exists(socketPath)).toBe(false);
  });
});

describe('POST /push-ack', () => {
  const ack = (body: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
    http('/push-ack', { method: 'POST', headers, body: JSON.stringify(body) });

  it('records only the latest test push of the right device', async () => {
    await start();
    const { deviceId, token } = await pairPhone();
    runtime.devices.activate(deviceId);
    runtime.devices.noteTestPush!(deviceId, 'old');
    runtime.devices.noteTestPush!(deviceId, 'new');
    const acked = () => runtime.devices.get(deviceId)!.lastTestPushAckAt;

    expect((await ack({ deviceToken: 'wrong', ref: 'new' })).status).toBe(403);
    expect((await ack({ deviceToken: token, ref: 'old' })).status).toBe(403);
    expect((await ack({ deviceToken: token, ref: 'new' }, {})).status).toBe(403);
    expect((await ack({ deviceToken: token, ref: 'new', extra: 1 })).status).toBe(400);
    expect((await ack('x'.repeat(5_000))).status).toBe(413);
    expect(acked()).toBeNull();

    expect((await ack({ deviceToken: token, ref: 'new' })).status).toBe(204);
    expect(acked()).toBe(1_000);
  });

  it('is rate limited per device', async () => {
    await start();
    const { deviceId, token } = await pairPhone();
    runtime.devices.activate(deviceId);
    const statuses = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await ack({ deviceToken: token, ref: 'r' })).status);
    }
    expect(statuses).toContain(429);
  });
});
