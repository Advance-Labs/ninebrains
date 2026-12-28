/**
 * One fresh stage C factory host: the real runtime (SQLite, secrets, Web Push, WebAuthn) behind the
 * real gateway, reached only over TLS as `nb-host.example.ts.net`, by the real desktop client and by
 * a phone with a software passkey. Faked: the machine's health, the clock, and every service outside.
 */
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect as connectSocket, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import tls from 'node:tls';
import {
  FACTORY_API_VERSION,
  pushPayloadSchema,
  type EscalationInput,
  type FleetPublish,
  type FleetRow,
  type HostConfig,
  type MonitorConfig,
  type PushPayload,
  type SecretName,
  type VerdictBinding,
  type VerdictProof,
} from '@emdash/core/runtimes/factory/api';
import { createFactoryRuntime, createFileSecretStore } from '@emdash/core/runtimes/factory/node';
import { createVirtualAuthenticator } from '@emdash/core/runtimes/factory/testing';
import type { Clock, TimerHandle } from '@emdash/shared/scheduling';
import { ManualClock } from '@emdash/shared/testing';
import { vi } from 'vitest';
import {
  createFactoryClient,
  openNodeSocket,
  type FactoryClient,
} from '@core/features/machines/node/factory-identity/client';
import {
  createFactoryIdentity,
  createPinnedPhones,
} from '@core/features/machines/node/factory-identity/identity';
import { pairPhone } from '@core/features/machines/node/factory-identity/pairing';
import { memorySink } from '@main/bootstrap/boot/ninebrains/factory-host-fixture';
import { DEFAULT_CALL_TIMEOUT_MS } from '../../../../packages/wire/src/api/connect';
import { hello, openGateway } from '../../../mobile/src/lib/host';
import { prepareAnswer } from '../../../mobile/src/needs-you/answer';
import { startGateway } from '../../../workspace-server/src/factory/gateway';
import { resetMachine } from './host-machine';

export const HOST = 'nb-host.example.ts.net';
export const ORIGIN = `https://${HOST}`;
const DEAD_MAN = 'https://dead-man.example/ping';
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
/** A Thursday, 12:00 in Toronto. */
export const NOON = Date.parse('2026-12-03T17:00:00Z');

export type Fetch = (url: URL, init: RequestInit) => Response | Promise<Response>;
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Lets sockets, files and child processes move: the manual clock only runs microtasks. */
export const settle = async (turns = 5) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** `tailscale serve`: terminates TLS and passes every byte on, so Host and Origin arrive as sent. */
async function startTlsProxy(dir: string, socketPath: string) {
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-days', '2', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`],
      ...['-keyout', key, '-out', cert],
    ],
    { stdio: 'ignore' }
  );
  const ca = readFileSync(cert, 'utf8');
  const open = new Set<tls.TLSSocket>();
  const server = tls.createServer({ key: readFileSync(key), cert: ca }, (socket) => {
    open.add(socket);
    const upstream = connectSocket({ path: socketPath });
    const end = () => {
      open.delete(socket);
      upstream.destroy();
      socket.destroy();
    };
    for (const side of [socket, upstream]) side.on('error', end).on('close', end);
    socket.pipe(upstream).pipe(socket);
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  // MagicDNS and the trusted certificate, for `fetch` and `WebSocket` alike: both dial with
  // `tls.connect`. Only the test tailnet is routed, and no certificate check is turned off.
  const real = tls.connect;
  tls.connect = ((...args: Parameters<typeof tls.connect>) => {
    const options = args[0] as tls.ConnectionOptions;
    if (!options?.host?.endsWith('.example.ts.net')) return real(...args);
    const listener = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    const servername = options.host;
    return real({ ...options, host: '127.0.0.1', port, servername, ca }, listener);
  }) as typeof tls.connect;

  return {
    port,
    cert: ca,
    /** Every open connection dies, as when the tailnet goes away. */
    cut: () => open.forEach((socket) => socket.destroy()),
    async stop() {
      tls.connect = real;
      open.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** RFC 8291 over one RFC 8188 record: what the phone's service worker gets to read. */
function decryptPush(body: Buffer, keys: ECDH, auth: Buffer): unknown {
  const salt = body.subarray(0, 16);
  const senderKey = body.subarray(21, 21 + body[20]!);
  const record = body.subarray(21 + body[20]!);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), keys.getPublicKey(), senderKey]);
  const ikm = Buffer.from(hkdfSync('sha256', keys.computeSecret(senderKey), auth, info, 32));
  const derive = (label: string, length: number) =>
    Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(label), length));
  const decipher = createDecipheriv(
    'aes-128-gcm',
    derive('Content-Encoding: aes128gcm\0', 16),
    derive('Content-Encoding: nonce\0', 12)
  );
  decipher.setAuthTag(record.subarray(-16));
  const plain = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
}

export interface SentPush {
  at: number;
  /** Decrypted with the phone's keys. */
  payload: PushPayload;
}

export interface HostWorldOptions {
  now?: number;
  secrets?: Partial<Record<SecretName, string>>;
  /** By host name. Anything not listed here is an error: nothing may leave this machine. */
  services?: Record<string, Fetch>;
  monitor?: MonitorConfig;
  /** What the runtime needs beyond the defaults, such as the triage socket. */
  config?: Partial<HostConfig>;
  gateway?: Record<string, string | undefined>;
}

export type HostWorld = Awaited<ReturnType<typeof startHostWorld>>;
export type Phone = Awaited<ReturnType<HostWorld['pairPhone']>>;

export async function startHostWorld(options: HostWorldOptions = {}) {
  resetMachine();
  // Short, because a Unix socket path has a limit.
  const dir = await mkdtemp('/tmp/nbh-');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  const secrets = createFileSecretStore({ dir: join(dir, 'secrets') });
  for (const [name, value] of Object.entries(options.secrets ?? {})) {
    await secrets.set(name as SecretName, value);
  }
  const clock = new ManualClock(options.now ?? NOON);

  const pushes: SentPush[] = [];
  const pushFailures: number[] = [];
  /** F11, in every scenario: a push with anything else in it fails the scenario when it stops. */
  const badPushes: unknown[] = [];
  const subscriptions = new Map<string, (body: Buffer) => unknown>();
  const deadMan: { at: number; url: string }[] = [];
  const refused: string[] = [];
  let requests = 0; // still open, so that `advance` can wait for them
  const realFetch = globalThis.fetch;
  const route = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1' || url.hostname === HOST) return realFetch(url, init);
    if (url.href.startsWith(DEAD_MAN)) {
      deadMan.push({ at: clock.now(), url: url.href.slice(DEAD_MAN.length) });
      return new Response(null, { status: 200 });
    }
    const open = subscriptions.get(url.href);
    if (open) {
      const status = pushFailures.shift();
      if (status) return new Response(null, { status });
      const body = Buffer.from(await new Response(init.body).arrayBuffer());
      const payload = open(body);
      if (!pushPayloadSchema.safeParse(payload).success) badPushes.push(payload);
      pushes.push({ at: clock.now(), payload: payload as PushPayload });
      return new Response(null, { status: 201 });
    }
    const service = options.services?.[url.hostname];
    if (service) return service(url, init);
    refused.push(url.href);
    throw new Error(`unexpected request to ${url.origin}`);
  };
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    requests++;
    try {
      return await route(input, init);
    } finally {
      requests--;
    }
  });
  /** A source is in the middle of a round, perhaps between two requests. */
  const polling = () => {
    const { github, slack, linear } = server.runtime.monitor.status();
    return [github, slack, linear].some(
      (s) => s.enabled && !s.error && s.lastPollAt !== null && (s.lastOkAt ?? 0) < s.lastPollAt
    );
  };
  const calling: (() => boolean)[] = [];
  /** No request or call open, no round running and no event waiting for triage. */
  const idle = async () => {
    const db = new DatabaseSync(join(stateDir, 'factory.db'), { readOnly: true });
    const queued = db.prepare('SELECT count(*) AS n FROM triage_queue');
    try {
      do await settle();
      while (
        requests > 0 ||
        calling.some((busy) => busy()) ||
        polling() ||
        Number(queued.get()!['n']) > 0
      );
    } finally {
      db.close();
    }
  };

  const socketPath = join(dir, 'run', 'gateway.sock');
  const config = {
    stateDir,
    appVersion: '0.1.0',
    rpId: HOST,
    vapidSubject: 'mailto:ops@example.test',
    deadManUrl: DEAD_MAN,
    ...options.config,
  };
  const start = async () => {
    const runtime = createFactoryRuntime({ clock, config });
    const gateway = await startGateway(
      runtime,
      { ...config, gatewayListen: socketPath, gatewayHost: HOST, ...options.gateway },
      () => {}
    );
    return { runtime, gateway };
  };
  let server = await start();
  if (options.monitor) server.runtime.monitor.configure(options.monitor);
  const proxy = await startTlsProxy(dir, socketPath);
  const cleanups: (() => unknown)[] = [];

  /** The desktop app's side: its key, the phones it pinned and its one client. */
  async function desktop() {
    const identity = createFactoryIdentity(memorySink().sink);
    const pinned = createPinnedPhones(memorySink().sink);
    const deviceId = await identity.publicKey();
    server.runtime.devices.authorizeDesktop(deviceId, 'Mac'); // `authorize-desktop`, over SSH
    const presence = vi.fn(async (_reason: string) => true);
    let reachable = true;
    const sockets: ReturnType<typeof openNodeSocket>[] = [];
    // A call on a live socket holds its timeout timer until the real answer arrives.
    let timeouts: TimerHandle[] = [];
    const clientClock: Clock = {
      now: () => clock.now(),
      sleep: (ms, sleepOptions) => clock.sleep(ms, sleepOptions),
      schedule(ms, callback, scheduleOptions) {
        const timer = clock.schedule(ms, callback, scheduleOptions);
        if (ms === DEFAULT_CALL_TIMEOUT_MS) timeouts.push(timer);
        return timer;
      },
    };
    calling.push(() => {
      timeouts = timeouts.filter((timer) => timer.active);
      return timeouts.length > 0 && sockets.at(-1)?.readyState === 1;
    });
    const client: FactoryClient = createFactoryClient({
      gatewayUrl: ORIGIN,
      identity,
      confirmPresence: presence,
      clock: clientClock,
      openSocket: (url, headers) => {
        if (!reachable) throw new Error('offline');
        const socket = openNodeSocket(url, headers);
        sockets.push(socket);
        return socket;
      },
    });
    cleanups.push(() => client.dispose());
    await client.ready();
    return {
      client,
      identity,
      pinned,
      deviceId,
      presence,
      async publish(rows: FleetRow[], rest: Partial<FleetPublish> = {}) {
        const pause = { paused: false, reason: null, at: null, source: null };
        // Nobody is at the Mac unless a scenario says so.
        const input = { rows, idleMs: HOUR, pause, ...rest };
        const result = await client.api.fleet.publish(input);
        if (!result.success) throw new Error(result.error.type);
      },
      offline() {
        reachable = false;
        sockets.at(-1)!.close();
      },
      online: () => void (reachable = true),
    };
  }
  type Desktop = Awaited<ReturnType<typeof desktop>>;

  const dial = openGateway(`wss://${HOST}/wire`, {
    connect: (url) => openNodeSocket(url, { origin: ORIGIN }),
  });

  /** Registers with a scanned code, as `apps/mobile` does, but with a software passkey. */
  async function register(url: string, passkey = createVirtualAuthenticator(HOST)) {
    const session = await hello(dial, { role: 'none' });
    if (session.refused) throw new Error('the host refused an unpaired phone');
    const registration = passkey.register(new URL(url).hash.slice(1));
    const result = await session.wire.devices.register(registration);
    session.transport.close?.();
    return { result, passkey };
  }

  /** The whole pairing, both sides: code, registration, fingerprint, pin and activation. */
  async function pair(mac: Desktop) {
    let registered: ReturnType<typeof register> | undefined;
    const paired = await pairPhone({
      client: mac.client,
      pinned: mac.pinned,
      clock,
      onCode: (url) => void (registered = register(url)),
      onFingerprint: () => {},
    });
    if (!paired.success) throw new Error(paired.error.type);
    const { result, passkey } = await registered!;
    if (!result.success) throw new Error(result.error.type);
    return phoneOf(passkey, result.data);
  }

  function phoneOf(
    passkey: ReturnType<typeof createVirtualAuthenticator>,
    { deviceId, token }: { deviceId: string; token: string }
  ) {
    const connect = async () => {
      const session = await hello(dial, { role: 'phone', deviceToken: token });
      if (session.refused) throw new Error('refused');
      cleanups.push(() => session.transport.close?.());
      return session;
    };
    return {
      deviceId,
      token,
      passkey,
      connect,
      /** Face ID once, as the app does before it shows any text. */
      async unlocked() {
        const session = await connect();
        const assertion = passkey.sign(session.uvChallenge);
        const uv = await session.wire.auth.uv({ assertion });
        if (!uv.success) throw new Error(uv.error.type);
        return session;
      },
      /** Opens a request, checks it as the app does, and signs one choice. */
      async sign(
        session: Awaited<ReturnType<typeof connect>>,
        id: string,
        choiceId: string,
        how: {
          passkey?: typeof passkey;
          options?: Parameters<typeof passkey.sign>[1];
          edit?: Partial<VerdictBinding>;
        } = {}
      ): Promise<{ binding: VerdictBinding; proof: VerdictProof }> {
        const shown = server.runtime.escalations.list().find((e) => e.id === id)!;
        const ticket = (await prepareAnswer(session.wire, shown, deviceId)).get(choiceId)!;
        const proof = (how.passkey ?? passkey).sign(ticket.challenge, how.options);
        return { binding: { ...ticket.binding, ...how.edit }, proof };
      },
      async subscribe() {
        const keys = createECDH('prime256v1');
        keys.generateKeys();
        const auth = randomBytes(16);
        const endpoint = `https://web.push.apple.com/${randomBytes(8).toString('hex')}`;
        subscriptions.set(endpoint, (body) => decryptPush(body, keys, auth));
        const { wire } = await connect();
        const result = await wire.devices.setPushSubscription({
          endpoint,
          p256dh: keys.getPublicKey('base64url'),
          auth: auth.toString('base64url'),
        });
        if (!result.success) throw new Error(result.error.type);
      },
    };
  }

  return {
    dir,
    stateDir,
    clock,
    config,
    proxy,
    secrets,
    pushes,
    pushFailures,
    deadMan,
    /** Requests that would have left this machine. */
    refused,
    apiVersion: FACTORY_API_VERSION,
    get runtime() {
      return server.runtime;
    },
    desktop,
    dial,
    socketPath,
    register,
    pairPhone: pair,
    phoneOf,
    cleanups,
    open: () => server.runtime.escalations.list().filter((e) => e.state === 'open'),
    get: (id: string) => server.runtime.escalations.list().find((e) => e.id === id)!,
    /** Time passes in steps, with room for the I/O each one starts. */
    async advance(ms: number, step = 30 * SECOND) {
      for (let left = ms; left > 0; left -= step) {
        await clock.advanceBy(Math.min(step, left));
        await idle();
      }
    },
    /** `systemctl restart`, with an optional change of the files in between. */
    async restart(between: () => unknown = () => {}) {
      await server.gateway.dispose();
      await server.runtime.dispose();
      await between();
      server = await start();
    },
    async stop() {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      await proxy.stop();
      await server.gateway.dispose();
      await server.runtime.dispose();
      vi.unstubAllGlobals();
      // The host may still be writing its first VAPID key.
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      if (badPushes.length > 0) throw new Error(`not a push payload: ${JSON.stringify(badPushes)}`);
    },
  };
}

/** A factory job's row, as `fleet-rows.ts` publishes it. */
export const jobRow = (id: string, over: Partial<FleetRow> = {}): FleetRow => ({
  id,
  name: `Job ${id}`,
  activity: '',
  group: 'working',
  signal: 'live',
  sinceMs: 0,
  signals: {
    job: { state: 'running', proposed: false },
    agent: null,
    landing: null,
    stall: null,
  },
  pr: null,
  diff: null,
  tier: null,
  escalationIds: [],
  sourceDeviceId: 'mac',
  receivedAt: null,
  ...over,
});

/** What E-03's bridge publishes for a pending ACP permission. */
export const permissionInput = (
  taskId: string,
  { command = 'ls', toolCallId = `tool-${taskId}` } = {}
): EscalationInput => ({
  kind: 'permission',
  title: 'Allow a command?',
  body: 'An agent asks to run a tool.',
  untrustedText: null,
  subject: { projectId: 'p1', taskId, jobId: null, conversationId: `c-${taskId}`, url: null },
  bound: {
    type: 'tool',
    provider: 'claude',
    toolName: 'Bash',
    toolCallId,
    inputJson: JSON.stringify({ command }),
    sessionEpoch: 'epoch-1',
  },
  recommended: null,
  dedupeKey: `permission:c-${taskId}:${toolCallId}`,
});
