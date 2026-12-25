/**
 * The phone and desktop gateway (contracts §3.6, SEC-50). One HTTP server: the PWA's static files,
 * `/wire` upgraded to a WebSocket behind the factory's role allowlist, and `POST /push-ack`.
 * Without `gatewayListen` nothing listens. Host and Origin checks stop browsers only; the device
 * token or desktop key is the control against every other client.
 */
import { chmod, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, relative, sep } from 'node:path';
import { acceptFactoryConnection, type FactoryRuntime } from '@emdash/core/runtimes/factory/api';
import type { Clock } from '@emdash/shared/scheduling';
import { websocketTransport } from '@emdash/wire/rpc';
import { z } from 'zod';
import type { FactoryConfig } from '../../config';
import { createGatewaySockets } from './websocket';

export const GATEWAY_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
  "manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'";

/** Per minute. */
const RATE = {
  requestsPerIp: 300,
  upgradesPerIp: 30,
  unpairedPerIp: 6,
  connectsPerDevice: 20,
  acksPerDevice: 6,
};
const PUSH_ACK_MAX_BYTES = 2048;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const pushAckSchema = z.object({ deviceToken: z.string(), ref: z.string() }).strict();

export type GatewayListen = { path: string } | { host: '127.0.0.1'; port: number };

/**
 * A Unix socket (A10, spike S0-b), or loopback on a privileged port that `dev` cannot bind, so it
 * cannot squat the gateway while the factory is down. Port 0 is for tests.
 */
export function parseListen(value: string): GatewayListen {
  if (value.startsWith('/')) return { path: value };
  const port = Number(/^127\.0\.0\.1:(\d{1,4})$/.exec(value)?.[1] ?? NaN);
  if (port < 1024) return { host: '127.0.0.1', port };
  throw new Error(`gateway listen must be a socket path or 127.0.0.1:<port below 1024>: ${value}`);
}

export async function startGateway(
  runtime: FactoryRuntime,
  config: FactoryConfig & { stateDir: string },
  log: (line: string) => void = (line) => void process.stderr.write(line)
): Promise<{ dispose(): Promise<void> }> {
  if (!config.gatewayListen) return { dispose: async () => {} };
  const listen = parseListen(config.gatewayListen);
  const host = config.gatewayHost;
  if (!host) throw new Error('a gateway listener needs the gateway host name');
  const origin = `https://${host}`;
  const files = await loadFiles(config.mobileDistDir);

  const requestsPerIp = rateLimit(runtime.clock, RATE.requestsPerIp);
  const upgradesPerIp = rateLimit(runtime.clock, RATE.upgradesPerIp);
  const connectsPerDevice = rateLimit(runtime.clock, RATE.connectsPerDevice);
  const acksPerDevice = rateLimit(runtime.clock, RATE.acksPerDevice);
  const unpairedPerIp = rateLimit(runtime.clock, RATE.unpairedPerIp);
  const sockets = createGatewaySockets();

  // ponytail: exact Host only; if S0-b shows `tailscale serve` rewrites it, pin its forwarded header.
  // A browser omits Origin on navigations, so it is required where it matters: upgrades and POSTs.
  const trusted = (request: IncomingMessage, needsOrigin: boolean) =>
    request.headers.host === host &&
    (request.headers.origin === origin || (!needsOrigin && request.headers.origin === undefined));

  async function pushAck(request: IncomingMessage): Promise<number> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > PUSH_ACK_MAX_BYTES) return 413;
      chunks.push(chunk as Buffer);
    }
    const body = pushAckSchema.safeParse(parseJson(Buffer.concat(chunks).toString()));
    if (!body.success) return 400;
    const device = await runtime.devices.authenticatePhone(body.data.deviceToken);
    if (!device) return 403;
    if (!acksPerDevice(device.id)) return 429;
    return runtime.devices.ackTestPush?.(device.id, body.data.ref) ? 204 : 403;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Content-Security-Policy', GATEWAY_CSP);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const end = (status: number) => void response.writeHead(status).end();
    const path = (request.url ?? '').split('?')[0]!;
    const post = request.method === 'POST';

    if (!requestsPerIp(clientIp(request))) return end(429);
    if (!trusted(request, post)) return end(403);
    if (path === '/push-ack') return end(post ? await pushAck(request) : 405);
    if (request.method !== 'GET' && request.method !== 'HEAD') return end(405);

    const file = files.get(path === '/' || path === '/pair' ? '/index.html' : path);
    if (!file) {
      // A service worker this build did not ship: wipe the origin, or it stays (SEC-50).
      if (/\/sw[^/]*\.js$/.test(path)) response.setHeader('Clear-Site-Data', '"storage"');
      return end(404);
    }
    response.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-cache' });
    response.end(file.body);
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });

  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    const status = !upgradesPerIp(clientIp(request))
      ? 429
      : !trusted(request, true) || request.url !== '/wire' // no query: no token in a URL
        ? 403
        : null;
    if (status !== null) {
      // Destroy once flushed: the server allows half-open and no timeout applies after `upgrade`, so
      // a client that never ends would keep the fd and hang `dispose`.
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`, () =>
        socket.destroy()
      );
      return;
    }
    sockets.upgrade(request, socket, head, (ws) => {
      const wire = websocketTransport(ws);
      // The server-first challenge is not a Wire message, and a stream transport drops those: it
      // goes as one text message, which `websocketTransport` ignores and a client reads first.
      const post: typeof wire.post = (message) =>
        'kind' in message ? wire.post(message) : ws.send(JSON.stringify(message));
      const ip = clientIp(request);
      const close = acceptFactoryConnection({ ...wire, post }, runtime, (deviceId) =>
        deviceId === null ? unpairedPerIp(ip) : connectsPerDevice(deviceId)
      );
      ws.on('close', close); // releases the connection's timers and listeners
    });
  });

  if ('path' in listen) {
    await mkdir(dirname(listen.path), { recursive: true, mode: 0o700 });
    await chmod(dirname(listen.path), 0o700); // before listening, so nobody else ever reaches it
    await rm(listen.path, { force: true }); // one factory unit; its status socket already refuses a second
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if ('path' in listen) await chmod(listen.path, 0o600);

  // Printed, never run: publishing the gateway is the admin's step.
  const target = 'path' in listen ? `unix:${listen.path}` : `http://${listen.host}:${listen.port}`;
  log(`factory gateway listening; publish it with: tailscale serve --bg --https=443 ${target}\n`);

  return {
    async dispose() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await sockets.dispose();
      server.closeAllConnections();
      await closed;
      if ('path' in listen) await rm(listen.path, { force: true });
    },
  };
}

/** The built app, read once: a request can only name a file that was there. Symlinks are skipped. */
async function loadFiles(dir: string | undefined) {
  const files = new Map<string, { body: Buffer; type: string }>();
  if (!dir) return files;
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    files.set(`/${relative(dir, full).split(sep).join('/')}`, {
      body: await readFile(full),
      type: CONTENT_TYPES[extname(entry.name)] ?? 'application/octet-stream',
    });
  }
  return files;
}

/**
 * The address `tailscale serve` appended, else the peer's. A local client on the TCP port can forge
 * it, which only moves it between buckets; the device token stays the control.
 */
function clientIp(request: IncomingMessage): string {
  const forwarded = request.headers['x-forwarded-for'];
  const last = String(forwarded ?? '')
    .split(',')
    .at(-1)!
    .trim();
  return last || request.socket.remoteAddress || 'local';
}

/** Fixed one-minute window per key. */
function rateLimit(clock: Clock, max: number): (key: string) => boolean {
  const windows = new Map<string, { from: number; count: number }>();
  return (key) => {
    const now = clock.now();
    let window = windows.get(key);
    if (!window || now - window.from >= 60_000) {
      // ponytail: forgets every window at 10k keys; an LRU if forged keys ever matter.
      if (windows.size >= 10_000) windows.clear();
      windows.set(key, (window = { from: now, count: 0 }));
    }
    return ++window.count <= max;
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
