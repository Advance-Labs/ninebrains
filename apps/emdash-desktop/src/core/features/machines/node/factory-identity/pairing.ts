/**
 * Pairing a phone (contracts §3.4). The desktop is the anchor: it makes the code, checks that the
 * registration came from whoever holds that code, and pins the key only after a person here
 * confirms the fingerprint. The host never sees the code, so it cannot register a key of its own.
 */
import {
  factoryContract,
  PHONE_PAIRING_TTL_MS,
  randomToken,
  sha256Hex,
  type PendingRegistration,
} from '@emdash/core/runtimes/factory/api';
import { checkPhoneRegistration } from '@emdash/core/runtimes/factory/api/webauthn';
import { err, ok, type Result } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { observe, remote } from '@emdash/wire/state';
import { PresenceRefusedError, type FactoryClient } from './client';
import type { PinnedPhone, PinnedPhones } from './identity';

export type PairingFailure =
  /** Nobody confirmed at this computer, or the fingerprint did not match. */
  | 'presence_refused'
  /** Nobody registered within the code's 10 minutes. */
  | 'expired'
  /** "Someone else used this pairing code." Both registrations are revoked. */
  | 'voided'
  /** Not made by a phone holding this code, for this host: a relay or a replaced key. */
  | 'untrusted_registration'
  | 'cancelled'
  | 'host_refused';

export interface PairPhoneOptions {
  client: FactoryClient;
  pinned: PinnedPhones;
  /** `https://<host>/pair#<code>`: show it as a QR code and nowhere else. */
  onCode(url: string): void;
  /** A registration arrived: stop showing the code, whatever comes of it. */
  onRegistered?(): void;
  /** The six digits to compare with the phone's, shown before the presence prompt names them. */
  onFingerprint(fingerprint: string): void;
  signal?: AbortSignal;
  clock?: Clock;
}

export async function pairPhone(
  options: PairPhoneOptions
): Promise<Result<PinnedPhone, { type: PairingFailure }>> {
  const { client, pinned, onCode, onRegistered, onFingerprint, signal } = options;
  const { clock = systemClock } = options;
  const fail = (type: PairingFailure) => err({ type });
  const code = randomToken(32);
  const codeHash = await sha256Hex(code);
  const scope = createScope({ label: 'pair-phone', clock });

  try {
    const issued = await client.api.devices.createPhonePairing({ codeHash });
    if (!issued.success) return fail('host_refused');

    let present: PendingRegistration | undefined;
    let settle!: (outcome: PendingRegistration | PairingFailure) => void;
    const first = new Promise<PendingRegistration | PairingFailure>(
      (resolve) => (settle = resolve)
    );
    let voided = false;
    const pending = remote(factoryContract.devices.pending, client.api.devices.pending)(undefined);
    observe(
      pending.states.value,
      ({ status, value }) => {
        if (status !== 'live' || !value) return; // a dropped connection proves nothing
        const next = value.find((entry) => entry.registration.codeHash === codeHash);
        // Only a second registration takes one away: this desktop has not activated it yet.
        if (present && !next) voided = true;
        present = next;
        if (next) settle(next);
      },
      { scope, immediate: true }
    );
    // This desktop's own clock: the code is only good for as long as it is shown.
    const timer = clock.schedule(PHONE_PAIRING_TTL_MS, () => settle('expired'));
    scope.add(() => timer.dispose());
    const cancel = () => settle('cancelled');
    signal?.addEventListener('abort', cancel);
    scope.add(() => signal?.removeEventListener('abort', cancel));
    if (signal?.aborted) return fail('cancelled');
    onCode(`https://${client.host}/pair#${code}`);

    const found = await first;
    if (typeof found === 'string') return fail(found);
    onRegistered?.();
    const { deviceId, registration } = found;
    // Two registrations that raced leave one pending that is already revoked.
    const devices = await client.api.devices.list();
    if (!devices.success) return fail('host_refused');
    if (devices.data.find((device) => device.id === deviceId)?.revokedAt != null) voided = true;
    if (voided) return fail('voided');
    const checked = await checkPhoneRegistration({ code, registration, rpId: client.host });
    if (!checked) return fail('untrusted_registration');
    const { credential, fingerprint } = checked;
    onFingerprint(fingerprint);

    const phone = { deviceId, label: registration.label, pinnedAt: clock.now(), credential };
    // The prompt names the digits itself: the renderer that shows them could be driven.
    const reason = `pair the phone that shows ${fingerprint}`;
    return await client.withPresence(reason, async (api) => {
      if (voided) return fail('voided');
      if (signal?.aborted) return fail('cancelled');
      await pinned.pin(phone);
      // A lost reply may still have activated it, so only a clear refusal undoes the pin.
      const activated = await api.devices.activate({ id: deviceId });
      if (activated.success) return ok(phone);
      await pinned.unpin(deviceId);
      return fail(activated.error.type === 'not_found' ? 'voided' : 'host_refused');
    });
  } catch (error) {
    if (error instanceof PresenceRefusedError) return fail('presence_refused');
    throw error;
  } finally {
    void scope.dispose();
  }
}

/** Unpinned first: the desktop stops trusting the phone even when the host cannot be reached. */
export function revokePhone(client: FactoryClient, pinned: PinnedPhones, deviceId: string) {
  return client.withPresence('remove a device', async (api) => {
    await pinned.unpin(deviceId);
    // Known to be away: say so now, instead of holding the call until its deadline.
    if (client.problem()) throw new Error('the factory host is not connected');
    return await api.devices.revoke({ id: deviceId });
  });
}
