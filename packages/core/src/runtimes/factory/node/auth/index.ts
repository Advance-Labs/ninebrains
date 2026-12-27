/** Owner: N-04 (registration and assertion verification, on `api/webauthn.ts`). */
import type { HostDeps, Verifier } from '../../api/services';
import { proofSignCount, verifyAssertion, verifyAttestation } from '../../api/webauthn';

/** With no RP ID configured nothing verifies, so no phone can register or answer. */
export function createVerifier({ config: { rpId } }: HostDeps): Verifier {
  return {
    async registration({ attestation }) {
      // Only the desktop can check the challenge: the code it derives from never reaches the host.
      return rpId ? await verifyAttestation({ attestation, rpId, challenge: null }) : null;
    },
    async assertion(device, proof, challenge) {
      if (!rpId || device.credential.type !== 'webauthn') return false;
      return await verifyAssertion({ credential: device.credential, rpId, proof, challenge });
    },
    signCount: proofSignCount,
  };
}
