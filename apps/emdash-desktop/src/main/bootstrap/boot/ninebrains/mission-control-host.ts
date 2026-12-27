/**
 * The factory host for Mission Control and Settings (V-05): what it shows, and the calls it offers.
 * Every trust action (a draft's Send, Resume, limits, sources) asks for presence here in main.
 */
import {
  ESCALATION_KINDS,
  factoryContract,
  randomToken,
  type Escalation,
  type FactoryError,
} from '@emdash/core/runtimes/factory/api';
import { err, ok, type Result } from '@emdash/shared';
import type { Scope } from '@emdash/shared/concurrency';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { WireError } from '@emdash/wire/rpc';
import { cell, observe, peek, remote } from '@emdash/wire/state';
import type { BrainJobView } from '@core/features/brain/api';
import type { BrainService } from '@core/features/brain/node/brain-service';
import { startPoller } from '@core/features/escalations/node/poller';
import {
  FactoryVersionError,
  PresenceRefusedError,
  type FactoryApi,
} from '@core/features/machines/node/factory-identity/client';
import type { FactoryHost } from '@core/features/machines/node/factory-identity/host-service';
import type { GateLease, HostError, HostState } from '@core/features/mission-control/api/contract';
import type { MissionControlWireService } from '@core/features/mission-control/node/wire-controller';
import { perConnection } from './escalation-publisher';

export const HOST_POLL_MS = 15_000;
export const LEASE_POLL_MS = 60_000;
const DAY = 24 * 3_600_000;
/** A held call would otherwise leave Pause waiting for the whole reconnect. */
const CALL = { timeoutMs: 10_000 };

const NO_HOST: HostError = {
  type: 'unavailable',
  message: 'No factory host is set up.',
};
const UNREACHABLE: HostError = {
  type: 'unreachable',
  message: 'The factory host did not answer. Try again once it is reachable.',
};
const MESSAGES: Partial<Record<FactoryError, HostError>> = {
  stale_binding: { type: 'changed', message: 'This request changed. Read it again.' },
  already_answered: { type: 'changed', message: 'This request was already answered.' },
  not_found: { type: 'changed', message: 'This request is gone.' },
  expired: { type: 'changed', message: 'This request expired.' },
};

/** The host answered, but does not know the call (it is older) or does not allow it. */
const isRefusedCall = (error: unknown) =>
  error instanceof WireError &&
  (error.code === 'UNKNOWN_PROCEDURE' ||
    (error.code === 'HANDLER_ERROR' && error.message.startsWith('forbidden:')));

/** Every failure of a host call as one the renderer can show. */
async function attempt<T>(
  run: () => Promise<Result<T, { type: FactoryError }>>
): Promise<Result<T, HostError>> {
  try {
    const result = await run();
    if (result.success) return ok(result.data);
    const { type } = result.error;
    return err(MESSAGES[type] ?? { type: 'refused', message: `The host refused this (${type}).` });
  } catch (error) {
    if (error instanceof PresenceRefusedError) {
      return err({ type: 'presence', message: error.message });
    }
    if (isRefusedCall(error)) {
      return err({ type: 'refused', message: 'The host does not offer this. Update it.' });
    }
    return err(UNREACHABLE);
  }
}

const isLive = (e: Escalation) => e.state === 'open' || e.state === 'answered';

/** Open to answered, over the requests that can push: drafts wait in the digest by design. */
export function medianAnswerMs(escalations: readonly Escalation[]): number | null {
  const times = escalations
    .flatMap((e) =>
      e.answer && ESCALATION_KINDS[e.kind].pushes ? [e.answer.at - e.createdAt] : []
    )
    .sort((a, b) => a - b);
  const middle = times.length / 2;
  return times.length > 0 ? (times[Math.ceil(middle) - 1]! + times[Math.floor(middle)]!) / 2 : null;
}

export function createMissionControlHost(deps: {
  /** Undefined without a gateway address. */
  host: Pick<FactoryHost, 'client' | 'identity'> | undefined;
  brain: Pick<BrainService, 'pauseFactory' | 'resumeFactory' | 'resumeConfirmedFactory'>;
  jobs(): readonly BrainJobView[];
  /** This Mac's gate slots (H-06) held for more than 30 minutes. */
  longHeldLeases(): GateLease[];
  scope: Scope;
  clock?: Clock;
  onError(error: unknown): void;
}): MissionControlWireService {
  const { host, brain, jobs, longHeldLeases, scope, clock = systemClock } = deps;
  const state = cell<HostState | null>(null);
  const leases = cell<GateLease[]>([]);
  const leasePoller = startPoller({
    task: async () => {
      leases.set(longHeldLeases());
    },
    everyMs: LEASE_POLL_MS,
    clock,
    onError: deps.onError,
  });
  scope.add(() => leasePoller.dispose());
  /** The list as the host sends it, closed requests included. */
  let listed: Escalation[] = [];
  let wake = () => {};

  const update = (change: Partial<HostState>) => {
    const current = peek(state);
    if (current) state.set({ ...current, ...change });
  };

  if (host) {
    const { client } = host;
    state.set({ connection: 'connecting', escalations: [], digest: [], status: null });
    let mismatch = false;
    let watched: Promise<void> | undefined;
    /** Each disconnect starts a new `ready()`: a host upgraded while connected fails only that one. */
    const watchVersion = () => {
      const ready = client.ready();
      if (ready === watched) return;
      watched = ready;
      ready.catch((error: unknown) => {
        if (!(error instanceof FactoryVersionError)) return;
        mismatch = true;
        update({ connection: 'version_mismatch' });
      });
    };
    watchVersion();
    const poller = startPoller({
      task: async () => {
        const { monitor, digest } = client.api;
        try {
          const [status, lines] = await Promise.all([
            monitor.status(undefined, CALL),
            digest.list({ since: clock.now() - DAY }, CALL),
          ]);
          if (!status.success || !lines.success) throw new Error('the host refused to report');
          update({ connection: 'connected', status: status.data, digest: lines.data });
        } catch (error) {
          update({ connection: mismatch ? 'version_mismatch' : 'unreachable' });
          watchVersion();
          throw error;
        }
      },
      everyMs: HOST_POLL_MS,
      clock,
      onError: deps.onError,
    });
    wake = poller.wake;
    scope.add(() => poller.dispose());
    scope.add(client.onConnected(() => poller.wake()));
    scope.add(
      perConnection(client, 'factory-escalations', (live) => {
        const list = remote(factoryContract.escalations.list, client.api.escalations.list, {
          scope: live,
        });
        observe(
          list(undefined).states.value,
          ({ value }) => {
            if (!value) return;
            listed = value;
            update({ escalations: value.filter(isLive) });
            // An answered or expired draft leaves the digest with it.
            poller.wake();
          },
          { scope: live }
        );
      })
    );
  }

  const call = <T>(
    run: (api: FactoryApi) => Promise<Result<T, { type: FactoryError }>>
  ): Promise<Result<T, HostError>> =>
    host ? attempt(() => run(host.client.api)) : Promise.resolve(err(NO_HOST));

  return {
    state,
    leases,

    async answer({ id, choiceId, bindingHash, revision }) {
      if (!host) return err(NO_HOST);
      const e = listed.find((known) => known.id === id);
      if (e?.state !== 'open') return err(MESSAGES.already_answered!);
      // A session's own request is answered in the session: this Mac could not verify itself here.
      const ownRequest = e.producer === 'desktop' && choiceId !== 'later';
      const choice = e.choices.find((c) => c.id === choiceId && c.roles.includes('desktop'));
      if (ownRequest || !choice) {
        return err({ type: 'refused', message: 'This cannot be answered here.' });
      }
      const deviceId = await host.identity.publicKey();
      const { expiresAt } = e;
      // For the desktop role the host checks the hash, revision and device; the nonce is a phone's.
      const nonce = randomToken();
      const binding = {
        requestId: id,
        choiceId,
        bindingHash,
        revision,
        deviceId,
        expiresAt,
        nonce,
      };
      const result = await call((api) => api.escalations.answer({ binding, proof: null }, CALL));
      return result.success ? ok<void>() : result;
    },

    async pause({ reason }) {
      const local = await brain.pauseFactory(reason);
      if (!local.success) return err({ type: 'refused', message: local.error.message });
      if (!host) return ok<void>();
      const remotely = await call((api) => api.factory.pause({ reason }, CALL));
      wake();
      if (remotely.success) return ok<void>();
      return err({
        ...remotely.error,
        message: 'New jobs are paused on this Mac, but the host did not confirm its own pause.',
      });
    },

    async resume() {
      if (!host) {
        const local = await brain.resumeFactory();
        if (local.success) return ok<void>();
        const type = local.error.type === 'forbidden' ? 'presence' : 'refused';
        return err({ type, message: local.error.message });
      }
      try {
        return await host.client.withPresence('resume the factory', async (api) => {
          const local = await brain.resumeConfirmedFactory();
          if (!local.success) {
            return err<HostError>({ type: 'refused', message: local.error.message });
          }
          const remotely = await attempt(() => api.factory.resume(undefined, CALL));
          wake();
          if (remotely.success) return ok<void>();
          return err<HostError>({
            ...remotely.error,
            message:
              'New jobs run again on this Mac, but the host did not confirm that it resumed.',
          });
        });
      } catch (error) {
        if (!(error instanceof PresenceRefusedError)) throw error;
        return err({ type: 'presence', message: 'Resume was not confirmed.' });
      }
    },

    async stats() {
      const status = await call((api) => api.monitor.status(undefined, CALL));
      if (!status.success) return status;
      const { pushesToday, pushesThisWeek } = status.data.push;
      const weekAgo = clock.now() - 7 * DAY;
      const moved = jobs().filter((j) => j.taskId && !j.proposed && j.updatedAt >= weekAgo).length;
      return ok({
        pushesToday,
        pushesThisWeek,
        pingsPerJob: moved > 0 ? pushesThisWeek / moved : null,
        medianAnswerMs: medianAnswerMs(listed),
      });
    },

    async settings() {
      const caps = await call((api) => api.hostCaps.get(undefined, CALL));
      if (!caps.success) return caps;
      const monitor = await call((api) => api.monitor.config(undefined, CALL));
      // Only an older host, which refuses this call, has no sources to show.
      if (!monitor.success && monitor.error.type !== 'refused') return monitor;
      return ok({ caps: caps.data, monitor: monitor.success ? monitor.data : null });
    },

    saveCaps: (caps) => call((api) => api.hostCaps.set(caps, CALL)),

    async saveMonitor(config) {
      const result = await call((api) => api.monitor.configure(config, CALL));
      if (result.success) wake();
      return result;
    },
  };
}
