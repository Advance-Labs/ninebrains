/** In-memory devices and pairing (§3.4), plus fake verifiers. `node/devices` and `node/auth` are real. */
import { toBase64Url } from '../canonical';
import { createDeviceLifecycle, type DeviceRecord, type PairingRecord } from '../device-lifecycle';
import type { DeviceService, ServiceDeps, Verifier } from '../services';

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

export function createInMemoryDevices(deps: ServiceDeps & { verifier: Verifier }): DeviceService {
  const devices = new Map<string, DeviceRecord>();
  const pairings = new Map<string, PairingRecord>();
  return createDeviceLifecycle({
    ...deps,
    store: {
      transaction: (fn) => fn(),
      get: (id) => devices.get(id),
      all: () => [...devices.values()],
      put: (record) => void devices.set(record.device.id, record),
      pairing: (codeHash) => pairings.get(codeHash),
      pairings: () => [...pairings.values()],
      putPairing: (pairing) => void pairings.set(pairing.codeHash, pairing),
      dropPairing: (codeHash) => void pairings.delete(codeHash),
    },
  });
}
