/** In-memory devices and pairing (§3.4), plus fake verifiers. N replaces both. */
import { createEmitter, err, ok } from '@emdash/shared';
import { randomToken, sha256Hex, toBase64Url } from '../canonical';
import {
  isAllowedPushEndpoint,
  PHONE_PAIRING_TTL_MS,
  phoneRegistrationSchema,
  type Device,
  type PendingRegistration,
  type PhonePairing,
} from '../devices';
import type { DeviceService, FactoryResult, ServiceDeps, Verifier } from '../services';

/**
 * Not cryptography: an assertion is "valid" when its signature is the challenge in base64url, and a
 * registration's attestation object is its credential id and public key.
 */
export const fakeVerifier: Verifier = {
  async registration({ attestation }) {
    return {
      type: 'webauthn',
      credentialId: attestation.attestationObject,
      publicKeyCose: attestation.attestationObject,
      signCount: 0,
      backupEligible: false,
      backupState: false,
      rpId: 'host.example.ts.net',
    };
  },
  async assertion(_device, proof, challenge) {
    return proof.signature === toBase64Url(challenge);
  },
};

export function createInMemoryDevices({
  clock,
  audit,
  verifier,
}: ServiceDeps & { verifier: Verifier }): DeviceService {
  const devices = new Map<string, Device>();
  const pairings = new Map<string, PhonePairing & { deviceId: string | null }>();
  const pending = new Map<string, PendingRegistration>();
  const testPushes = new Map<string, string>(); // deviceId -> latest ref
  const changes = createEmitter<void>();
  const changed = () => changes.emit();

  const record = (type: 'pair' | 'revoke', deviceId: string | null, detail: string) =>
    audit.append({ at: clock.now(), type, deviceId, requestId: null, bindingHash: null, detail });

  const revoke = (id: string): FactoryResult<void> => {
    const device = devices.get(id);
    if (!device) return err({ type: 'not_found' as const });
    devices.set(id, { ...device, revokedAt: device.revokedAt ?? clock.now() });
    pending.delete(id);
    record('revoke', id, device.role);
    changed();
    return ok();
  };

  const add = (
    device: Pick<Device, 'role' | 'label' | 'tokenHash' | 'credential' | 'activatedAt'>
  ) => {
    const now = clock.now();
    const full: Device = {
      ...device,
      id: randomToken(16),
      pushSubscription: null,
      lastTestPushAckAt: null,
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
    devices.set(full.id, full);
    return full;
  };

  return {
    createPairing(codeHash) {
      const expiresAt = clock.now() + PHONE_PAIRING_TTL_MS;
      pairings.set(codeHash, {
        codeHash,
        expiresAt,
        usedAt: null,
        registrations: 0,
        deviceId: null,
      });
      return { expiresAt };
    },

    async register(input) {
      const parsed = phoneRegistrationSchema.safeParse(input);
      if (!parsed.success) return err({ type: 'invalid_input' });
      const pairing = pairings.get(parsed.data.codeHash);
      if (!pairing || clock.now() >= pairing.expiresAt) return err({ type: 'bad_code' });
      pairing.registrations += 1;
      if (pairing.registrations > 1) {
        // Someone else used this code: pin nothing.
        if (pairing.deviceId) revoke(pairing.deviceId);
        record('pair', null, 'pairing voided by a second registration');
        return err({ type: 'pairing_voided' });
      }
      pairing.usedAt = clock.now();
      const credential = await verifier.registration(parsed.data);
      if (!credential) return err({ type: 'bad_signature' });
      const token = randomToken();
      const device = add({
        role: 'phone',
        label: parsed.data.label,
        tokenHash: await sha256Hex(token),
        credential,
        activatedAt: null,
      });
      // A second registration may have arrived while this one was being verified.
      if (pairing.registrations > 1) {
        revoke(device.id);
        return err({ type: 'pairing_voided' });
      }
      pairing.deviceId = device.id;
      pending.set(device.id, { deviceId: device.id, registration: parsed.data });
      record('pair', device.id, 'registered, inert');
      changed();
      return ok({ deviceId: device.id, token });
    },

    pending: () => [...pending.values()],

    activate(id) {
      const device = devices.get(id);
      if (!device || device.revokedAt !== null) return err({ type: 'not_found' });
      devices.set(id, { ...device, activatedAt: clock.now() });
      pending.delete(id);
      record('pair', id, 'activated');
      changed();
      return ok();
    },

    list: () => [...devices.values()],
    get: (id) => devices.get(id) ?? null,
    revoke,

    setPushSubscription(id, sub) {
      const device = devices.get(id);
      if (!device) return err({ type: 'not_found' });
      if (!isAllowedPushEndpoint(sub.endpoint)) return err({ type: 'endpoint_forbidden' });
      devices.set(id, { ...device, pushSubscription: sub });
      changed();
      return ok();
    },

    noteTestPush: (id, ref) => void testPushes.set(id, ref),
    ackTestPush(id, ref) {
      const device = devices.get(id);
      if (!device || testPushes.get(id) !== ref) return false;
      devices.set(id, { ...device, lastTestPushAckAt: clock.now() });
      return true;
    },

    async authenticatePhone(token) {
      const hash = await sha256Hex(token);
      const device = [...devices.values()].find(
        (d) =>
          d.role === 'phone' &&
          d.tokenHash === hash &&
          d.activatedAt !== null &&
          d.revokedAt === null
      );
      return device ?? null;
    },

    authorizeDesktop(publicKey, label) {
      const device = add({
        role: 'desktop',
        label,
        tokenHash: null,
        credential: { type: 'ed25519', publicKey },
        activatedAt: clock.now(),
      });
      record('pair', device.id, 'desktop authorized on the host');
      changed();
      return device;
    },

    onChange: (listener) => changes.subscribe(listener),
  };
}
