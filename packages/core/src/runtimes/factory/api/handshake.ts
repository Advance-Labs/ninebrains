/**
 * Server-first handshake (§3.6): challenge, then `auth.hello` as the first frame within 5 s, or the
 * connection closes. After that the wire is served with the session's controller. An unpaired
 * (`none`) connection gets one `devices.register` call and another 5 s, then closes.
 */
import type { Unsubscribe } from '@emdash/shared';
import type { TimerHandle } from '@emdash/shared/scheduling';
import { serve, type WireMessage, type WireTransport } from '@emdash/wire/rpc';
import { canonicalJson, fromBase64Url, randomToken } from './canonical';
import { AUTH_HELLO_TIMEOUT_MS, FACTORY_API_VERSION, type ChallengeFrame } from './contract';
import { createFactoryController, type FactorySession } from './controller';
import { authHelloSchema, type AuthHello } from './devices';
import type { FactoryRuntime } from './runtime';

/** The only version check (R5-21): a client refuses a challenge from a different major. */
export function isCompatibleApiVersion(apiVersion: string): boolean {
  return apiVersion.split('.')[0] === FACTORY_API_VERSION.split('.')[0];
}

export async function verifyDesktopHello(
  publicKey: string,
  connNonce: string,
  epoch: string,
  signature: string
): Promise<boolean> {
  try {
    const { subtle } = globalThis.crypto;
    const key = await subtle.importKey('raw', fromBase64Url(publicKey), 'Ed25519', false, [
      'verify',
    ]);
    const data = new TextEncoder().encode(canonicalJson({ op: 'hello', connNonce, epoch }));
    return await subtle.verify('Ed25519', key, fromBase64Url(signature), data);
  } catch {
    return false; // malformed key or signature
  }
}

async function authenticate(
  runtime: FactoryRuntime,
  hello: AuthHello,
  connNonce: string
): Promise<FactorySession | null> {
  const session = { connNonce, uvUntil: 0 };
  if (hello.role === 'none') return { ...session, role: 'none', deviceId: null };
  if (hello.role === 'phone') {
    const device = await runtime.devices.authenticatePhone(hello.deviceToken);
    return device ? { ...session, role: 'phone', deviceId: device.id } : null;
  }
  const device = runtime.devices.get(hello.deviceId);
  if (!device || device.revokedAt !== null || device.credential.type !== 'ed25519') return null;
  const { publicKey } = device.credential;
  if (!(await verifyDesktopHello(publicKey, connNonce, hello.epoch, hello.signature))) return null;
  runtime.escalations.noteEpoch(device.id, hello.epoch);
  return { ...session, role: 'desktop', deviceId: device.id };
}

export function acceptFactoryConnection(
  transport: WireTransport,
  runtime: FactoryRuntime,
  /** The gateway's rate limit, `null` for an unpaired connection: `false` closes it. */
  admit?: (deviceId: string | null) => boolean
): Unsubscribe {
  const connNonce = randomToken();
  let closed = false;
  let greeted = false;
  let stopServing: Unsubscribe | undefined;
  let stopWatching: Unsubscribe | undefined;
  let stopResume: Unsubscribe | undefined;
  let uvTimer: TimerHandle | undefined;
  let registering = false;

  const close = () => {
    if (closed) return;
    closed = true;
    timer.dispose();
    uvTimer?.dispose();
    stopFirst();
    stopServing?.();
    stopWatching?.();
    stopResume?.();
    stopDisconnect();
    transport.close?.();
  };
  let timer = runtime.clock.schedule(AUTH_HELLO_TIMEOUT_MS, close);
  const stopDisconnect = transport.onDisconnect(close); // a peer may drop at any point

  /** No credential, so no open end: the one register call, its result, then the close. */
  const registerOnce: WireTransport = {
    ...transport,
    onMessage: (cb) =>
      transport.onMessage((message) => {
        if (registering || message.kind !== 'call' || message.path !== 'devices.register') {
          return close();
        }
        registering = true;
        cb(message);
      }),
    post(message) {
      transport.post(message);
      if (message.kind === 'result') queueMicrotask(close); // after the result is on its way
    },
  };

  const stopFirst = transport.onMessage((message) => {
    // Anything but one valid hello ends the connection, including a second frame before the reply.
    if (greeted || message.kind !== 'call' || message.path !== 'auth.hello') return close();
    greeted = true;
    const hello = authHelloSchema.safeParse(message.input);
    if (!hello.success) return close();
    void authenticate(runtime, hello.data, connNonce)
      .then((session) => {
        if (closed) return;
        if (!session) return close();
        if (admit?.(session.deviceId) === false) return close();
        const { deviceId, role } = session;
        if (deviceId) runtime.devices.noteSeen?.(deviceId);
        timer.dispose();
        stopFirst();
        if (role === 'none') timer = runtime.clock.schedule(AUTH_HELLO_TIMEOUT_MS, close);
        session.onUv = (until) => {
          uvTimer?.dispose();
          uvTimer = runtime.clock.schedule(until - runtime.clock.now(), close);
        };
        // A pause assertion's challenge is fixed for the connection, so a resume ends the connection
        // that used one (§3.6): the next pause needs a new nonce, and a replay has nowhere to go.
        stopResume = runtime.heartbeat.onChange(() => {
          if (session.pauseSpent && !runtime.heartbeat.current().paused) close();
        });
        stopServing = serve(
          role === 'none' ? registerOnce : transport,
          createFactoryController(runtime, session)
        );
        if (deviceId) {
          stopWatching = runtime.devices.onChange(() => {
            if (runtime.devices.get(deviceId)?.revokedAt !== null) close();
          });
        }
        transport.post({
          kind: 'result',
          id: message.id,
          ok: true,
          value: { success: true, data: { role, deviceId } },
        });
      })
      // The socket may already be closing, and a device service may throw: never a crash.
      .catch(close);
  });

  const challenge: ChallengeFrame = {
    type: 'challenge',
    connNonce,
    serverTime: runtime.clock.now(),
    apiVersion: FACTORY_API_VERSION,
  };
  // Outside the wire protocol, so clients read it before they start one.
  transport.post(challenge as unknown as WireMessage);

  return close;
}
