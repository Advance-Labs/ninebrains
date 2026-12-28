/**
 * Devices and phone pairing (§3.4) over a small store, so the in-memory fake and the host's SQLite
 * store run the same rules. Reads always go to the store: `authorize-desktop` writes it from
 * another process.
 */
import { createEmitter, err, ok } from '@emdash/shared';
import { equalText, randomToken, sha256Hex } from './canonical';
import {
  isAllowedPushEndpoint,
  PHONE_PAIRING_TTL_MS,
  phoneRegistrationSchema,
  type Device,
  type PhonePairing,
  type PhoneRegistration,
} from './devices';
import type { DeviceService, FactoryResult, ServiceDeps, Verifier } from './services';

export interface DeviceRecord {
  device: Device;
  /** What the desktop still has to see; `null` once activated or revoked (a lost race excepted). */
  registration: PhoneRegistration | null;
  /** The latest test push (`POST /push-ack` accepts only this one). */
  testPushRef: string | null;
}
export type PairingRecord = PhonePairing & { deviceId: string | null };

export interface DeviceStore {
  transaction<T>(fn: () => T): T;
  get(id: string): DeviceRecord | undefined;
  all(): DeviceRecord[];
  put(record: DeviceRecord): void;
  pairing(codeHash: string): PairingRecord | undefined;
  pairings(): PairingRecord[];
  putPairing(pairing: PairingRecord): void;
  dropPairing(codeHash: string): void;
  close?(): void;
}

export function createDeviceLifecycle({
  clock,
  audit,
  verifier,
  store,
}: ServiceDeps & { verifier: Verifier; store: DeviceStore }): DeviceService {
  const changes = createEmitter<void>();
  const changed = () => changes.emit();

  const record = (type: 'pair' | 'revoke', deviceId: string | null, detail: string) =>
    audit.append({ at: clock.now(), type, deviceId, requestId: null, bindingHash: null, detail });

  /** Runs inside a transaction. */
  const revokeNow = (found: DeviceRecord, registration: PhoneRegistration | null = null) => {
    const fresh = found.device.revokedAt === null;
    const device = { ...found.device, revokedAt: found.device.revokedAt ?? clock.now() };
    store.put({ ...found, device, registration });
    if (fresh) record('revoke', device.id, device.role);
  };

  const add = (
    device: Pick<Device, 'id' | 'role' | 'label' | 'tokenHash' | 'credential' | 'activatedAt'>,
    registration: PhoneRegistration | null
  ): Device => {
    const now = clock.now();
    const full: Device = {
      ...device,
      pushSubscription: null,
      lastTestPushAckAt: null,
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
    store.put({ device: full, registration, testPushRef: null });
    return full;
  };

  /** Changes one stored device, or returns false when there is none. */
  const update = (id: string, change: (found: DeviceRecord) => DeviceRecord) =>
    store.transaction(() => {
      const found = store.get(id);
      if (found) store.put(change(found));
      return found !== undefined;
    });

  return {
    createPairing(codeHash) {
      const now = clock.now();
      const expiresAt = now + PHONE_PAIRING_TTL_MS;
      store.transaction(() => {
        // An expired code is forgotten, along with the phone nobody activated.
        for (const old of store.pairings().filter((p) => p.expiresAt <= now)) {
          const phone = old.deviceId === null ? undefined : store.get(old.deviceId);
          if (phone && phone.device.activatedAt === null) revokeNow(phone);
          store.dropPairing(old.codeHash);
        }
        // The same hash again would reset the count of registrations a second one is judged by.
        if (store.pairing(codeHash)) return;
        store.putPairing({ codeHash, expiresAt, usedAt: null, registrations: 0, deviceId: null });
      });
      changed();
      return { expiresAt: store.pairing(codeHash)!.expiresAt };
    },

    async register(input) {
      const parsed = phoneRegistrationSchema.safeParse(input);
      if (!parsed.success) return err({ type: 'invalid_input' });
      const { codeHash, label } = parsed.data;
      const refused = store.transaction((): 'bad_code' | 'pairing_voided' | null => {
        const pairing = store.pairing(codeHash);
        if (!pairing || clock.now() >= pairing.expiresAt) return 'bad_code';
        const registrations = pairing.registrations + 1;
        store.putPairing({ ...pairing, registrations, usedAt: pairing.usedAt ?? clock.now() });
        if (registrations === 1) return null;
        // Someone else used this code: pin nothing.
        const first = pairing.deviceId === null ? undefined : store.get(pairing.deviceId);
        if (first) revokeNow(first);
        record('pair', null, 'pairing voided by a second registration');
        return 'pairing_voided';
      });
      if (refused) {
        if (refused === 'pairing_voided') changed();
        return err({ type: refused });
      }

      const credential = await verifier.registration(parsed.data);
      if (!credential) return err({ type: 'bad_signature' });
      const token = randomToken();
      const tokenHash = await sha256Hex(token);
      const id = randomToken(16);
      const voided = store.transaction(() => {
        const phone = {
          id,
          role: 'phone',
          label,
          tokenHash,
          credential,
          activatedAt: null,
        } as const;
        add(phone, parsed.data);
        record('pair', id, 'registered, inert');
        const pairing = store.pairing(codeHash);
        if (pairing) store.putPairing({ ...pairing, deviceId: id });
        if (pairing?.registrations === 1) return false;
        // A second registration arrived while this one was being verified. It stays pending until
        // the code expires, already revoked: that is how the desktop learns of the race.
        revokeNow(store.get(id)!, parsed.data);
        return true;
      });
      changed();
      return voided ? err({ type: 'pairing_voided' }) : ok({ deviceId: id, token });
    },

    pending: () =>
      store
        .all()
        .flatMap(({ device, registration }) =>
          registration ? [{ deviceId: device.id, registration }] : []
        ),

    activate(id) {
      const done = store.transaction(() => {
        const found = store.get(id);
        if (!found || found.device.revokedAt !== null) return false;
        const device = { ...found.device, activatedAt: clock.now() };
        store.put({ ...found, device, registration: null });
        record('pair', id, 'activated');
        return true;
      });
      if (!done) return err({ type: 'not_found' });
      changed();
      return ok();
    },

    list: () => store.all().map((found) => found.device),
    get: (id) => store.get(id)?.device ?? null,

    revoke(id): FactoryResult<void> {
      const found = store.transaction(() => {
        const row = store.get(id);
        if (row) revokeNow(row);
        return row !== undefined;
      });
      if (!found) return err({ type: 'not_found' });
      changed();
      return ok();
    },

    setPushSubscription(id, sub) {
      if (!store.get(id)) return err({ type: 'not_found' });
      if (!isAllowedPushEndpoint(sub.endpoint)) return err({ type: 'endpoint_forbidden' });
      update(id, (row) => ({ ...row, device: { ...row.device, pushSubscription: sub } }));
      changed();
      return ok();
    },

    dropPushSubscription(id, endpoint) {
      if (store.get(id)?.device.pushSubscription?.endpoint !== endpoint) return;
      update(id, (row) => ({ ...row, device: { ...row.device, pushSubscription: null } }));
      changed();
    },

    noteTestPush: (id, ref) => void update(id, (row) => ({ ...row, testPushRef: ref })),
    ackTestPush(id, ref) {
      if (store.get(id)?.testPushRef !== ref) return false;
      return update(id, (row) => ({
        ...row,
        device: { ...row.device, lastTestPushAckAt: clock.now() },
      }));
    },

    noteSignCount(id, signCount) {
      return store.transaction(() => {
        const row = store.get(id);
        if (row?.device.credential.type !== 'webauthn') return false;
        const { credential } = row.device;
        // WebAuthn §6.1.1: compared only when either side counts. Synced passkeys send 0 for good.
        if (signCount === 0 && credential.signCount === 0) return true;
        if (signCount <= credential.signCount) return false;
        store.put({ ...row, device: { ...row.device, credential: { ...credential, signCount } } });
        return true;
      });
    },

    noteSeen: (id) =>
      void update(id, (row) => ({ ...row, device: { ...row.device, lastSeenAt: clock.now() } })),

    async authenticatePhone(token) {
      const hash = await sha256Hex(token);
      const found = store
        .all()
        .find(
          ({ device: d }) =>
            d.role === 'phone' &&
            d.tokenHash !== null &&
            equalText(d.tokenHash, hash) &&
            d.activatedAt !== null &&
            d.revokedAt === null
        );
      return found?.device ?? null;
    },

    /** The id is the public key, so a desktop knows its own id without a pairing step. */
    authorizeDesktop(publicKey, label) {
      const device = store.transaction(() => {
        const known = store.get(publicKey)?.device;
        // A key list replayed from `host.env` must not bring a revoked desktop back.
        if (known?.revokedAt != null) throw new Error('this desktop key was revoked');
        if (known) return known;
        const credential = { type: 'ed25519', publicKey } as const;
        const activatedAt = clock.now();
        record('pair', publicKey, 'desktop authorized on the host');
        return add(
          { id: publicKey, role: 'desktop', label, tokenHash: null, credential, activatedAt },
          null
        );
      });
      changed();
      return device;
    },

    onChange: (listener) => changes.subscribe(listener),
    dispose: () => store.close?.(),
  };
}
