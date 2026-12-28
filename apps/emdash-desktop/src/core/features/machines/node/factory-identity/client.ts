/**
 * The one desktop path to the software factory (contracts §3.4, §3.6): a single connection to the
 * gateway set in Machines, authenticated by signing the host's challenge. Desktop main only.
 */
import {
  AUTH_HELLO_TIMEOUT_MS,
  canonicalJson,
  challengeFrameSchema,
  FACTORY_ACCESS,
  factoryContract,
  isCompatibleApiVersion,
  randomToken,
  type ChallengeFrame,
  type FactoryContract,
} from '@emdash/core/runtimes/factory/api';
import type { Unsubscribe } from '@emdash/shared';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import {
  client,
  connect,
  openWebSocketTransport,
  reconnectingTransport,
  type Connection,
  type Contract,
  type ContractClient,
  type WebSocketLike,
  type WireTransport,
} from '@emdash/wire/rpc';
import { factoryHostSettingsSchema } from '@core/features/brain/api/factory-budgets';
import type { FactoryIdentity } from './identity';

export type FactoryApi =
  FactoryContract extends Contract<infer Definitions> ? ContractClient<Definitions> : never;

/** Nobody confirmed at this computer, so nothing was sent. */
export class PresenceRefusedError extends Error {
  constructor() {
    super('This needs you to confirm at this computer.');
    this.name = 'PresenceRefusedError';
  }
}
/** Retrying cannot repair it: this app and the host need the same major version. */
export class FactoryVersionError extends Error {
  constructor(readonly apiVersion: string) {
    super(`The factory host speaks version ${apiVersion}; update the app or the host.`);
    this.name = 'FactoryVersionError';
  }
}

export interface FactoryClientDeps {
  /** `factoryHostSettingsSchema.gatewayUrl`: `https://<host>.<tailnet>.ts.net`, nothing else. */
  gatewayUrl: string;
  identity: FactoryIdentity;
  /** Main's `confirmPresence`; `reason` completes "Ninebrains is trying to …". */
  confirmPresence(reason: string): Promise<boolean>;
  clock?: Clock;
  openSocket?: (url: string, headers: Record<string, string>) => WebSocketLike;
}

/** Why the last attempt to connect failed. */
export type FactoryProblem =
  | { type: 'unreachable' }
  /** The host answered, and closed the connection on this desktop's hello: it does not know the key. */
  | { type: 'refused' }
  | { type: 'version_mismatch'; apiVersion: string };

export interface FactoryClient {
  /** The gateway's host name, which is also the phones' RP ID. */
  readonly host: string;
  /** Every call `FACTORY_ACCESS` marks `presence` asks first; a refusal is `PresenceRefusedError`. */
  readonly api: FactoryApi;
  /** One question for a step of several calls: `run` gets an API that does not ask again. */
  withPresence<T>(reason: string, run: (api: FactoryApi) => Promise<T>): Promise<T>;
  /** Resolves once connected; rejects with `FactoryVersionError` when it never can. */
  ready(): Promise<void>;
  /** After each connection the host accepted, the first included. */
  onConnected(listener: () => void): Unsubscribe;
  /** `null` while connected, and until a first attempt has failed. */
  problem(): FactoryProblem | null;
  dispose(): void;
}

const PRESENCE_REASONS: Record<string, string> = {
  'monitor.configure': 'change what the monitor watches',
  'hostCaps.set': "change the host's limits",
  'factory.resume': 'resume the factory',
  'proposals.consume': 'start a proposal',
  'devices.createPhonePairing': 'pair a phone',
  'devices.activate': 'activate a phone',
  'devices.revoke': 'remove a device',
};

/** Why this call needs a person here, or `null` when it does not. */
export function presenceReason(path: string, input: unknown): string | null {
  if (FACTORY_ACCESS[path]?.presence) return PRESENCE_REASONS[path] ?? 'change the factory';
  // `send` exists only on a draft (the kind table), and it speaks in Lucas's name.
  const answer = input as { binding?: { choiceId?: unknown } } | undefined;
  return path === 'escalations.answer' && answer?.binding?.choiceId === 'send'
    ? 'send a drafted message'
    : null;
}

export function createFactoryClient(deps: FactoryClientDeps): FactoryClient {
  const { identity, confirmPresence, clock = systemClock, openSocket = openNodeSocket } = deps;
  const { gatewayUrl } = factoryHostSettingsSchema.parse({ gatewayUrl: deps.gatewayUrl });
  const { host } = new URL(gatewayUrl!);
  /** New for each app start: the host drops what an older epoch published and never republished. */
  const epoch = randomToken(16);

  let problem: FactoryProblem | null = null;

  const connectOnce = async (): Promise<WireTransport> => {
    let answered = false;
    try {
      const transport = await dial(() => (answered = true));
      problem = null;
      return transport;
    } catch (error) {
      problem =
        error instanceof FactoryVersionError
          ? { type: 'version_mismatch', apiVersion: error.apiVersion }
          : { type: answered ? 'refused' : 'unreachable' };
      throw error;
    }
  };

  const dial = async (onChallenge: () => void): Promise<WireTransport> => {
    // `Origin` as a browser on that host sends it: the gateway accepts no other (R4-28).
    const socket = openSocket(`wss://${host}/wire`, { origin: `https://${host}` });
    const challenge = readChallenge(socket, clock);
    challenge.catch(() => {}); // the socket may fail first
    const transport = await openWebSocketTransport(socket);
    try {
      const { apiVersion, connNonce } = await challenge;
      onChallenge();
      if (!isCompatibleApiVersion(apiVersion)) throw new FactoryVersionError(apiVersion);
      const connection = connect(transport, { clock, callTimeoutMs: AUTH_HELLO_TIMEOUT_MS });
      const [deviceId, signature] = await Promise.all([
        identity.publicKey(),
        identity.sign(canonicalJson({ op: 'hello', connNonce, epoch })),
      ]);
      const hello = { role: 'desktop', deviceId, epoch, signature } as const;
      const greeted = await client(factoryContract, connection).auth.hello(hello);
      connection.dispose(); // the transport stays open
      if (!greeted.success)
        throw new Error(`the factory refused this desktop: ${greeted.error.type}`);
      return transport;
    } catch (error) {
      transport.close?.();
      throw error;
    }
  };

  const transport = reconnectingTransport(connectOnce, {
    clock,
    backoffMs: [1_000, 2_000, 5_000, 15_000, 30_000],
    shouldRetry: (error) => !(error instanceof FactoryVersionError),
  });
  const connection = connect(transport, { clock });
  const askFirst: Connection = {
    ...connection,
    async call(path, input, options) {
      const reason = presenceReason(path, input);
      if (reason && !(await confirmPresence(reason))) throw new PresenceRefusedError();
      return await connection.call(path, input, options);
    },
  };
  const unasked = client(factoryContract, connection);

  return {
    host,
    api: client(factoryContract, askFirst),
    async withPresence(reason, run) {
      if (!(await confirmPresence(reason))) throw new PresenceRefusedError();
      return await run(unasked);
    },
    ready: () => transport.ready(),
    onConnected: (listener) => transport.onReconnect(listener),
    problem: () => problem,
    dispose() {
      connection.dispose();
      transport.close();
    },
  };
}

/** The host speaks first: one text message, which the wire transport ignores. */
function readChallenge(socket: WebSocketLike, clock: Clock): Promise<ChallengeFrame> {
  return new Promise((resolve, reject) => {
    const timer = clock.schedule(
      AUTH_HELLO_TIMEOUT_MS,
      () => {
        reject(new Error('the factory sent no challenge'));
        socket.close(1000);
      },
      { unref: true }
    );
    socket.addEventListener('close', () => {
      void timer.dispose();
      reject(new Error('the factory closed the connection'));
    });
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') return;
      void timer.dispose();
      try {
        resolve(challengeFrameSchema.parse(JSON.parse(data)));
      } catch (error) {
        reject(error as Error);
      }
    });
  });
}

/** Node's own client takes headers, which the DOM type does not know. It never follows redirects. */
export const openNodeSocket = (url: string, headers: Record<string, string>): WebSocketLike =>
  new WebSocket(url, { headers } as never) as unknown as WebSocketLike;
