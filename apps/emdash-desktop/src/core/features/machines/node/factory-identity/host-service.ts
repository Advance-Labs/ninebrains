/**
 * Machines → a host → Devices (V-02), main side: the address of the one factory host, its live
 * client, and the devices it knows. Holds the desktop's only factory client: a second one would
 * announce another epoch, and the host would drop what the first published.
 */
import { PHONE_PAIRING_TTL_MS, type Device } from '@emdash/core/runtimes/factory/api';
import { err, ok, type Result, type Unsubscribe } from '@emdash/shared';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import {
  factoryAttachmentSchema,
  type FactoryAttachment,
  type FactoryDeviceView,
  type FactoryHostError,
  type FactoryHostOverview,
  type PairPhoneError,
  type PairPhoneProgress,
} from '../../api/factory-host';
import { PresenceRefusedError, type FactoryClient } from './client';
import type { FactoryIdentity, PinnedPhone, PinnedPhones } from './identity';
import { pairPhone, revokePhone } from './pairing';

/** How long the panel waits for an answer before it shows "Connecting". */
export const STATUS_WAIT_MS = 3_000;

export interface FactoryHost {
  client: FactoryClient;
  identity: FactoryIdentity;
  pinnedPhones: PinnedPhones;
}

export interface FactoryHostServiceDeps {
  settings: {
    get(): Promise<unknown>;
    set(value: FactoryAttachment | { machineId: null; gatewayUrl: null }): Promise<void>;
  };
  open(gatewayUrl: string): FactoryHost;
  confirmPresence(reason: string): Promise<boolean>;
  clock?: Clock;
}

export type FactoryHostService = ReturnType<typeof createFactoryHostService>;

const fail = (type: FactoryHostError['type'], message: string) =>
  err<FactoryHostError>({ type, message });
const refused = () => fail('presence', 'Nobody confirmed at this computer, so nothing changed.');

export function createFactoryHostService(deps: FactoryHostServiceDeps) {
  const { settings, open, confirmPresence, clock = systemClock } = deps;
  let current: {
    attachment: FactoryAttachment;
    host: FactoryHost;
    closed: AbortController;
  } | null = null;
  let disposed = false;
  const followers = new Set<{ start: (host: FactoryHost) => () => void; stop?: () => void }>();

  const close = () => {
    const closing = current;
    current = null;
    closing?.closed.abort();
    for (const follower of followers) {
      follower.stop?.();
      follower.stop = undefined;
    }
    closing?.host.client.dispose();
  };
  const attach = (attachment: FactoryAttachment) => {
    close();
    if (disposed) return;
    current = { attachment, host: open(attachment.gatewayUrl), closed: new AbortController() };
    for (const follower of followers) follower.stop = follower.start(current.host);
  };

  const loaded = settings.get().then((stored) => {
    const { data } = factoryAttachmentSchema.safeParse(stored);
    if (data) attach(data);
  });
  loaded.catch(() => {}); // every call below reports it
  /** Changes of the address, one at a time. */
  let last: Promise<unknown> = loaded;
  const exclusive = <T>(change: () => Promise<T>): Promise<T> => {
    const run = last.then(change);
    last = run.catch(() => {});
    return run;
  };

  /** `undefined` when it takes too long. */
  const soon = async <T>(work: Promise<T>): Promise<T | undefined> => {
    work.catch(() => {});
    let done!: () => void;
    const late = new Promise<undefined>((resolve) => (done = () => resolve(undefined)));
    const timer = clock.schedule(STATUS_WAIT_MS, done);
    try {
      return await Promise.race([work, late]);
    } finally {
      void timer.dispose();
    }
  };

  const ask = async (client: FactoryClient) => {
    if (client.problem()) return undefined;
    try {
      return await soon(
        client.ready().then(async () => {
          const [devices, status] = await Promise.all([
            client.api.devices.list(),
            client.api.monitor.status(),
          ]);
          return devices.success && status.success
            ? { devices: devices.data, status: status.data }
            : undefined;
        })
      );
    } catch {
      return undefined; // `problem` says why
    }
  };

  return {
    /** Resolves once the stored address was read, so `current` is meaningful. */
    loaded: () => loaded,
    /** The live factory host, for main-side users. It changes when the address does. */
    current: () => current?.host,

    /**
     * Runs `start` on the attached host now and on each one attached later, and its stop function
     * before that client goes. Whatever uses the host for longer than one call belongs here.
     */
    follow(start: (host: FactoryHost) => () => void): Unsubscribe {
      const follower = { start, stop: current ? start(current.host) : undefined };
      followers.add(follower);
      return () => {
        followers.delete(follower);
        follower.stop?.();
        follower.stop = undefined;
      };
    },

    async overview(): Promise<Result<FactoryHostOverview, FactoryHostError>> {
      await loaded;
      if (!current) {
        const nothing = { attachment: null, desktopKey: null, host: null, push: null };
        return ok({ ...nothing, connection: 'connecting', devices: [] });
      }
      const { attachment, host } = current;
      const { client, identity, pinnedPhones } = host;
      const [desktopKey, live] = await Promise.all([identity.publicKey(), ask(client)]);
      const pinned = await pinnedPhones.list(); // after the host's list, which pairing changes last
      const problem = live ? null : client.problem();
      const version =
        problem?.type === 'version_mismatch'
          ? { version: null, apiVersion: problem.apiVersion }
          : null;
      return ok({
        attachment,
        connection: live ? 'connected' : (problem?.type ?? 'connecting'),
        desktopKey,
        host: live
          ? { version: live.status.host.version, apiVersion: live.status.host.apiVersion }
          : version,
        push: live ? { consecutiveFailures: live.status.push.consecutiveFailures } : null,
        devices: deviceViews(live?.devices ?? [], pinned, { desktopKey, rpId: client.host }),
      });
    },

    async setGateway(input: {
      machineId: string;
      gatewayUrl: string;
    }): Promise<Result<void, FactoryHostError>> {
      await loaded;
      const { data: next } = factoryAttachmentSchema.safeParse({
        ...input,
        gatewayUrl: input.gatewayUrl.toLowerCase(),
      });
      if (!next)
        return fail('invalid', 'Use the address https://<host>.<tailnet>.ts.net, nothing else.');
      const elsewhere = () =>
        current && current.attachment.machineId !== next.machineId
          ? fail('attached_elsewhere', 'Another machine is the factory host. Detach it first.')
          : null;
      const known = () => current?.attachment.gatewayUrl === next.gatewayUrl;
      const { host } = new URL(next.gatewayUrl);
      const blocked = elsewhere();
      if (blocked) return blocked;
      if (!known() && !(await confirmPresence(`use ${host} as the factory host`))) return refused();
      return await exclusive(async () => {
        const changed = elsewhere(); // while the person was asked
        if (changed) return changed;
        await settings.set(next);
        attach(next);
        return ok();
      });
    },

    /** The host keeps its devices: a phone stays active there until someone revokes it. */
    detach: (): Promise<Result<void, FactoryHostError>> =>
      exclusive(async () => {
        if (!current) return ok();
        const { pinnedPhones } = current.host;
        await settings.set({ machineId: null, gatewayUrl: null });
        close();
        for (const { deviceId } of await pinnedPhones.list()) await pinnedPhones.unpin(deviceId);
        return ok();
      }),

    async pairPhone(
      progress: (step: PairPhoneProgress) => void,
      signal: AbortSignal
    ): Promise<Result<{ label: string }, PairPhoneError>> {
      await loaded;
      if (!current) return err({ type: 'unavailable' });
      const { client, pinnedPhones } = current.host;
      const either = AbortSignal.any([signal, current.closed.signal]);
      try {
        const paired = await pairPhone({
          client,
          pinned: pinnedPhones,
          clock,
          signal: either,
          onCode: (url) =>
            progress({ step: 'code', url, expiresAt: clock.now() + PHONE_PAIRING_TTL_MS }),
          onRegistered: () => progress({ step: 'checking' }),
          onFingerprint: (fingerprint) => progress({ step: 'confirm', fingerprint }),
        });
        return paired.success ? ok({ label: paired.data.label }) : paired;
      } catch (error) {
        if (either.aborted) return err({ type: 'cancelled' }); // the client went away with it
        throw error;
      }
    },

    async revokeDevice({ id }: { id: string }): Promise<Result<void, FactoryHostError>> {
      await loaded;
      if (!current) return fail('unavailable', 'No factory host is attached.');
      const { client, identity, pinnedPhones } = current.host;
      if (id === (await identity.publicKey()))
        return fail('invalid', 'This desktop cannot remove itself. Detach the host instead.');
      try {
        const revoked = await revokePhone(client, pinnedPhones, id);
        if (revoked.success || revoked.error.type === 'not_found') return ok();
      } catch (error) {
        if (error instanceof PresenceRefusedError) return refused();
      }
      return fail(
        'host_not_told',
        'This desktop no longer trusts the device, but the host was not told. Revoke it again when the host is connected.'
      );
    },

    dispose() {
      disposed = true;
      close();
    },
  };
}

/** Everything the panel lists. A device the host revoked, or never activated, is not one. */
function deviceViews(
  devices: Device[],
  pinned: PinnedPhone[],
  { desktopKey, rpId }: { desktopKey: string; rpId: string }
): FactoryDeviceView[] {
  const trusted = (id: string) =>
    pinned.some((phone) => phone.deviceId === id && phone.credential.rpId === rpId);
  const active = devices
    .filter((device) => device.revokedAt === null && device.activatedAt !== null)
    .map((device): FactoryDeviceView => {
      const { id, role, label, lastSeenAt, pushSubscription, lastTestPushAckAt } = device;
      const phone = role === 'phone';
      return {
        ...{ id, role, label, lastSeenAt },
        thisDesktop: id === desktopKey,
        push: phone
          ? { subscribed: pushSubscription !== null, lastAckAt: lastTestPushAckAt }
          : null,
        repair: phone && !trusted(id),
      };
    });
  const known = new Set(active.map(({ id }) => id));
  const connected = devices.length > 0; // the host lists at least this desktop
  const onlyHere = pinned
    .filter(({ deviceId }) => !known.has(deviceId))
    .map(({ deviceId, label }): FactoryDeviceView => {
      const row = { id: deviceId, role: 'phone', label, lastSeenAt: null } as const;
      return { ...row, thisDesktop: false, push: null, repair: connected || !trusted(deviceId) };
    });
  return [...active, ...onlyHere];
}
